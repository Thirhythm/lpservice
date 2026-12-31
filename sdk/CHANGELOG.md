# 变更记录（Changelog）

本文件记录 lpservice Godot SDK 的重要变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本思路。

## [1.0.0] - 2026-12-28

首个正式发布版本，完成 M0–M5 里程碑（骨架、登录与资源更新、本地验证、稳健性、账号与业务模块、发布准备）。

### 新增

- **登录与会话（`LpAuth`，`client.auth`）**
  - 邮箱密码登录、邮箱验证码注册、找回密码验证码/重置、`me`、登出
  - 登录态持久化与 `restore_session()` 自动恢复；过期以服务端 401 为准
  - 服务端错误映射（`invalid_credentials`、`account_banned` 含 `bannedUntil`、`invalid_code` 含 `remainingAttempts`、`service_maintenance` 等）
- **登录对话框组件（`LpLoginDialog`）**
  - Material Design 3 风格全屏模态浮层（纯 GDScript 自绘 `StyleBoxFlat` / `SystemFont`，无外部场景、图片或字体依赖）
  - 邮箱 + 密码登录（复用 `client.auth.login()`）、前端校验、加载态、错误横幅与字段错误高亮；常见错误映射为中文提示
  - “忘记密码”“注册账号”按钮通过 `OS.shell_open` 在系统浏览器打开 `<client.base_url>/dashboard`，支持 `forgot_password_url` / `register_url` 覆盖与 `open_url_handler` 自定义
  - 信号 `login_succeeded(session)`、`login_failed(error)`、`closed`；`open(client)`、`close()`、`submit_login()`、`open_forgot_password()`、`open_register()` 等方法；Enter 提交与 Esc 关闭
- **账号与业务模块**
  - `LpAccount`（`client.account`）：修改用户名/邮箱（需验证码）、修改密码（保留 token）、配置版本同步（`409 version_conflict` 时暴露 `error.details["version"]`，不静默覆盖）
  - `LpMail`（`client.mail`）：邮件列表、标记已读、删除（`AuthMode.BOTH`）
  - `LpChart`（`client.chart`）：我的谱面列表、`.lpz` 读取上传、原始字节上传（`PUT` + 显式 `Content-Length`）、删除（`AuthMode.TOKEN`）
- **资源更新（`LpAsset`，`client.asset`）**
  - 合并 `/api/sha256` 与 `/api/download` 得到远端清单
  - 增量同步、`.part` 临时文件下载、SHA256 校验通过后原子替换、逐文件持久化本地清单
  - 并发下载 worker 池（`max_concurrent_downloads`，默认 3，可调）
  - 可选 `verify_local = true` 强制重算本地 SHA256，检测同大小篡改
  - 信号：`sync_progress`、`file_updated`、`file_download_progress`
  - 远端已删除文件仅报告 `obsolete`，不自动删除
- **稳健性**
  - 指数退避重试（`max_retries`、`retry_base_delay_sec`、`retry_max_delay_sec`），支持 `Retry-After`（秒）与 `retryAfterSeconds`
  - 默认仅重试幂等方法（GET/HEAD/OPTIONS/PUT/DELETE），`retry_non_idempotent` 可选开启 POST/PATCH 重试
  - `LpCancelToken`、`cancel_all_requests()`、`asset.cancel_sync()`，取消返回 `LpError.CANCELLED` 且不重试
  - `download_progress` / `progress_callback` / `get_downloaded_bytes()` 字节级下载进度
  - 原始二进制请求 `request_raw` 与 `build_raw_headers`
- **会话安全存储（`LpSessionStore`）**
  - token 与会话改为加密落盘（`LPSESS` 魔数 + 版本 + 随机 IV + AES-256-CBC/PKCS7 + SHA-256 MAC），默认仍使用 `user://lpservice/session.json`
  - 密钥由 `OS.get_unique_id()` + 固定盐派生，可选 `encryption_key` / `set_encryption_key()` 混入应用密钥
  - 旧版明文 JSON 会话在 `load_session()` 时自动读取并重新加密保存（尽力而为）
  - 损坏/篡改/密钥不匹配返回 `LpError.DECRYPTION_ERROR`，`restore_session()` 返回 `false`，不崩溃
- **版本与文档**
  - `LpClient.VERSION = "1.0.0"`、`LpClient.SDK_VERSION`，`USER_AGENT = "lpservice-godot/" + VERSION`
  - `LpError.DECRYPTION_ERROR` 与 `is_decryption_error()`
  - README 完善：完整 API、鉴权模式表、错误码、会话加密与迁移、Godot 4.x 兼容性矩阵、测试说明、故障排查与限制
  - DEVELOPMENT.md 记录 M5 开发历程与决策；新增本 CHANGELOG
  - `examples/quickstart.gd` 更新：会话加密说明与可选应用密钥
- **测试**
  - `tests/smoke.gd` 新增：版本号/`USER_AGENT` 校验；会话加密落盘（原始字节不含 token/用户数据）、新实例读取、旧明文迁移、损坏/篡改/非 JSON 文件优雅失败、`restore_session()` 返回 `false`、自定义密钥正确/错误/缺失
  - `tests/integration.gd` 新增：会话文件原始字节不含明文 token、旧明文会话迁移恢复并可调用 `me`、损坏会话 `restore_session()` 返回 `false`
  - `LpLoginDialog` 测试：smoke 覆盖错误文案映射、邮箱校验、M3 样式、前端校验、默认/自定义浏览器链接、打开失败与关闭信号；integration 覆盖错误密码保留浮层与错误映射、正确密码关闭浮层并认证客户端、忘记密码/注册按钮跳转 `/dashboard`
  - 测试全部无头、零外部依赖，使用独立临时 `user://` 目录并在结束时清理

### 安全

- 会话 token 不再以明文写入磁盘；文件内容使用 AES-256-CBC + SHA-256 MAC 认证加密，随机 IV，每次保存密文不同。
- 说明：密钥材料来自设备 ID 与固定盐（可混入应用密钥），属于**设备绑定的静态混淆/防窥探**，不能抵御能在设备上执行代码的本地攻击者；token 仍会出现在进程内存中。详见 README「会话存储与加密」。

### 兼容性

- 已验证：Godot `4.8.stable.official.6b1d9928d`（Windows 无头测试）。
- 理论最低版本：Godot 4.0（SDK 使用的 `HTTPRequest.request_raw`、`get_downloaded_bytes`、`get_body_size`、`cancel_request`、`AESContext`、`Crypto.generate_random_bytes`、`HashingContext`、`OS.get_unique_id`、`String.sha256_text` 等 API 在 4.0 文档中均已存在）；4.0–4.7 未实测，标记为预期可用。
- 已知兼容注意点：`HTTPRequest` 使用 `use_threads = false` 主循环轮询，以避免 Godot 4.8 无头环境下 `cancel_request()` 阻塞；Web 平台 `OS.get_unique_id()` 返回空字符串并可能产生引擎日志，SDK 在 Web 上固定按空设备 ID 处理（仍可确定性加解密）。

### 许可证

- SDK 与仓库遵循 GNU General Public License v3.0（见仓库根目录 `LICENSE`）。
