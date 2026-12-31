# lpservice Godot SDK 开发目标与历程

## 一、开发目标

### 总体目标

用 GDScript 为 Godot 4 游戏客户端提供 lpservice 接入 SDK，屏蔽服务端双凭据（API Key + 账户 token）、统一错误结构和资源校验细节，让业务侧只需 `await` 调用并处理 `LpResult`。

### 第一期范围（当前）

1. **登录与会话**
   - 邮箱 + 密码登录、邮箱验证码注册、找回密码、`me`、登出
   - 登录 token 自动写入 `LpClient.token` 并加密持久化到本地，启动时可恢复
   - 服务端错误映射：`invalid_credentials`、`account_banned`（含 `bannedUntil`）、`invalid_code`（含 `remainingAttempts`）、`service_maintenance` 等
2. **资源更新**
   - 合并 `/api/sha256` 与 `/api/download?module=` 得到远端清单
   - 与本地清单/文件对比，只下载新增或变化的文件
   - 下载到 `.part` 临时文件，分块计算 SHA256 校验通过后再原子替换
   - 每个文件成功后立即持久化本地清单，支持失败后重试续传（已完成的文件不重复下载）
   - 发出同步进度与单文件更新信号；远端已删除的本地文件只报告（`obsolete`），不自动删除
3. **账号与业务模块**
   - 修改资料/邮箱/密码（`LpAccount`）
   - 配置版本同步，`409 version_conflict` 时暴露服务端当前版本供业务合并重试
   - 客户端邮件列表/标记已读/删除（`LpMail`，需 API Key + token）
   - 我的谱面列表/原始二进制上传/删除（`LpChart`，仅 token；显式 `Content-Length`）

### 非目标（本阶段不做）

- 管理后台、云资源管理、超级管理员等管理端接口（含管理员邮件发布/编辑/删除）
- 启动器式完整更新器（差分更新、断点续传 Range）
- 谱面分片/流式上传（一次性读入内存，上限由服务端 `CLOUD_UPLOAD_MAX_BYTES` 控制）
- 编辑器插件与可视化面板

## 二、设计约束与决策

| 决策 | 原因 |
| --- | --- |
| Godot 4 + GDScript，`class_name` 脚本放入 `addons/lpservice/`，不做 EditorPlugin | 复制目录即可使用，无需启用插件；`LpClient` 是唯一需要加入场景树的 Node |
| 所有异步接口返回 `LpResult { ok, data, error }` | GDScript 无异常机制；统一成功/失败分支，错误为 `LpError` |
| 响应 `data` 保持服务端字段名（camelCase） | 避免维护映射层，文档与 API 一致，减少字段遗漏 |
| 请求封装使用 `AuthMode` 枚举 | 服务端凭据规则特殊：登录类接口无需凭据；`/api/account/me` 等自身账户接口只需 token；`/api/download`、`/api/sha256` 必须 API Key（账户 token 不能替代）；邮件等后续接口需两者同时携带 |
| `HTTPRequest` 独立节点，每个请求/下载独立超时；使用主循环轮询驱动（`use_threads = false`） | 支持并发与独立超时；下载用 `download_file` 直接写盘，避免大文件进内存。Godot 4.8 无头环境下线程模式调用 `cancel_request()` 会阻塞，轮询模式可即时取消且不泄漏线程；SHA256 仍使用工作线程 |
| 网络重试默认只针对幂等方法（GET/HEAD/OPTIONS/PUT/DELETE）；POST/PATCH 默认不重试，可设 `retry_non_idempotent = true` 开启 | 避免登录/注册/登出等非幂等接口因响应丢失而重复提交；传输错误（timeout/network_error）、HTTP 408/429/5xx 可重试，`503 service_maintenance` 是结构化业务信号不重试；支持 `Retry-After`（秒）与指数退避，等待可被取消 |
| 取消通过 `LpCancelToken` 与 `cancel_all_requests()` / `LpAsset.cancel_sync()` | 单个请求可传取消令牌，全局可取消所有在途请求；取消统一返回 `LpError.CANCELLED` 且不重试，同步取消时清理 `.part` |
| 同步并发下载 worker 池，受 `max_concurrent_downloads`（默认 3）限制 | 多文件并行下载缩短更新耗时；逐文件 `.part` + SHA256 + 原子替换 + 成功即持久化本地清单保持不变；`updated`/`obsolete` 排序保证结果确定性 |
| 下载字节进度通过按帧轮询 `get_downloaded_bytes()`/`get_body_size()` 获取，完成使用 `request_completed` 回调 + 轮询 | 避免阻塞式 `await request_completed` 无法轮询/取消；`LpClient.download_progress` 提供全局进度，`LpAsset.file_download_progress` 提供带文件名归属的进度 |
| token 持久化在 `user://lpservice/session.json`，内容加密（保留 `.json` 后缀兼容旧版本） | `4.0` 起可用的内置 API 即可实现：AES-256-CBC/PKCS7 + 随机 IV + SHA-256 MAC（encrypt-then-MAC），密钥由 `OS.get_unique_id()` + 固定盐 + 可选应用密钥派生；避免额外依赖。过期仍以服务端 401 为准，不解析 `expiresAt` |
| 旧版明文会话文件在 `load_session()` 时自动读取并重新加密写回（尽力而为） | 老安装无缝升级，不强制用户重新登录；迁移失败仅告警、不影响本次读取 |
| 会话文件损坏/篡改/密钥不匹配返回新增 `LpError.DECRYPTION_ERROR`，`restore_session()` 返回 `false` | 不崩溃、不误把密文当明文解析；业务侧可引导重新登录。设备绑定的静态混淆不能抵御本地攻击者，文档明确说明其安全边界 |
| 版本号统一为 `LpClient.VERSION = "1.0.0"`，`SDK_VERSION` 为别名，`USER_AGENT` 由版本派生 | M0–M5 完成，发布 1.0.0；避免多处手写版本号漂移；`project.godot` 无版本字段故不改动 |
| 兼容性矩阵以官方 API 文档核对为准，仅把实际运行过的 Godot 4.8 标为已实测 | 本机只有 4.8.stable，其余版本诚实标注“预期/未实测”；所有使用 API 在 4.0 文档中均已存在 |
| 本地清单按 `md5(module).json` 命名 | 避免模块名造成路径穿越，同时便于按模块管理 |
| 本地文件是否变化：默认清单哈希/大小匹配 + 文件存在且大小一致；可选 `verify_local = true` 强制重算 SHA256 | 避免每次启动重算全部文件哈希；开启强制校验后同大小篡改也会被发现并重新下载 |
| SHA256 在 `Thread` 中分块计算，主线程按帧轮询等待 | 避免大文件阻塞主线程；不依赖场景树时自动退回同步计算 |
| 下载直链不附带任何凭据 | 直链由 lpservice 的 `/d/` 代理签发，带多余请求头无意义；且服务端规定直链不鉴权 |
| 远端已删除的文件不自动清理 | 防止误删用户目录内容；通过 `obsolete` 字段交由业务决定 |
| 原始二进制上传使用 `LpClient.request_raw`，经 `HTTPRequest.request_raw` 发送 `PackedByteArray` 并显式附带 `Content-Length` | 服务端要求原始二进制流且缺失 `Content-Length` 返回 411；显式头保证长度准确，测试通过 mock 服务校验接收字节与 `Content-Length` 一致且无重复头 |
| 配置保存（`save_config`）不做自动合并/静默覆盖，冲突时返回 `409 version_conflict` 并在 `details["version"]` 暴露服务端版本 | 服务端要求客户端合并后重试；SDK 不替业务决定合并策略，避免覆盖其他设备写入的配置 |
| 邮件接口使用 `AuthMode.BOTH`；谱面接口与自身账户接口使用 `AuthMode.TOKEN` | 服务端规则：普通 `user` 调用 `/api/mails*` 需 API Key + token，`/api/charts/*` 与自身账户接口仅需 token |
| 谱面上传一次性读入完整文件 | 满足显式 `Content-Length` 要求且实现简单；服务端以 `CLOUD_UPLOAD_MAX_BYTES` 限制大小，超限返回 `413 upload_too_large` |

## 三、里程碑

- [x] **M0 骨架**：工程结构、`LpClient` / `LpError` / `LpResult` / `LpSessionStore` / `LpAuth` / `LpAsset`、示例脚本
- [x] **M1 登录与资源更新可用**：登录/注册/找回密码/登出/会话恢复、清单合并、增量同步、SHA256 校验、进度信号
- [x] **M2 本地验证**：离线冒烟测试 + 进程内 mock 服务集成测试（登录全流程、同步、重下、校验失败、凭据检查）
- [x] **M3 稳健性**：网络重试/退避、请求取消、同步并发与并发下载控制、大文件下载进度（`get_downloaded_bytes()`）、可选强制校验本地文件
- [x] **M4 账号与业务模块**：修改资料/邮箱/密码、配置版本同步（`409 version_conflict`）、邮件、谱面列表/上传/删除（原始二进制流上传并显式设置 `Content-Length`）
- [x] **M5 发布准备**：token 加密存储、兼容性矩阵（Godot 4.x 各版本）、文档完善、版本号与变更记录

## 四、开发历程

### 2026-12-28 — 搭建骨架，完成登录与资源更新

**完成内容**

- 新建 `sdk/` Godot 工程（`project.godot`、`.gitignore` 忽略 `.godot/`）
- 新增 SDK 脚本（`sdk/addons/lpservice/`）：
  - `lp_error.gd`：`LpError`，解析服务端 `{error, message, ...}`，保留附加字段到 `details`，提供 `is_unauthorized()` / `is_maintenance()`
  - `lp_result.gd`：`LpResult`，成功携带 `data`，失败携带 `error`
  - `lp_session_store.gd`：`save_session` / `load_session` / `clear_session`
  - `lp_client.gd`：`LpClient`，JSON 请求、请求头按 `AuthMode` 组装、文件流式下载、HTTP 结果码到 `LpError` 的映射、空凭据前置校验
  - `lp_auth.gd`：登录、注册验证码/注册、找回密码验证码/重置、`me`、登出、会话恢复
  - `lp_asset.gd`：清单合并、增量同步、`.part` 下载 + SHA256 校验 + 原子替换、逐文件持久化本地清单、进度信号、工作线程哈希
- 新增示例：`sdk/examples/quickstart.gd`
- 新增测试：
  - `tests/smoke.gd`：错误解析/辅助方法、会话存取、`"abc"` SHA256、URL 与请求头构造、未入树调用
  - `tests/mock_server.gd`：纯 GDScript 进程内 HTTP mock（基于 `TCPServer`），支持登录、注册、找回密码、`me`、登出、`/api/download`、`/api/sha256`、文件直链与校验错误场景
  - `tests/integration.gd`：端到端覆盖登录失败分类（错误密码、封禁）、注册验证码错误详情、注册、登出、登录、`me`、会话恢复；清单合并、首次同步、二次同步跳过、本地文件损坏重下、SHA256 不匹配清理、缺少/错误 API Key

**验证结果**

```text
godot --headless --import                                  -> 全局类注册成功：LpAsset / LpAuth / LpClient / LpError / LpResult / LpSessionStore
godot --headless --path . --script res://tests/smoke.gd        -> SMOKE PASS
godot --headless --path . --script res://tests/integration.gd  -> INTEGRATION PASS
```

**过程中的问题与处理**

- 最初计划用 Python 写 mock 服务，但本机没有可用的 Python 运行时（只有 WindowsApps 占位符且无 node），改为纯 GDScript 进程内 mock 服务，测试零外部依赖。
- `LpAuth` / `LpAsset` 通过无类型的 `client` 字段调用 `client.request_json` 时，`var result := await ...` 无法推断类型导致解析错误；改为显式标注 `: LpResult`。未类型化 `client` 是为了避免与 `LpClient` 形成循环类引用。
- 在无头 `--script` 模式下验证了协程提前返回（例如请求前校验失败直接返回 `LpResult`）仍可被 `await` 正常接收。

**已知限制**

- 无网络重试/退避；下载并发为 1；超时仅可覆盖，不可取消
- 下载进度只有文件级（开始/完成），没有字节级进度
- 本地同大小篡改不会被发现，除非未来开启强制校验
- 会话文件明文存储
- 测试 mock 仅覆盖登录与资源更新相关接口；未覆盖维护模式 503 响应（逻辑已按 `service_maintenance` 处理，待补测试）

**下一步**

1. 增加重试/退避与取消机制，下载/哈希期间的进度细化
2. 接入账户配置同步、邮件、谱面模块
3. 补充维护模式、网络异常与超时场景测试

### 2026-12-28 — M3 稳健性：重试退避、取消、并发下载、下载进度与强制校验

**完成内容**

- `lp_error.gd`：新增 `CANCELLED` 常量与 `is_cancelled()`
- 新增 `lp_cancel.gd`：`LpCancelToken`（`cancel()` / `is_cancelled()` / `reset()`），可传给 `request_json` / `download_file` 取消单个请求
- `lp_client.gd`：
  - 新增属性 `max_retries`（默认 2）、`retry_base_delay_sec`（默认 0.5）、`retry_max_delay_sec`（默认 8.0）、`retry_non_idempotent`（默认 false）
  - 重试策略：仅对幂等方法（GET/HEAD/OPTIONS/PUT/DELETE）自动重试；POST/PATCH 默认不重试，`retry_non_idempotent = true` 后才重试（业务需自行保证幂等）。可重试错误：`timeout`/`network_error` 传输错误、HTTP 408/429/5xx；`503 service_maintenance` 为业务错误不重试
  - 退避：`base * 2^n` 指数退避，尊重响应头 `Retry-After`（秒，支持小数）或错误体 `retryAfterSeconds`，取较大值并受 `retry_max_delay_sec` 上限约束；退避等待按帧轮询，可被取消
  - 取消：`cancel_all_requests()`（取消所有在途请求/下载及退避等待并返回数量）、`get_active_request_count()`；`request_json(..., cancel_token := null)`；`download_file(..., cancel_token := null, progress_callback := Callable())`；取消返回 `LpError.CANCELLED` 且不重试
  - 下载进度：`get_downloaded_bytes()`、`download_progress(downloaded, total)` 信号与 `progress_callback`；下载/请求使用 `request_completed` 回调 + 按帧轮询代替阻塞 await，下载重试与进度轮询兼容
  - `HTTPRequest` 改为 `use_threads = false` 主循环轮询驱动，保证 `cancel_request()` 在 Godot 4.8 无头环境下立即返回且不留下未回收线程
- `lp_asset.gd`：
  - 新增 `max_concurrent_downloads`（默认 3），`sync()` 使用 worker 池并发下载变化文件并限制并发上限；保留每文件 `.part` + SHA256 校验 + 原子替换 + 成功立即持久化本地清单；`updated`/`obsolete` 排序保证结果确定性；`sync_progress`、`file_updated` 信号保留
  - 新增 `file_download_progress(module, file_name, downloaded, total)` 信号
  - 新增 `cancel_sync()` / `is_syncing()`；取消返回 `LpError.CANCELLED` 并清理 `.part` 文件；某文件失败会取消其余在途下载并等待全部 worker 退出
  - `sync(module, install_dir, verify_local := false)` 新增可选 `verify_local`：为 true 时对本地已存在且大小匹配的文件重算 SHA256，可检测同大小篡改并重下
  - `fetch_manifest(module, cancel_token := null)` 支持取消
- `tests/mock_server.gd`：支持 `delay_ms` / `chunk_size` / `chunk_delay_ms` 查询参数（延迟与分块流式响应）、并发峰值统计、可配置失败次数的 flaky / 429(Retry-After) / 503(service_maintenance) / drop_once / flaky_post 端点，新增 `parallel`、`slow`、`large` 模块与对应文件
- 测试扩展：
  - `tests/smoke.gd`：`LpCancelToken`、`CANCELLED` 错误、重试判定与退避/Retry-After/上限计算、默认属性
  - `tests/integration.gd`：5xx 重试恢复、`service_maintenance` 不重试、传输断连重试、429 `Retry-After` 延迟、POST 默认不重试与开启重试、`cancel_all_requests` / 取消令牌 / 退避等待取消 / 下载取消返回 `CANCELLED`、下载字节进度与 `get_downloaded_bytes()`、`LpAsset` 文件级字节进度、`verify_local` 检测同大小篡改、并发下载峰值等于上限且大于 1、同步取消清理 `.part`

**验证结果**

```text
godot --headless --import                                  -> 全局类注册成功（含新增 LpCancelToken）
godot --headless --path . --script res://tests/smoke.gd        -> SMOKE PASS
godot --headless --path . --script res://tests/integration.gd  -> INTEGRATION PASS
```

**过程中的问题与处理**

- Godot 4.8 无头环境下 `HTTPRequest.use_threads = true` 时调用 `cancel_request()` 会阻塞（工作线程等待阻塞中的 socket），导致取消测试挂起；改为 `use_threads = false` 主循环轮询驱动后取消立即返回，下载进度轮询与并发下载均正常；SHA256 仍使用 `Thread`。
- GDScript 编译器要求包含 `while true` 的协程函数有显式兜底 `return`，在重试循环后补上。
- 取消后 `HTTPRequest.queue_free()` 为延迟释放，Windows 上 `.part` 文件句柄需先 `cancel_request()` 关闭；测试确认取消后 `.part` 可立即删除。

**已知限制**

- `download_progress(downloaded, total)` 在并发下载时事件交错，单文件归属请用 `file_download_progress` 或 `progress_callback`；服务器未给 Content-Length 时 `total = -1`
- `Retry-After` 仅解析秒数（支持小数便于测试），未解析 HTTP-date；实际延迟受 `retry_max_delay_sec` 上限约束
- 非幂等 POST 仅在 `retry_non_idempotent = true` 时重试，响应丢失场景重复提交风险由业务承担
- 不做 Range 断点续传/差分更新；同一 `LpAsset` 不支持同时运行多个 `sync()`；会话文件仍明文存储

**下一步**

1. 进入 M4：接入账户资料/邮箱/密码修改、配置版本同步（`409 version_conflict`）、邮件、谱面列表/上传/删除（原始二进制流上传并显式设置 `Content-Length`）
2. 补充更多网络异常（超时、TLS 失败、重定向上限）与真实服务联调用例
3. M5 发布准备：token 加密存储、兼容性矩阵、版本号与变更记录

### 2026-12-28 — M4 账号与业务模块：资料/邮箱/密码、配置版本同步、邮件、谱面

**完成内容**

- `lp_client.gd`：
  - 新增 `request_raw(method, path, query, content_type, body, auth_mode, extra_headers, timeout_override, cancel_token)`：发送 `PackedByteArray` 原始请求体，使用 `HTTPRequest.request_raw`，显式设置 `Content-Length` 与 `Content-Type`（默认 `application/octet-stream`），附带 `User-Agent`、按 `AuthMode` 的鉴权头与额外请求头
  - 新增 `build_raw_headers(...)` 与 `_append_auth_headers(...)`；`build_headers(...)` 行为保持不变
  - `request_json` 与 `request_raw` 共用同一套前置校验、重试/退避、取消、超时与响应 JSON/HTTP 错误映射逻辑（内部请求统一以 `PackedByteArray` 经 `request_raw` 发送）
  - `_init()` 中初始化并暴露 `account: LpAccount`、`mail: LpMail`、`chart: LpChart`
- 新增 `lp_account.gd`（`LpAccount`，`client.account`）：`request_email_change_code`、`update_profile`（仅发送非空字段，成功发出 `profile_updated(user)`，保留 token）、`change_password`、`get_config`、`save_config`（任意 JSON 值，冲突暴露 `error.details["version"]`，不静默覆盖）
- 新增 `lp_mail.gd`（`LpMail`，`client.mail`）：`list`、`mark_read`、`delete`；使用 `AuthMode.BOTH`，id 路径编码
- 新增 `lp_chart.gd`（`LpChart`，`client.chart`）：`list_mine`、`upload`（读取本地 `.lpz` 并校验存在/扩展名，读取失败 `FILE_IO_ERROR`、非法名称 `INVALID_ARGUMENT`）、`upload_bytes`（原始二进制 + 显式 `Content-Length`）、`remove`；使用 `AuthMode.TOKEN`
- `lp_error.gd`：新增客户端错误常量 `INVALID_ARGUMENT`；`from_response` 继续将 `version` 等服务端附加字段保存在 `details`
- `tests/mock_server.gd`：
  - 请求解析改为二进制安全：按字节查找头结束、按 `Content-Length` 截取原始字节（不经 UTF-8 转换），并记录重复请求头供断言
  - 新增 `PATCH /api/account/me`、`POST /api/account/email-change/code`、`PUT /api/account/password`、`GET/PUT /api/account/config`（版本冲突返回 409 `version_conflict` + 当前 `version`）
  - 新增 `GET /api/mails`、`POST /api/mails/{id}/read`、`DELETE /api/mails/{id}`（强制 API Key + token）
  - 新增 `GET /api/charts/mine`、`PUT /api/charts/upload?name=...`（仅 token；缺失 `Content-Length` 返回 411、校验 Content-Type 与字节长度、记录原始上传字节、同名自动重命名）、`POST /api/charts/remove`（强制 token）
  - 登录与用户资料改为读取可变账户状态（支持邮箱/密码修改后重新登录）
- 测试扩展：
  - `tests/smoke.gd`：`build_raw_headers`（Content-Type/Content-Length/鉴权/额外头/User-Agent）、模块实例初始化、`LpChart` 本地校验错误、`request_raw` 未入树返回 `NOT_CONFIGURED`
  - `tests/integration.gd`：用户名更新与 `profile_updated`、邮箱验证码/缺少或错误验证码/邮箱更新、密码修改（错误当前密码 `invalid_current_password`、成功后保留 token、旧密码失效、新邮箱新密码重新登录）、配置默认值/保存版本 0→1/过期版本 409 且 `details["version"] == 1`/按服务端版本重试→2/数组与 `null` 配置、邮件列表/标记已读/删除/404/缺少 API Key 的客户端与服务端校验、谱面列表/含 NUL 与非 UTF-8 字节的原始上传字节保真/`Content-Length` 精确且无重复头/同名自动重命名/删除/404/仅 token 鉴权的免 API Key 客户端
- 文档：`README.md` 新增账号/配置/邮件/谱面用法、接口鉴权说明、原始上传与 `version_conflict` 说明、测试覆盖说明

**验证结果**

```text
godot --headless --import                                  -> 全局类注册成功（含新增 LpAccount / LpMail / LpChart）
godot --headless --path . --script res://tests/smoke.gd        -> SMOKE PASS
godot --headless --path . --script res://tests/integration.gd  -> INTEGRATION PASS
godot --headless --path . --check-only --script res://examples/quickstart.gd -> 语法检查通过
```

**过程中的问题与处理**

- Godot 4.8 的 `HTTPRequest.request_raw` 与显式 `Content-Length` 头配合正常：mock 服务确认收到的头无重复且长度等于原始字节数；同时确认请求体中的 NUL 与非 UTF-8 字节（`0x00`、`0xff` 等）按字节原样到达，旧 mock 将整个请求转换字符串会破坏二进制，已改为按字节解析头与请求体。
- 为保持 `request_json` 的重试/取消/错误映射一致，内部请求路径统一改为 `request_raw` 发送 UTF-8 字节；现有 M0–M3 测试全部保持通过，公共 API 向后兼容。
- `LpError.from_response` 已会把 `version` 保留到 `details`，无需修改解析逻辑，仅补充测试验证 409 响应。

**已知限制**

- 谱面上传一次性读入整个 `.lpz` 到内存，不做分片/流式，受服务端 `CLOUD_UPLOAD_MAX_BYTES` 约束；`upload`/`upload_bytes` 暂不支持取消令牌
- `LpAccount.save_config` 不提供自动合并/重试；业务需在 `version_conflict` 时读取服务端当前配置合并后重试
- 邮件仅覆盖客户端接口（列表/已读/删除），管理员邮件与云资源管理接口不在 SDK 范围
- 非幂等请求（POST/PATCH）仍默认不重试；原有限制（`Retry-After` 不解析 HTTP-date、会话明文存储、无 Range 续传等）保持不变

**下一步**

1. 进入 M5 发布准备：token 加密存储、兼容性矩阵（Godot 4.x 各版本）、文档完善、版本号与变更记录
2. 视需要补充更多网络异常（超时、TLS 失败、重定向上限）与真实服务联调用例

### 2026-12-28 — M5 发布准备：token 加密存储、兼容性矩阵、版本号与文档/变更记录

**完成内容**

- `lp_session_store.gd`：会话文件改为加密二进制存储（默认路径仍为 `user://lpservice/session.json`，保留 `.json` 后缀兼容旧版本）
  - 文件格式：`LPSESS` 魔数（6 字节）+ 格式版本字节（`FORMAT_VERSION = 1`）+ 16 字节随机 IV（`Crypto.generate_random_bytes`）+ AES-256-CBC/PKCS7 密文 + 32 字节 SHA-256 MAC（覆盖头部、IV 与密文，encrypt-then-MAC）
  - 明文为 UTF-8 JSON 信封：`{"format":"lpservice-session","version":1,"payload":"<会话 JSON 字符串>"}`
  - 密钥派生：`SHA-256(KEY_SALT + device_id + ":" + encryption_key + ":" + label)`（`label` 为 `enc`/`mac`）；`device_id = OS.get_unique_id()`（Web 上固定为空字符串，避免 Web 调用报错并保持确定性）
  - 新增可选 `encryption_key` 属性与 `set_encryption_key()`（混入应用自定义密钥，可链式返回自身）；`path` 仍可覆盖以便测试隔离
  - 旧版明文 JSON 会话迁移：`load_session()` 检测到非 `LPSESS` 且以 `{` 开头的 JSON 对象时按旧格式读取返回，并尽力 `save_session()` 加密写回同一路径（失败仅告警）
  - 失败处理：文件不存在返回 `success({})`；读取失败 `FILE_IO_ERROR`；截断/篡改/MAC 不匹配/版本不支持/密钥错误统一返回 `DECRYPTION_ERROR` 且不崩溃；`restore_session()` 返回 `false`
  - 保持 `save_session(session) -> LpResult`、`load_session() -> LpResult`、`clear_session()` 公共 API 兼容
- `lp_error.gd`：新增客户端错误常量 `DECRYPTION_ERROR := "decryption_error"` 与 `is_decryption_error()`
- `lp_client.gd`：版本升级为 `const VERSION := "1.0.0"`，新增别名 `SDK_VERSION := VERSION`，`USER_AGENT := "lpservice-godot/" + VERSION`（原为 `0.2.0`）
- `CHANGELOG.md`：新增 Keep a Changelog 风格的 `1.0.0` 变更记录（登录/会话、账号/配置/邮件/谱面、资源更新、稳健性、安全存储、测试、兼容性、GPLv3 许可）
- `README.md`：全面完善——移除过时描述，补齐 `LpClient`/`LpCancelToken`/`LpAuth`/`LpSessionStore`/`LpAsset`/`LpAccount`/`LpMail`/`LpChart` 完整 API、鉴权模式表、客户端错误码表（含 `decryption_error`）、会话加密格式/迁移/安全边界、Godot 4.x 兼容性矩阵与 API 审计、测试说明、常见问题与限制、许可证说明
- `DEVELOPMENT.md`：标记 M5 完成，更新设计决策表（会话加密方案、迁移策略、解密错误、版本号、兼容性矩阵口径），新增本条开发记录
- `examples/quickstart.gd`：补充会话加密说明、可选 `session_encryption_key` 配置以及 account/mail/chart 简要注释，保持最小可运行示例
- 测试扩展：
  - `tests/smoke.gd`：版本号/`SDK_VERSION`/`USER_AGENT` 与请求头一致性；会话加密往返、新实例读取、原始文件字节不含 token/用户数据、旧明文迁移后重新加密并可由 `restore_session()` 恢复、损坏/非 JSON/篡改密文返回 `DECRYPTION_ERROR` 且 `restore_session()` 为 `false`、自定义密钥正确/错误/缺失
  - `tests/integration.gd`：会话文件原始字节不含明文 token、旧明文会话恢复并调用 `me` 且磁盘转为密文、损坏会话恢复失败
- 兼容性结论：本机仅有 Godot `4.8.stable.official.6b1d9928d`，作为**唯一已实测版本**；对 SDK 使用的全部 API 做了官方文档核对，`HTTPRequest.request_raw`、`get_downloaded_bytes`、`get_body_size`、`cancel_request`、`FileAccess` 加密/读写、`AESContext`、`Crypto.generate_random_bytes`、`HashingContext`、`OS.get_unique_id`、`String.sha256_text` 等在 Godot 4.0 文档中均已存在，故最低理论版本标为 4.0，4.0–4.7 诚实标注为“预期可用（未实测）”；`project.godot` 无版本字段，未修改

**验证结果**

```text
godot --headless --import                                  -> 全局类注册成功（LpClient / LpError / LpSessionStore 等）
godot --headless --path . --script res://tests/smoke.gd        -> SMOKE PASS
godot --headless --path . --script res://tests/integration.gd  -> INTEGRATION PASS
godot --headless --path . --check-only --script res://examples/quickstart.gd -> 语法检查通过
```

**过程中的问题与处理**

- 最初采用 `FileAccess.open_encrypted_with_pass`（Godot `GDEC` 容器）实现会话加密，但验证中发现：读取旧明文文件、损坏文件或错误密钥时引擎会输出 `ERROR: Condition "magic != 0x43454447"` / `MD5 sum ... does not match` 日志；且翻转密文末尾填充字节不会被发现（最后一块未使用字节被忽略），不利于“损坏文件优雅失败”。改为自描述二进制格式：明文 `LPSESS` 魔数 + 版本字节 + 随机 IV + `AESContext` AES-256-CBC/PKCS7 密文 + SHA-256 MAC（encrypt-then-MAC）。预期错误路径不再产生引擎错误日志，任意密文/头部/MAC 篡改都被 MAC 拒绝，且未引入外部依赖。
- Godot 4.8 中 `Crypto.encrypt/decrypt` 的 `key` 参数要求 `CryptoKey`（非对称用途），不适合直接传对称密钥，故仅使用 `Crypto.generate_random_bytes(16)` 生成 IV，对称加解密用 `AESContext`（4.0 起支持 CBC），并手写 PKCS7 填充/去填充；密钥/IV 均为 32/16 字节，符合 AESContext 要求。
- 测试中 `PackedByteArray.find()` 在 4.8 接受的是字节 `int` 而非 `PackedByteArray`，检查磁盘原始字节不含明文改为 `hex_encode()` 后做子串匹配。
- 旧明文文件与损坏文件识别：先检查 `LPSESS` 魔数与 JSON 对象起始字节 `{`，再决定解密或旧版解析，并使用 `JSON.new().parse()` 避免无意义的日志；密文解析失败不尝试按明文读取，直接返回 `DECRYPTION_ERROR`。
- Web 上 `OS.get_unique_id()` 返回空字符串并可能输出错误日志；通过 `OS.has_feature("web")` 在 Web 上固定使用空设备 ID（仍保持同一环境内确定性）。

**已知限制**

- 会话加密密钥材料（设备 ID + 固定盐 + 可选应用密钥）在设备本地可获得，属于**设备绑定静态混淆/防明文落盘**，不能抵御能在设备上执行代码的本地攻击者；token 运行时仍在内存/可能进入业务日志；`clear_session()` 不提供安全擦除
- `OS.get_unique_id()` 可能因重装/升级系统或更换硬件而变化，导致旧会话 `DECRYPTION_ERROR`，此时需重新登录；更改 `encryption_key` 同理；不提供跨设备迁移/自动 rekey
- 兼容性仅 Godot 4.8 实测；4.0–4.7 为文档核对后的预期结果，未运行测试；Web 平台会话加密基于空设备 ID
- 原有业务限制保持不变：谱面上传一次性读入内存且不支持取消令牌；不做 Range 断点续传/差分更新；POST/PATCH 默认不重试；`Retry-After` 不解析 HTTP-date；`save_config` 不自动合并；管理端接口不在范围
- 会话文件路径保持 `user://lpservice/session.json`，但内容已是二进制密文（文档已明确说明，避免误用文本工具打开）

**下一步**

1. 在可获得多版本 Godot 二进制时执行 4.0/4.2/4.4/4.6/4.8 兼容性矩阵实测（至少冒烟与集成测试）
2. 视需要补充真实 lpservice 服务联调用例、自定义 TLS/代理配置、会话 rekey/迁移辅助
3. 后续增强：谱面流式上传与取消令牌、Range 断点续传/差分更新（仍属非目标，按需求推进）

### 2026-12-28 — 登录对话框组件（`LpLoginDialog`）

**完成内容**

- 新增 `addons/lpservice/lp_login_dialog.gd`（`class_name LpLoginDialog extends Control`）
  - 全屏模态浮层（Scrim + 居中卡片），默认隐藏，`open(client)` 显示；纯代码构建 UI，不引入场景/贴图/字体文件
  - Material Design 3 浅色配色（与服务端管理后台一致）：`surface-container-high` 28px 圆角卡片与阴影、56px 描边输入框（聚焦 2px primary、错误态 error 边框）、44px 填充主按钮、文字按钮（忘记密码/注册账号）、图标关闭按钮、`error-container` 错误横幅
  - 使用 `Theme` + `SystemFont`（Roboto / Noto Sans SC / PingFang SC / Microsoft YaHei 等回退）保证无外部字体时中文正常渲染
  - 登录调用 `client.auth.login()`；提交前校验空值与邮箱格式，请求期间禁用输入与按钮并显示“登录中…”，成功清空密码/隐藏浮层并发出 `login_succeeded(session)` 与 `closed`，失败显示中文错误横幅并发出 `login_failed(error)`
  - 忘记密码/注册账号按钮调用 `OS.shell_open`，默认地址 `<client.base_url>/dashboard`（管理后台登录页提供邮箱验证码找回密码与注册），支持 `forgot_password_url` / `register_url` 覆盖及 `open_url_handler` 自定义；打开失败在对话框内提示手动访问地址
  - Enter 在邮箱框跳到密码框、在密码框提交；Esc 关闭（请求中忽略）；窄视口下卡片宽度自适应 280–400px
- 文档：`README.md` 新增组件用法与 API 参考、目录结构与测试说明；`CHANGELOG.md` 补充 1.0.0 条目
- 测试：
  - `tests/smoke.gd` 新增 `_test_login_dialog`：错误文案映射、邮箱校验、M3 样式与按钮文案、空值/非法邮箱校验与清错、默认/自定义 URL、按钮触发、`open_url_handler` 失败与缺失地址提示、`closed` 信号
  - `tests/integration.gd` 新增 `_test_login_dialog`：错误密码时 busy 流程/错误映射/保持打开，正确密码登录成功关闭浮层并认证客户端，忘记密码/注册按钮打开 `_base_url + "/dashboard"`

**验证结果**

```text
godot --headless --import                                         -> 全局类注册成功（含 LpLoginDialog）
godot --headless --path . --script res://tests/smoke.gd           -> SMOKE PASS
godot --headless --path . --script res://tests/integration.gd     -> INTEGRATION PASS
```

**决策与说明**

- 浏览器链接默认指向 `<base_url>/dashboard`：服务端未提供独立的找回密码/注册页面路由，管理后台登录页已内嵌这两个邮箱验证码流程；保留 URL 属性与 `open_url_handler` 以便业务接入独立门户页或自定义打开方式
- `OS.shell_open` 在无桌面浏览器环境可能失败，组件将失败结果转为对话框内提示，不抛出异常
- 程序修改 `LineEdit.text` 不会触发 `text_changed`，冒烟测试通过显式发送信号验证“输入清除错误”逻辑

### 后续记录模板

```markdown
### YYYY-MM-DD — 标题

**完成内容**
- ...

**验证结果**
- ...

**问题与处理 / 决策变更**
- ...

**下一步**
- ...
```
