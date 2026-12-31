# lpservice Godot SDK

使用 GDScript 将 Godot 4 游戏客户端接入 lpservice 的 SDK。当前版本 **1.0.0**（变更见 [CHANGELOG.md](CHANGELOG.md)），覆盖：

- **登录与会话**：邮箱密码登录、邮箱验证码注册、找回密码、`me`、登出、会话持久化与恢复
- **登录对话框组件**：Material Design 3 风格 `LpLoginDialog`，邮箱密码登录、加载/错误状态，忘记密码/注册账号按钮跳转浏览器
- **账号与业务模块**：修改资料/邮箱/密码、配置版本同步（`409 version_conflict`）、邮件列表/标记已读/删除、谱面列表/原始二进制上传/删除
- **资源更新**：清单合并与增量同步、`.part` 下载 + SHA256 校验 + 原子替换、并发下载、逐文件持久化本地清单、可选强制校验
- **稳健性**：指数退避重试、`Retry-After`、取消令牌与全局取消、字节级下载进度
- **安全存储**：会话 token 加密落盘（AES-256-CBC + SHA-256 MAC）、旧明文会话自动迁移
- **本地验证**：无头冒烟测试 + 进程内 mock 服务集成测试（纯 GDScript，零外部依赖）

开发目标、设计决策与完整历程见 [DEVELOPMENT.md](DEVELOPMENT.md)。

## 环境要求与兼容性矩阵

- Godot 4.x（开发/测试工程 `project.godot` 使用 `config/features=PackedStringArray("4.8")`）
- 服务端 lpservice 可用，配置好 `API_KEY` 与目标模块

| Godot 版本 | 状态 | 说明 |
| --- | --- | --- |
| **4.8 stable**（`4.8.stable.official.6b1d9928d`） | **已实测** | 本 SDK 全部测试与脚本检查在此版本通过（Windows 无头） |
| 4.7 / 4.6 / 4.5 / 4.4 / 4.3 / 4.2 / 4.1 | 预期可用（未实测） | 仅完成 API 文档核对，未在本机运行；如遇引擎行为差异请反馈 |
| 4.0 | 预期可用（未实测） | SDK 用到的 API（见下表）在 4.0 文档中均已存在，但未运行测试；旧版本的 HTTPRequest 取消/下载表现可能不同 |
| 3.x | 不支持 | 使用 Godot 4 语法与 API（`await`、类型化数组、`HTTPRequest.request_raw` 等） |

### API 兼容性审计

| 使用的 API | 最低版本（文档核对） | 用途与备注 |
| --- | --- | --- |
| `HTTPRequest.request_raw` / `request` / `request_completed` | 4.0 | JSON/原始二进制请求与响应回调；`headers` 为 `PackedStringArray` |
| `HTTPRequest.get_body_size()` / `get_downloaded_bytes()` | 4.0 | 下载进度轮询；无 `Content-Length` 时 `total = -1` |
| `HTTPRequest.cancel_request()` / `use_threads = false` | 4.0 | 取消在途请求；使用主循环轮询驱动，规避 4.8 无头环境下线程模式取消阻塞 |
| `HTTPRequest.download_file` / `timeout` / `max_redirects = 5` | 4.0 | 流式下载直链 |
| `FileAccess` / `DirAccess` / `JSON` | 4.0 | 会话与本地清单文件读写、原子替换 |
| `AESContext`（CBC）/ `Crypto.generate_random_bytes()` | 4.0 | 会话文件 AES-256-CBC 加密与随机 IV |
| `HashingContext`（SHA-256） | 4.0 | 会话密钥派生/MAC、文件哈希 |
| `Thread` / `Callable` / 信号 / `await` | 4.0 | 工作线程哈希、进度回调、异步流程 |
| `OS.get_unique_id()` / `OS.has_feature("web")` | 4.0 | 设备绑定密钥材料；Web 上按空字符串处理 |
| `String.sha256_text()` / `String.md5_text()` / `uri_encode()` / `to_utf8_buffer()` | 4.0 | 文本摘要、本地清单命名、URL 编码 |
| `Time.get_ticks_usec()`、`String`/`PackedByteArray` 基础方法 | 4.0 | 可取消退避等待、响应解析 |

**已知兼容注意点**

- 仅 **4.8.stable** 实际运行验证；4.0–4.7 为基于官方文档的预期值，未实测。
- `HTTPRequest.use_threads = false` 是有意选择：在 Godot 4.8 无头环境下 `use_threads = true` 时调用 `cancel_request()` 会阻塞；其他版本若行为不同也仍可工作，但取消响应速度可能不同。
- Web 平台 `OS.get_unique_id()` 返回空字符串并可能产生引擎日志；SDK 在 Web 上固定使用空设备 ID（仍可确定性加解密，建议配合 `encryption_key` 并注意浏览器存储隔离）。

## 目录结构

```text
sdk/
├── project.godot              # 开发/测试用 Godot 工程（可直接用编辑器打开）
├── README.md
├── CHANGELOG.md               # 版本变更记录（1.0.0）
├── DEVELOPMENT.md             # 开发目标、设计决策、里程碑与开发历程
├── addons/lpservice/          # SDK 本体（复制到游戏工程的 addons/ 即可）
│   ├── lp_client.gd           # LpClient：请求封装（JSON/原始二进制）、凭据、下载、重试/取消、错误映射、版本常量
│   ├── lp_auth.gd             # LpAuth：登录/注册/找回密码/me/登出/会话恢复
│   ├── lp_login_dialog.gd     # LpLoginDialog：Material Design 3 登录对话框组件（浏览器跳转忘记密码/注册）
│   ├── lp_account.gd          # LpAccount：资料/邮箱/密码修改、配置版本同步
│   ├── lp_mail.gd             # LpMail：邮件列表/标记已读/删除
│   ├── lp_chart.gd            # LpChart：谱面列表/原始二进制上传/删除
│   ├── lp_session_store.gd    # LpSessionStore：会话加密存储、旧明文迁移
│   ├── lp_cancel.gd           # LpCancelToken：请求取消令牌
│   ├── lp_asset.gd            # LpAsset：清单合并、增量同步、SHA256 校验、并发下载
│   ├── lp_error.gd            # LpError：统一错误结构
│   └── lp_result.gd           # LpResult：成功/失败返回值
├── examples/quickstart.gd     # 最小接入示例
└── tests/                     # 纯 GDScript 冒烟与集成测试（自带 mock 服务）
```

## 接入方式

1. 将 `addons/lpservice/` 复制到你的 Godot 工程的 `addons/` 目录（无需启用编辑器插件）。
2. 在场景中创建一个 `Node`，挂载 `LpClient` 脚本或在代码中 `LpClient.new()` 并加入场景树。
3. 配置服务地址与 API Key，然后调用 `client.auth` / `client.asset` / `client.account` / `client.mail` / `client.chart`。

```gdscript
var client := LpClient.new()
client.configure("https://lpservice.thirhythm.top", "your-api-key")
add_child(client)

# 恢复本地保存的登录状态（会话文件已加密；失效时服务端返回 401）
client.auth.restore_session()

var login: LpResult = await client.auth.login("alice@example.com", "password123")
if not login.ok:
    match login.error.code:
        LpError.INVALID_CREDENTIALS:
            print("邮箱或密码错误")
        LpError.ACCOUNT_BANNED:
            print("账户已封禁: ", login.error.details.get("bannedUntil"))
        LpError.SERVICE_MAINTENANCE:
            print("服务维护中")
    return

# 同步模块资源到本地目录
client.asset.sync_progress.connect(func(module, completed, total, file_name):
    print("[%s] %d/%d %s" % [module, completed, total, file_name])
)
var sync: LpResult = await client.asset.sync("sympathy", "user://song_packages/sympathy")
if not sync.ok:
    print("同步失败: ", sync.error)
else:
    print("更新 %d 个文件，未变化 %d 个" % [sync.data["updated"].size(), int(sync.data["unchanged"])])
```

更完整的登录失败分类处理见 [examples/quickstart.gd](examples/quickstart.gd)。

### 鉴权模式（AuthMode）

服务端区分服务级 API Key 与账户 token，SDK 通过 `LpClient.AuthMode` 组装请求头：

| AuthMode | 发送的请求头 | 典型接口 |
| --- | --- | --- |
| `NONE` | 无 `X-API-Key`、无 `Authorization` | 登录、注册、注册验证码、找回密码 |
| `API_KEY` | `X-API-Key: <api_key>` | `/api/sha256`、`/api/download`（账户 token 不能替代 API Key） |
| `TOKEN` | `Authorization: Bearer <token>` | `/api/account/me`、`/api/account/*`、`/api/charts/*`、登出 |
| `BOTH` | `X-API-Key` + `Authorization` | `/api/mails*`（普通 `user` 账户需同时携带两者） |

缺少所需凭据时，SDK 在发请求前返回 `LpError.UNAUTHORIZED`（`api_key is not configured` 或 `account token is empty; login first`）。

### 稳健性用法（重试 / 取消 / 进度 / 强制校验）

```gdscript
# 重试策略（默认值如下）：幂等请求最多重试 2 次，指数退避 0.5s 起、上限 8s
client.max_retries = 2
client.retry_base_delay_sec = 0.5
client.retry_max_delay_sec = 8.0
client.retry_non_idempotent = false  # POST/PATCH 默认不重试

# 字节级下载进度（并发下载时事件交错；按文件归属用 client.asset.file_download_progress）
client.download_progress.connect(func(downloaded: int, total: int) -> void:
    print("已下载 %d / %d 字节" % [downloaded, total])
)

# 取消单个请求：创建令牌并作为 cancel_token 传入 request_json / request_raw / download_file
var token := LpCancelToken.new()
# 在协程中例如：
# var res: LpResult = await client.request_json(
#     HTTPClient.METHOD_GET, "/api/account/me", {}, null, LpClient.AuthMode.TOKEN, -1.0, token)
token.cancel()  # 在途请求返回 error.code == LpError.CANCELLED，且不会重试

# 取消全部在途请求/下载（含退避等待）
client.cancel_all_requests()

# 同步：并发下载 + 强制校验本地文件（检测同大小篡改）
client.asset.max_concurrent_downloads = 3
var verified_sync: LpResult = await client.asset.sync("sympathy", "user://song_packages/sympathy", true)
if not verified_sync.ok and verified_sync.error.is_cancelled():
    print("同步已取消")
# 也可在同步中调用 client.asset.cancel_sync()
```

### 账号、配置、邮件与谱面

```gdscript
# 修改资料（只发送非空字段；修改邮箱前需先向新邮箱获取验证码）
var code_res: LpResult = await client.account.request_email_change_code("alice_new@example.com")
var profile: LpResult = await client.account.update_profile("alice_new", "alice_new@example.com", "123456")
if not profile.ok:
    print("更新资料失败: ", profile.error)
client.account.profile_updated.connect(func(user: Dictionary): print("资料已更新: ", user["username"]))

# 修改密码（保留当前 token；当前密码错误返回 400 invalid_current_password）
var pwd: LpResult = await client.account.change_password("password123", "newpassword123")

# 配置版本同步：409 version_conflict 时服务端当前版本在 error.details["version"]
var cfg: LpResult = await client.account.get_config()
if cfg.ok:
    var saved: LpResult = await client.account.save_config({"theme": "dark"}, int(cfg.data["version"]))
    if not saved.ok and saved.error.code == "version_conflict":
        # 不要静默覆盖：基于服务端当前 config 合并后，使用服务端版本重试
        var server_version := int(saved.error.details["version"])
        print("配置版本冲突，服务端当前版本: ", server_version)

# 邮件（普通用户需要 API Key + 账户 token）
var mails: LpResult = await client.mail.list()
if mails.ok:
    for mail in mails.data["mails"]:
        print(mail["id"], " ", mail["title"])
var read_res: LpResult = await client.mail.mark_read("mail-id")
var del_res: LpResult = await client.mail.delete("mail-id")

# 谱面（仅账户 token，无需 API Key）
var charts: LpResult = await client.chart.list_mine()
if charts.ok:
    print("我的谱面: ", charts.data["charts"].size(), " 跳过: ", charts.data["skipped"])
var upload: LpResult = await client.chart.upload("user://song.lpz")
if upload.ok:
    print("已上传: ", upload.data["name"], " 服务端重命名: ", upload.data["renamed"])
    var removed: LpResult = await client.chart.remove(upload.data["path"])
```

### 登录对话框组件（LpLoginDialog）

`LpLoginDialog` 是基于 `Control` 的全屏模态浮层（默认隐藏，加入场景树后调用 `open(client)` 显示），使用 Material Design 3 配色与自绘 `StyleBoxFlat` / `SystemFont` 构建，不依赖外部场景、图片或字体资源。组件直接调用 `client.auth.login()` 完成登录：

```gdscript
var dialog := LpLoginDialog.new()
add_child(dialog)
# 可选：覆盖浏览器打开的页面；留空默认使用 <client.base_url>/dashboard
dialog.forgot_password_url = "https://lpservice.thirythm.top/dashboard"
dialog.register_url = "https://lpservice.thirythm.top/dashboard"
dialog.login_succeeded.connect(func(session: Dictionary): print("欢迎，", session["user"]["username"]))
dialog.login_failed.connect(func(error: LpError): print("登录失败: ", error.code))
dialog.closed.connect(func(): print("登录对话框已关闭"))
dialog.open(client)  # 显示并聚焦邮箱/密码输入框
# 点击“忘记密码”/“注册账号”按钮后，通过 OS.shell_open 在系统浏览器打开对应页面
```

- **登录成功**：由 `LpAuth` 写入 `client.token` 并持久化会话，组件清空密码并隐藏浮层，发出 `login_succeeded(session)` 与 `closed`。
- **登录失败**：保留浮层并显示错误横幅（`invalid_credentials`、`account_banned` 含 `bannedUntil`、`service_maintenance`、超时、网络错误等已映射为中文提示），发出 `login_failed(error)`。
- **客户端校验**：邮箱/密码为空或邮箱格式不合法时直接提示并高亮对应输入框；请求进行中禁用输入与按钮，防止重复提交。
- **键盘操作**：`Enter` 在邮箱框跳到密码框、在密码框提交登录；`Esc` 关闭（请求进行中不响应关闭）。
- **忘记密码 / 注册账号**：默认跳转到 `<client.base_url>/dashboard`（管理后台登录页提供邮箱验证码找回密码与注册入口）；可用 `forgot_password_url` / `register_url` 覆盖，或设置 `open_url_handler`（接收 URL，可返回 `Error` 或空）接管打开方式。打开失败时在对话框内提示手动访问地址。
- **平台注意**：`OS.shell_open` 依赖系统默认浏览器；Web 平台由浏览器新标签页打开；无桌面浏览器环境会走失败提示分支。

### 会话存储与加密

默认路径仍为 `user://lpservice/session.json`（保留 `.json` 后缀以兼容旧版本/既有配置，但文件内容是加密二进制）。可通过 `client.auth.session_store.path` 修改路径，或直接使用 `LpSessionStore.new(path, encryption_key)`。

- **加密格式**：`LPSESS` 魔数（6 字节）+ 格式版本字节（当前 `1`）+ 16 字节随机 IV + AES-256-CBC/PKCS7 密文 + 32 字节 SHA-256 MAC（覆盖头部、IV 与密文，encrypt-then-MAC）。密文解密后是 UTF-8 JSON 信封 `{"format":"lpservice-session","version":1,"payload":"<会话 JSON 字符串>"}`。
- **密钥派生**：`SHA-256(KEY_SALT + device_id + ":" + encryption_key + ":" + label)`，`label` 分别为 `enc` / `mac`；`device_id` 取 `OS.get_unique_id()`（Web 上固定为空字符串），`KEY_SALT` 为固定命名空间盐。
- **可选应用密钥**：`client.auth.session_store.encryption_key = "..."` 或 `set_encryption_key("...")` 混入自定义密钥；更改 `encryption_key` 后旧会话文件无法解密（需重新登录）。
- **旧版迁移**：`load_session()` 发现文件不是 `LPSESS` 格式且是 JSON 对象时，按旧版明文会话读取返回，并尽力重新以加密格式写回同一路径；迁移失败仅发出警告，不影响本次读取。
- **失败处理**：文件不存在返回成功且 `data = {}`；文件读取失败返回 `LpError.FILE_IO_ERROR`；密文被截断/篡改、MAC 校验失败、格式版本不认识、密钥错误（含设备 ID 变化）返回 `LpError.DECRYPTION_ERROR`（`error.is_decryption_error()`）；`restore_session()` 返回 `false` 且不抛出/不崩溃。
- **安全边界（重要）**：设备 ID 与固定盐都可在本地获得，可选 `encryption_key` 也需随应用分发，因此这是**设备绑定的静态混淆/防窥探**（避免明文落盘、便于通过简单拷贝/扫描发现 token），**不是**能抵御本地攻击者的强安全方案。`OS.get_unique_id()` 在重装/升级系统或更换硬件后可能变化，导致旧会话解密失败，此时引导用户重新登录即可；token 在运行时仍存在于内存，也可能因业务日志泄漏；`clear_session()` 仅删除文件，不提供安全擦除。

```gdscript
# 可选：混入应用自定义密钥（需在 restore_session/login 前设置，且所有设备保持一致）
client.auth.session_store.set_encryption_key("your-app-session-secret")
```

## API 参考

### LpClient

| 成员 | 说明 |
| --- | --- |
| `VERSION` / `SDK_VERSION` | SDK 版本常量，当前为 `"1.0.0"`（两者相等） |
| `USER_AGENT` | 请求 User-Agent，`"lpservice-godot/" + VERSION` |
| `configure(base_url, api_key := "", token := "")` | 设置服务地址与凭据，返回自身 |
| `request_json(method, path, query, body, auth_mode, timeout_override, cancel_token := null)` | 发送 JSON 请求，返回 `LpResult`；按重试策略自动重试，支持取消令牌 |
| `request_raw(method, path, query, content_type, body, auth_mode, extra_headers, timeout_override, cancel_token := null)` | 发送原始二进制请求体（`PackedByteArray`），显式设置 `Content-Length` 与 `Content-Type`（默认 `application/octet-stream`），附带 `User-Agent`、鉴权头与 `extra_headers`；响应 JSON 解析、错误映射、重试与取消行为同 `request_json` |
| `download_file(url, dest_path, timeout_override := 0.0, cancel_token := null, progress_callback := Callable())` | 将下载直链直接写入磁盘，返回 `LpResult`；支持重试、取消、进度回调 `(downloaded, total)`；不附带任何 lpservice 凭据 |
| `build_url(path, query := {})` / `build_headers(auth_mode, has_json_body)` / `build_raw_headers(auth_mode, content_type, content_length, extra_headers := [])` | 构造 URL 与请求头（可单独用于检查/测试） |
| `auth` / `asset` / `account` / `mail` / `chart` | 已初始化的模块实例 |
| `AuthMode` | `NONE` / `API_KEY` / `TOKEN` / `BOTH`，对应服务端双凭据规则 |
| `is_authenticated()` | 当前是否持有账户 token |
| `timeout_sec` | 默认请求/下载超时，默认 `15.0` 秒；`download_file` 默认 `0.0`（不限时） |
| `max_retries` | 可重试失败后的最大重试次数，默认 `2`；`0` 关闭重试 |
| `retry_base_delay_sec` / `retry_max_delay_sec` | 指数退避起始延迟（默认 `0.5`）/ 单次延迟上限（默认 `8.0`），单位秒 |
| `retry_non_idempotent` | 默认 `false`：仅 GET/HEAD/OPTIONS/PUT/DELETE 重试；设为 `true` 后 POST/PATCH 也重试 |
| `cancel_all_requests()` | 取消全部在途请求/下载及退避等待，返回被取消的请求数；取消的调用返回 `LpError.CANCELLED` 且不重试 |
| `get_active_request_count()` | 当前在途请求/下载数量（含退避等待） |
| `get_downloaded_bytes()` | 当前/最近一次下载已下载的字节数（并发下载时可能交错） |
| 信号 `download_progress(downloaded, total)` | 下载字节进度；`total` 未知时为 `-1`，并发下载时各下载事件交错 |

**重试说明**：可重试错误包括传输类错误（`timeout`、`network_error`，例如超时、无法连接、连接中断、无响应）、HTTP `408`/`429`/`5xx`；`503 service_maintenance` 为结构化业务错误，**不会重试**。延迟按 `retry_base_delay_sec * 2^n` 指数增长，若响应含 `Retry-After` 头（秒，支持小数）或错误体含 `retryAfterSeconds`，取较大值，并受 `retry_max_delay_sec` 封顶。退避等待期间可被取消。

**原始二进制上传**：`request_raw` 通过 `HTTPRequest.request_raw` 发送字节数组，始终显式附带 `Content-Length: <字节数>`（服务端缺失时返回 `411 length_required`）；响应仍按 JSON 解析；非 2xx 映射为 `LpError`（含 `error` 之外的附加字段到 `details`）。

### LpCancelToken

`LpCancelToken` 用于取消单个请求或下载：`cancel()`、`is_cancelled()`、`reset()`。创建后作为 `cancel_token` 传入 `request_json` / `request_raw` / `download_file`（以及 `asset.fetch_manifest`），调用 `cancel()` 后在途请求返回 `LpError.CANCELLED`；已取消的令牌在发起前即返回 `CANCELLED`，可用 `reset()` 复用。

### LpAuth（`client.auth`）

- `login(email, password)`：成功后写入 `client.token`、持久化会话并发出 `logged_in`
- `register_code(email)` / `register(username, email, password, code)`
- `request_password_reset_code(email)` / `reset_password(email, code, new_password)`
- `me()`、`logout()`（登出或 401 时清除本地会话并发出 `logged_out`）
- `restore_session()`：从本地恢复 token，返回 `bool`；文件缺失/无 token/解密失败均返回 `false`（失败细节可调用 `session_store.load_session()` 查看，如 `DECRYPTION_ERROR`）；过期由服务端 401 判定
- `clear_session()`：清空内存 token 并删除会话文件
- `session_store`：`LpSessionStore` 实例，可改 `path` / `encryption_key` 或调用 `set_encryption_key()`
- 信号：`logged_in(session)`、`logged_out`

### LpLoginDialog

Material Design 3 风格登录对话框组件（`Control`，铺满父级/视口的模态浮层，默认隐藏）。

| 成员 | 说明 |
| --- | --- |
| `client` | 登录使用的 `LpClient`，可在 `open(client)` 传入 |
| `forgot_password_url` / `register_url` | 浏览器跳转地址覆盖；空字符串使用 `<client.base_url>/dashboard` |
| `open_url_handler` | 可选 `Callable(url)`，替代 `OS.shell_open`（可返回 `Error` 整型，便于自定义或测试） |
| `open(client := null)` | 显示浮层，清空密码与错误、启用输入并聚焦邮箱/密码框 |
| `close()` | 隐藏浮层并发出 `closed`；请求进行中忽略 |
| `submit_login()` | 提交邮箱 + 密码登录（按钮/回车触发，也可手动调用） |
| `open_forgot_password()` / `open_register()` | 在浏览器打开对应页面，返回 `Error` 码；失败时显示手动访问提示 |
| `resolve_forgot_password_url()` / `resolve_register_url()` | 解析最终跳转地址 |
| `is_busy()` / `get_error_message()` / `clear_error()` | 查询请求状态 / 当前错误 / 清除错误与字段高亮 |
| 静态 `describe_login_error(error)` / `is_valid_email(email)` | 错误文案映射 / 邮箱格式校验 |
| 信号 `login_succeeded(session)` / `login_failed(error)` / `closed` | 登录成功 / 登录失败 / 浮层关闭 |

### LpSessionStore

- `path`：会话文件路径，默认 `user://lpservice/session.json`（加密内容）
- `encryption_key` / `set_encryption_key(key)`：可选应用密钥，混入密钥派生
- `save_session(session: Dictionary) -> LpResult`：加密写入；目录创建/写入失败返回 `FILE_IO_ERROR`
- `load_session() -> LpResult`：不存在返回 `success({})`；旧明文自动迁移；不可解密返回 `failure(DECRYPTION_ERROR)`
- `clear_session()`：删除会话文件
- 常量：`DEFAULT_PATH`、`FILE_MAGIC`、`FORMAT_MAGIC`、`FORMAT_VERSION`、`KEY_SALT`

### LpAsset（`client.asset`）

- `fetch_manifest(module, cancel_token := null)`：合并 `/api/sha256` 与 `/api/download`，返回每个文件的 `sha256` 与 `url`
- `sync(module, install_dir, verify_local := false)`：增量下载变化文件，先写入 `.part`，SHA256 校验通过后原子替换；返回 `{ module, installDir, updated, unchanged, total, obsolete }`（`updated`/`obsolete` 已排序保证确定性）
  - `max_concurrent_downloads`（默认 `3`）：并发下载上限，多文件使用 worker 池并行下载；每文件成功即持久化本地清单，失败重试会跳过已完成文件
  - `verify_local = true`：不信任本地清单哈希/大小，对本地文件重算 SHA256，可检测同大小篡改并重新下载
- `cancel_sync()` / `is_syncing()`：取消进行中的 `sync()`，返回 `LpError.CANCELLED` 并清理 `.part` 文件
- `sha256_file(path)`：分块计算文件 SHA256（场景树内使用工作线程）
- 信号：`sync_progress(module, completed, total, file_name)`、`file_updated(module, file_name, path)`、`file_download_progress(module, file_name, downloaded, total)`（单文件字节进度）

### LpAccount（`client.account`）

- `request_email_change_code(new_email)`：`POST /api/account/email-change/code`，向新邮箱发送验证码（`AuthMode.TOKEN`）
- `update_profile(username := "", email := "", code := "")`：`PATCH /api/account/me`，仅提交非空字段；修改邮箱时必须同时提供 `code`；成功返回 `{ user }`，发出 `profile_updated(user)`，保留当前 token
- `change_password(current_password, new_password)`：`PUT /api/account/password`，保留当前 token；当前密码错误返回 `400 invalid_current_password`
- `get_config()`：`GET /api/account/config`，返回 `{ version, config, updatedAt }`；未保存过时 `version = 0`、`config = null`
- `save_config(config, version)`：`PUT /api/account/config`；`config` 可为任意 JSON 值（对象、数组、`null` 等），序列化后受服务端 1 MiB 限制；`version` 必须等于服务端当前版本。版本不匹配返回 `409 version_conflict`，`error.details["version"]` 为服务端当前版本；SDK 不会自动覆盖或重试，请合并修改后使用新版本再次调用
- 信号：`profile_updated(user)`

### LpMail（`client.mail`）

- `list()`：`GET /api/mails`，返回 `{ mails, ... }`（仅当前账户可见且未过期/未删除的邮件）
- `mark_read(id)`：`POST /api/mails/{id}/read`（id 会路径编码），返回 `{ ok, readAt }`；邮件不存在/已过期/不可见返回 `404 mail_not_found`
- `delete(id)`：`DELETE /api/mails/{id}`，仅对当前账户隐藏；邮件不存在/已过期/不可见返回 `404 mail_not_found`
- 鉴权：`AuthMode.BOTH`（普通 `user` 账户需同时携带 API Key 与账户 token；`reviewer` 及以上可免 API Key，SDK 统一发送两者）
- 管理员邮件发布/编辑/删除等管理端接口不在当前 SDK 范围内

### LpChart（`client.chart`）

- `list_mine()`：`GET /api/charts/mine`，返回 `{ charts, skipped }`
- `upload(file_path, file_name := "")`：读取本地 `.lpz` 文件并上传（`PUT /api/charts/upload?name=<编码后的文件名>`）；`file_name` 默认取 `file_path` 的文件名，同名时由服务端自动重命名为 `song (1).lpz`；返回 `{ ok, name, path, title, renamed }`。文件不存在/读取失败返回 `LpError.FILE_IO_ERROR`，扩展名不是 `.lpz` 或文件名非法返回 `LpError.INVALID_ARGUMENT`
- `upload_bytes(data, file_name)`：直接上传 `PackedByteArray` 原始字节，使用 `Content-Type: application/octet-stream` 与显式 `Content-Length`；`upload()` 内部委托此方法
- `remove(path)`：`POST /api/charts/remove`，请求体 `{ "path": path }`
- 鉴权：仅账户 token（`AuthMode.TOKEN`，无需 API Key）
- 说明：上传会一次性把整个 `.lpz` 读入内存再发送（不做分片/流式）；大小上限由服务端 `CLOUD_UPLOAD_MAX_BYTES` 控制，超限返回 `413 upload_too_large`；`upload` / `upload_bytes` 暂不支持取消令牌

### 错误处理

所有异步接口返回 `LpResult`：

- 成功：`result.ok == true`，`result.data` 为解析后的响应 JSON（字段名与服务端一致）
- 失败：`result.ok == false`，`result.error` 为 `LpError`：`code`、`message`、`status`（HTTP 状态码，传输/本地错误为 0）、`details`（服务端附加字段，如 `bannedUntil`、`remainingAttempts`、`retryAfterSeconds`、`version` 以及校验失败的 `expected`/`actual`）

客户端错误常量（`LpError`）：

| 常量 | 值 | 场景 |
| --- | --- | --- |
| `UNAUTHORIZED` | `unauthorized` | 缺少 API Key/token（本地前置校验）或服务端 401 |
| `FORBIDDEN` | `forbidden` | 403 等权限不足（服务端错误码同名常量） |
| `SERVICE_MAINTENANCE` | `service_maintenance` | 服务维护中（不重试） |
| `INVALID_RESPONSE` | `invalid_response` | 响应/清单格式不符合预期 |
| `NETWORK_ERROR` | `network_error` | 连接失败、连接中断、TLS 握手失败等传输错误 |
| `TIMEOUT` | `timeout` | 请求超时 |
| `FILE_IO_ERROR` | `file_io_error` | 本地文件/目录读写失败 |
| `CHECKSUM_MISMATCH` | `checksum_mismatch` | 下载文件 SHA256 校验失败（`details` 含 `file`/`expected`/`actual`） |
| `NOT_CONFIGURED` | `not_configured` | `LpClient` 未加入场景树或未配置 `base_url` 等 |
| `INVALID_ARGUMENT` | `invalid_argument` | 本地参数/文件名非法（如谱面扩展名） |
| `CANCELLED` | `cancelled` | 请求/下载/同步被取消 |
| `DECRYPTION_ERROR` | `decryption_error` | 会话文件损坏、篡改、格式版本不支持或密钥不匹配 |
| `UNKNOWN` | `unknown` | 默认错误码 |

服务端业务错误码（如 `invalid_credentials`、`account_banned`、`invalid_code`、`version_conflict`、`mail_not_found`、`upload_too_large`、`invalid_current_password` 等）按响应 `error` 字段原样映射到 `error.code`，附加字段保留在 `error.details`。

常用辅助：`error.is_unauthorized()`、`error.is_maintenance()`、`error.is_cancelled()`、`error.is_decryption_error()`。配置版本冲突可通过 `error.code == "version_conflict"` 与 `error.details["version"]` 处理。

> 实现说明：`LpClient` 的 `HTTPRequest` 节点使用 `use_threads = false` 主循环轮询驱动，确保 Godot 4.8 下 `cancel_request()` 能立即返回；文件哈希仍在工作线程计算。`download_progress` 在并发下载时各下载事件交错，需要单文件归属请使用 `LpAsset.file_download_progress` 或 `download_file` 的 `progress_callback`。

## 测试

```bash
cd sdk
godot --headless --import
godot --headless --path . --script res://tests/smoke.gd        # -> SMOKE PASS
godot --headless --path . --script res://tests/integration.gd  # -> INTEGRATION PASS
godot --headless --path . --check-only --script res://examples/quickstart.gd
```

- `smoke.gd`：错误解析/辅助方法、版本号与 `USER_AGENT`、`LpCancelToken`、重试判定与退避/`Retry-After` 计算、SHA256、URL/请求头（含 `build_raw_headers`）构造、模块初始化与 `LpChart` 本地文件校验、未入树调用（JSON 与原始二进制）；**会话存储**：加密往返、新实例读取、原始字节不含 token/用户数据、旧明文迁移并加密写回、`restore_session()` 恢复迁移会话、损坏/篡改/非 JSON 文件返回 `DECRYPTION_ERROR` 且不崩溃、自定义密钥正确/错误/缺失；**登录对话框**：错误文案映射（`invalid_credentials`/`account_banned`/维护/超时/网络/兜底）、邮箱校验、M3 主题与样式应用、空值/非法邮箱前端校验与清错、默认/自定义浏览器跳转地址、按钮触发、打开失败与缺失地址提示、`closed` 信号
- `integration.gd`：启动进程内 mock 服务（`tests/mock_server.gd`，基于 `TCPServer`），覆盖登录/注册/登出/会话恢复、会话文件密文不含明文 token、旧明文会话迁移恢复、损坏会话恢复失败、清单获取、首次同步、二次同步跳过、本地文件损坏重下、校验失败清理、缺少/错误 API Key；**登录对话框**：按钮打开浏览器 `/dashboard`、错误密码时 busy 状态/错误提示/信号且保持打开、正确密码登录成功关闭浮层并认证客户端；M3 覆盖：5xx 重试恢复、`service_maintenance` 不重试、传输断连重试、429 `Retry-After` 延迟、非幂等 POST 默认不重试/启用后重试、`cancel_all_requests` / 取消令牌 / 退避等待取消 / 下载取消返回 `CANCELLED`、下载字节进度与 `get_downloaded_bytes()`、`file_download_progress`、`verify_local` 检测同大小篡改、并发下载峰值限制与并行、同步取消清理 `.part`；M4 覆盖：用户名更新与 `profile_updated`、邮箱验证码/错误验证码/邮箱更新、密码修改（当前密码错误与成功、旧密码失效）、配置默认读取/版本递增/409 `version_conflict` 携带 `details.version`/任意 JSON（对象、数组、`null`）、邮件列表/标记已读/删除/404/缺少 API Key 的客户端与服务端校验、谱面列表/含 NUL 与非 UTF-8 字节的原始上传保真/`Content-Length` 精确且不重复/同名自动重命名/删除/仅 token 鉴权/本地校验错误
- mock 服务支持 `?delay_ms=`、`?chunk_size=`、`?chunk_delay_ms=` 控制延迟与分块流式响应，二进制安全的请求解析（按 `Content-Length` 截取原始字节，记录重复请求头），并提供 flaky / 429 / 503 / drop_once / parallel / slow / large 测试模块与端点；测试中通过较小的 `retry_base_delay_sec`（如 `0.001`~`0.12` 秒）避免长时间等待
- 测试仅写入独立临时目录（`user://lpservice_test_smoke`、`user://lpservice_test_integration`），结束时自动清理；无网络/无第三方依赖，适合 CI 无头运行

## 常见问题与限制

- **会话无法恢复 / `DECRYPTION_ERROR`**：设备 ID 变化（重装/升级系统、换硬件）、更改 `encryption_key`、或文件被截断/篡改都会导致解密失败；`restore_session()` 返回 `false`，请引导用户重新登录（旧文件会被覆盖）。如需更稳定的会话迁移，可设置固定的应用 `encryption_key` 并配合重登流程。
- **取消请求不立即返回？** SDK 使用 `use_threads = false` 轮询；若在非场景树/自定义循环中调用需保证主循环运行。`cancel_all_requests()` 只影响通过该 `LpClient` 发起的请求/下载。
- **POST 不重试**：默认仅幂等方法重试；登录/注册/登出等非幂等接口重试可能重复提交，确需重试可设 `retry_non_idempotent = true` 并自行保证幂等。
- **`Retry-After`**：仅解析秒数（含小数），不解析 HTTP-date；延迟受 `retry_max_delay_sec` 上限约束。
- **下载/同步**：不做 Range 断点续传或差分更新；同一 `LpAsset` 不支持同时运行多个 `sync()`；远端删除文件不会自动清理。下载直链不附带凭据，由服务端/存储侧负责签名或访问控制。
- **下载进度**：并发下载时 `download_progress` 事件交错，服务器未返回 `Content-Length` 时 `total = -1`；单文件请用 `file_download_progress` 或 `progress_callback`。
- **谱面上传**：一次性读入内存，上传大小受服务端 `CLOUD_UPLOAD_MAX_BYTES` 限制；暂不支持取消令牌与分片续传。
- **配置同步**：`save_config` 不做自动合并/重试，业务需处理 `version_conflict` 后合并重试。
- **管理端接口**：管理员邮件、云资源管理、超级管理员接口不在 SDK 范围内；启动器式完整更新器（Range/差分）不在范围内。
- **网络/TLS**：HTTPRequest 默认使用系统证书与 TLS 校验；如需自签证书请通过引擎项目设置/自定义 TLSOptions 处理（SDK 未暴露自定义 TLS 选项参数）。
- **Web 平台**：`OS.get_unique_id()` 不可用（返回空字符串）；会话加密基于空设备 ID + 可选应用密钥，注意浏览器存储与多标签页并发读写（无跨标签页锁）。

## 安全提醒

- **API Key 打包在客户端中必然可被提取**，请把它当作可轮换的公共密钥，配合服务端限流与定期轮换；不要写入日志或提交到仓库。
- **账户 token 已加密落盘**（AES-256-CBC + SHA-256 MAC，设备绑定密钥），但这是防窥探/防明文拷贝的静态混淆，不是对本地攻击者的强保密；token 运行时仍在内存中。登出会删除会话文件；请避免在日志中打印 token、API Key 或完整请求头。
- 下载直链不经过 lpservice 鉴权（可被转发），敏感资源需在 Nginx 侧增加鉴权或访问控制；bucket 保持私有，存储凭证只在服务端使用。
- 会话文件默认位于 `user://lpservice/session.json`，请勿在应用间共享 `user://` 目录或依赖单个设备 ID 做多设备迁移。

## 许可证

本项目遵循 **GNU General Public License v3.0**，见仓库根目录 `LICENSE`。

## 后续计划

见 [DEVELOPMENT.md](DEVELOPMENT.md)；版本变更见 [CHANGELOG.md](CHANGELOG.md)。
