# lpservice 重构规划

- 规划日期：2026-12-16
- 状态：待实施
- 项目名称：`lpservice`（由 `lpserver` 迁移改名）

## 1. 背景与目标

现有服务基于 Node.js 24 + Fastify 5 + `node:sqlite`，服务端约 4,700 行 TypeScript，前端为纯静态资源。外部依赖只有 OpenList HTTP API、SQLite 和 SMTP，Fastify 仅承担路由、鉴权与 JSON 解析，适合整体迁移到 Rust。

### 目标

1. 降低常驻内存：空闲 RSS 从 Node 版的数十 MB 降到 25 MB 以内。
2. 降低 CPU 开销，提升高并发与大文件流式上传场景下的稳定性。
3. 功能与外部契约完全等价：API 路径、请求/响应结构、错误码与文案、响应头、环境变量、数据库 schema 均不改变。
4. 部署形态精简为单个静态二进制（Dashboard 静态资源编入二进制），服务器不再需要 Node.js 运行时。
5. 项目统一更名为 `lpservice`：Cargo 包名、二进制名、systemd 服务名、README 与部署文档。

### 非目标

- 不新增功能，不调整前端交互。
- 不修改数据库表结构与 schema 版本（保持 version 6）。
- 不替换 OpenList、SQLite、SMTP 等外部组件。
- 不重构导出格式、哈希算法或密码哈希格式。

## 2. 已确定决策

| 决策项 | 结论 |
| --- | --- |
| Web 框架 | `axum` 0.8 + `tokio` + `tower` / `tower-http` |
| 迁移方式 | 短停服一次性切换（Big Bang），旧 Node 服务保留为回滚手段 |
| Dashboard 静态资源 | 使用 `rust-embed` 编译期内嵌进二进制 |
| 项目命名 | `lpservice`（Cargo package / binary / systemd unit / 文档） |
| 数据库 | 沿用现有 SQLite 文件与 schema v6，`rusqlite`（bundled）+ 连接池 |
| 前端 | 保持现有 `public/dashboard` 资源不变 |

## 3. 目标结构

重构期间 TypeScript 代码保留用于对照与测试，Rust 工程放在 `rust/` 子目录；割接稳定后删除旧的 TS 实现与 `package.json`。

```text
rust/
  Cargo.toml            # package name = "lpservice", binary = "lpservice"
  src/
    main.rs             # 启动、信号处理、后台清理任务
    config.rs           # 环境变量加载与校验
    state.rs            # 应用状态与依赖装配
    error.rs            # 统一错误类型与 HTTP 响应映射
    http/               # 路由、鉴权守卫、请求解析工具
      mod.rs
      auth.rs
      account.rs
      mail.rs
      cloud.rs
      chart.rs
      admin_user.rs
      superadmin.rs
      dashboard.rs
      download.rs
    openlist.rs         # OpenList 客户端（token 登录、任务轮询、流式上传）
    paths.rs
    modules.rs
    hash_cache.rs       # SHA256 缓存（沿用 JSON v1 格式）
    sha256.rs
    chart_package.rs    # .lpz ZIP 解析与 chart.lp 元数据读取
    db/
      mod.rs            # 连接池、WAL / foreign_keys / busy_timeout
      schema.rs         # schema v6 与迁移检查
    accounts.rs
    mails.rs
    verification.rs
    email.rs            # lettre SMTP 发送
    service_state.rs
    system_metrics.rs
    charts.rs
    cloud.rs
    validation.rs
    roles.rs
  tests/                # 集成测试与契约测试
  assets/dashboard/     # 指向 ../../public/dashboard 或构建时复制用于内嵌
```

## 4. 技术选型

| 能力 | 现实现 | Rust 选型 |
| --- | --- | --- |
| HTTP / 路由 | Fastify 5 | `axum` 0.8 + `hyper` + `tokio` |
| 中间件 | 自定义 hook | `tower` / `tower-http` |
| 静态资源 | 读磁盘 | `rust-embed` 内嵌 `public/dashboard` |
| JSON | 原生 | `serde` / `serde_json` |
| SQLite | `node:sqlite` (WAL) | `rusqlite`（`bundled`）+ `r2d2` / `r2d2_sqlite` |
| OpenList HTTP | `fetch` + Web Stream | `reqwest`（`stream`、`json`、`rustls-tls`） |
| SHA256 | `node:crypto` | `sha2` + `hex` |
| 密码哈希 | OpenSSL scrypt | `scrypt` crate（保留格式；性能不达标时改用 `openssl` crate 的 scrypt） |
| ZIP 解析 | 手写 | `flate2`（raw deflate）+ 移植中央目录解析 |
| SMTP | nodemailer | `lettre`（tokio1 + rustls） |
| 时间 | `toISOString()` | `chrono`，统一输出 `YYYY-MM-DDTHH:mm:ss.sssZ` |
| UUID / 随机数 | `node:crypto` | `uuid`（v4）、`rand`（OsRng） |
| Unicode | `normalize("NFKC")` | `unicode-normalization` |
| 系统指标 | `os`、`statfs` | Linux 读 `/proc` + `libc::statvfs`（或 `sysinfo`，需核对字段） |
| 日志 | pino JSON + 脱敏 | `tracing` + `tracing-subscriber`（JSON、脱敏 `authorization` / `x-api-key`） |
| 编译产物 | Node + dist | `x86_64-unknown-linux-musl` 静态二进制 |

## 5. 模块映射

| TypeScript 现有模块 | Rust 模块 | 说明 |
| --- | --- | --- |
| `src/index.ts` | `main.rs` | 装配依赖、启动监听、SIGINT/SIGTERM 优雅退出、定时清理邮件 |
| `src/config.ts` | `config.rs` | 环境变量与校验规则逐条对齐 |
| `src/app.ts` | `http/mod.rs`、`error.rs` | 路由注册、全局守卫、错误映射、`/healthz`、`/api/download`、`/api/sha256` |
| `src/auth.ts` | `http/auth.rs` | 路径白名单、API Key 常量时间比较、角色校验、维护模式 |
| `src/database.ts` | `db/` | schema v6 建表与兼容迁移检查 |
| `src/accounts.ts` | `accounts.rs` | 注册/登录/会话/资料/配置同步/用户管理 |
| `src/password.ts` | `accounts.rs` / `password.rs` | `scrypt$N$r$p$salt$key` 格式完全兼容 |
| `src/account-routes.ts` | `http/account.rs` | 账户相关路由与守卫 |
| `src/mail-routes.ts` | `http/mail.rs` | 客户端与管理员邮件路由 |
| `src/mails.ts` | `mails.rs` | 邮件发布、已读、删除、过期清理 |
| `src/verification.ts` | `verification.rs` | 6 位验证码、节流、尝试次数、SMTP 发送 |
| `src/email.ts` | `email.rs` | lettre SMTP（465 隐式 TLS，其余端口机会性 STARTTLS） |
| `src/admin-user-routes.ts` | `http/admin_user.rs` | 用户列表、封禁/解封、资料修改、删除 |
| `src/superadmin-routes.ts` | `http/superadmin.rs` | 角色任免、服务维护模式 |
| `src/service-state.ts` | `service_state.rs` | `settings` 表中的运行/维护模式 |
| `src/dashboard-routes.ts` | `http/dashboard.rs` | 概览接口 + 内嵌 Dashboard 静态资源 |
| `src/system-metrics.ts` | `system_metrics.rs` | CPU/内存/磁盘/负载/运行时间 |
| `src/openlist.ts` | `openlist.rs` | OpenList API 客户端 |
| `src/cloud.ts`、`src/cloud-routes.ts` | `cloud.rs`、`http/cloud.rs` | 云资源管理、流式上传、权限范围 |
| `src/charts.ts`、`src/chart-routes.ts` | `charts.rs`、`http/chart.rs` | 我的谱面列举/上传/删除 |
| `src/chart-package.ts` | `chart_package.rs` | `.lpz` 解析与 ZIP 安全限制 |
| `src/hash.ts`、`src/sha256.ts` | `hash_cache.rs`、`sha256.rs` | 缓存 JSON v1、并发限制、in-flight 去重 |
| `src/paths.ts`、`src/modules.ts`、`src/validation.ts`、`src/roles.ts`、`src/request-url.ts`、`src/user-query.ts` | 对应小模块 | 行为逐条移植 |

## 6. 兼容性契约（不可变更清单）

### 6.1 配置与环境变量

- 变量名、默认值、校验报错逻辑与 `src/config.ts` 一致：`PORT`、`HOST`、`API_KEY`（≥32 字符）、`OPENLIST_BASE_URL`、`OPENLIST_USERNAME`、`OPENLIST_PASSWORD`、`OPENLIST_TOKEN`、`OPENLIST_BASE_PATH`、`OPENLIST_LOCAL_ROOT`、`OPENLIST_TIMEOUT_MS`、`OPENLIST_PUBLIC_URL`、`CLOUD_UPLOAD_MAX_BYTES`、`CLOUD_TASK_TIMEOUT_MS`、`HASH_CACHE_PATH`、`SHA256_CONCURRENCY`、`ACCOUNT_DB_PATH`、`ADMIN_EMAILS`、`SUPER_ADMIN_EMAILS`、`ACCOUNT_TOKEN_TTL_DAYS`、`SMTP_HOST`、`SMTP_PORT`、`SMTP_SECURE`、`SMTP_USER`、`SMTP_PASSWORD`、`SMTP_FROM`、`LOG_LEVEL`。
- 开发环境通过 `dotenvy` 加载 `.env`（不覆盖已有环境变量）；生产由 systemd `EnvironmentFile` 提供。
- `OPENLIST_TOKEN` 存在时跳过用户名密码登录；`SMTP_SECURE` 未显式设置时按端口 465 推导。

### 6.2 数据库

- 使用同一 SQLite 文件，schema version 保持 6。
- 首次启动新建库的建表语句、索引、迁移函数（`rebuildUsersForSuperAdmin`、`addMailCreatorColumn`、`addUserBannedUntilColumn`、`addEmailChangeVerificationPurpose`）与现有逻辑等价。
- 启动参数：`journal_mode = WAL`、`foreign_keys = ON`、`busy_timeout = 5000`。
- 所有时间字段使用 UTC ISO 8601 毫秒格式 `YYYY-MM-DDTHH:mm:ss.sssZ`，保证字符串比较与 Node 版一致。
- 唯一约束冲突映射为 409 `account_exists`。

### 6.3 鉴权矩阵

- 所有 `/api/*` 默认需要 API Key（`x-api-key` 或 `Authorization: Bearer <key>`，常量时间比较）。
- 免 Key 的公开路径：`POST /api/account/login`、`/api/account/register`、`/api/account/register/code`、`/api/account/password-reset`、`/api/account/password-reset/code`。
- `/api/download`、`/api/sha256` 走严格 API Key 守卫（不接受会话代替）；维护模式下直接 503。
- `reviewer` 及以上角色会话可免 Key 访问所有 `/api/*`。
- 普通用户会话仅允许访问：`/api/account/me`、`/api/account/password`、`/api/account/logout`、`/api/account/config`、`/api/account/email-change/code`、`/api/charts/mine`、`/api/charts/upload`、`/api/charts/remove`。
- 账户守卫在维护模式下对 `role = user` 返回 503 `service_maintenance`；`reviewer+` 不受影响。
- 路由级角色守卫失败返回 403 `{"error":"forbidden","message":"<role> role or higher required"}`。
- 401 响应带 `WWW-Authenticate: Bearer realm="lpserver"`。

### 6.4 响应与错误

- 错误体统一为 `{ "error": code, "message": message, ...details }`。
- 业务错误映射：`ModuleError` 400 `invalid_module`；`OpenListError` 透传 404/504 与其他 4xx，其余 502 `openlist_error`（404 为 `not_found`）；`HashComputationError` 502 `hash_failed`；`AccountError` / `VerificationError` / `MailError` / `CloudError` / `ChartError` 按各自状态码与 details。
- 请求体超限 413 `body_too_large`；非法 JSON 400 `invalid_json`；未处理异常 500 `internal_error`（日志记录错误，响应不泄露细节）。
- 保持各路由的 `Cache-Control: no-store`、201 状态码（注册、创建邮件）与返回结构（`{ ok: true }`、`{ user }`、`{ mails }` 等）。
- 错误文案（含中文文案）与错误码保持逐字一致，前端依赖这些 code。

### 6.5 请求体与流式传输

- JSON 体积上限：默认 1 MiB；`PUT /api/account/config` 2 MiB；`POST/PATCH /api/admin/mails` 256 KiB。
- `PUT /api/admin/cloud/upload`、`PUT /api/charts/upload` 必须流式处理，不得整包读入内存：
  - 必须提供合法 `Content-Length`，缺失返回 411 `length_required`，非法返回 400。
  - 超过 `CLOUD_UPLOAD_MAX_BYTES` 返回 413（`upload_too_large`）。
  - 客户端中途断开时中止发往 OpenList 的上传（取消传播）。
  - 云上传响应错误体必须是原始二进制流（非 JSON 时返回 415 `unsupported_media_type`）。
- 谱面上传先写入临时目录，解析 `.lpz` 校验 Creator 后再上传 OpenList，结束后清理临时文件。

### 6.6 文件名、路径与 URL

- 路径规范化、拼接、本地路径边界校验与 `src/paths.ts` 一致。
- 下载地址基址：`OPENLIST_PUBLIC_URL` 优先，否则取请求协议与 Host；需正确处理反向代理头（`X-Forwarded-Proto`、`Host`，对应 Fastify `trustProxy: true`）。
- OpenList 上传头：`File-Path` 按段 URL 编码、`Overwrite`、`Content-Length`、可选 `X-File-Sha256`。
- 文件名规则：禁止 `/`、`\`、控制字符，UTF-8 字节数 ≤255；重名后缀 ` (n)` 规则与 UTF-8 截断逻辑一致。

### 6.7 密码、会话与验证码

- 密码哈希格式：`scrypt$16384$8$1$<salt base64>$<key base64>`，salt 16 字节，key 64 字节；校验时解析参数并限制 `maxmem = 64 MiB`。
- 登录查无用户时仍执行一次哈希，保持响应时长接近。
- 会话 token：32 字节随机数的无 padding base64url，库中保存 SHA-256 hex；每次认证滑动延长有效期；禁止/过期会话自动清理。
- 验证码：6 位 ASCII 数字（`[0-9]`，不能用 `\d`）；有效期 10 分钟；发送间隔 60 秒；错误 5 次作废；哈希输入为 `${emailLower}:${purpose}:${code}`。
- 邮箱域名白名单、用户名 NFKC 规范化与小写规则与 `src/validation.ts` 一致。

### 6.8 Dashboard 静态资源

- 编译期内嵌 `public/dashboard` 全部文件；`/dashboard` 与 `/dashboard/*` 行为一致（空路径返回 `index.html`，不存在返回 404 纯文本 `not found`）。
- 保留路径穿越防护、MIME 映射、全部安全响应头（CSP、`X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`、`Cache-Control: no-cache`）。
- 前端修改需重新编译二进制（已确认接受）。

### 6.9 日志与生命周期

- JSON 日志输出到 stdout，级别由 `LOG_LEVEL` 控制，默认 `info`；脱敏 `authorization` 与 `x-api-key`。
- 请求超时不设全局上限（与 `requestTimeout: 0` 一致），OpenList 请求单独使用 `OPENLIST_TIMEOUT_MS`。
- 收到 SIGINT/SIGTERM 时：停止接收连接 → 等待在途请求结束 → 保存 HashCache → 关闭数据库 → 退出码 0。
- 每小时清理过期邮件任务在后台运行。
- 后台任务（SQLite、文件哈希、scrypt、ZIP 解析、文件 IO）必须放到 `spawn_blocking` 或专用线程池，不得阻塞 Tokio 工作线程；不得跨 `await` 持有数据库锁。

## 7. 实施阶段

### 阶段 0：基线与准备（1–2 天）

- 在目标服务器记录 Node 版基线：空闲 RSS/CPU；`/healthz`、登录、`/api/download`、`/api/sha256`（冷/热）、云列表、我的谱面的延迟与吞吐；大文件上传内存峰值。
- 备份一份生产 `accounts.db` 作为兼容测试样本。
- 冻结功能改动，记录当前 commit 作为回滚版本。

### 阶段 1：Rust 工程骨架（2–3 天）

- 创建 `rust/` Cargo 工程（package `lpservice`，bin `lpservice`）。
- 实现配置加载、日志、错误模型、SQLite 连接池与 schema 初始化。
- 实现鉴权守卫、`/healthz`、内嵌 Dashboard 静态路由。
- 单元测试：config、paths、roles、validation、hash 缓存格式。

验收：`cargo test` 通过；能启动并服务 `/healthz`、`/dashboard`；使用现有数据库文件能正常打开而不改 schema。

### 阶段 2：核心只读与账户能力（3–4 天）

- OpenList 客户端（登录、401 重放、任务轮询、错误映射、site_url 缓存）。
- `/api/download`、`/api/sha256`、HashCache（兼容 JSON v1）、并发限制、去重。
- 账户全部接口、会话认证、配置读写。
- 验证码、SMTP 发送、邮件客户端接口。
- 仪表板概览、系统指标。

验收：对应 TS 测试用例移植为 Rust 测试并通过；旧数据库样本中账号可登录、旧 token 有效。

### 阶段 3：写操作、流式上传与管理接口（3–5 天）

- 云资源全部接口，含流式上传、超限与断开取消。
- 谱面列表、上传、删除，含 `.lpz` 解析与临时文件流程。
- 管理端用户管理、超级管理员接口、维护模式、管理员邮件接口。

验收：上传/下载/取消场景测试通过；2 GiB 级上传测试内存保持平稳。

### 阶段 4：全量测试与性能验证（3–5 天）

- 将现有 `test/*.test.ts` 的场景全部移植为 Rust 测试（临时 SQLite + 假 OpenList HTTP 服务 + 假邮件发送实现）。
- 增加 Node/Rust 响应差分测试（可选但推荐）：同一请求集对比状态码、关键响应头、JSON 结构与错误码。
- 性能验收：
  - 空闲 RSS ≤ 25 MB（对比 Node 基线明显下降）。
  - 关键接口吞吐/延迟不低于 Node 版。
  - 大文件上传期间内存无随文件大小线性增长。
  - SHA256 冷计算/热缓存行为与并发限流符合预期。

### 阶段 5：短停服割接（1 天窗口）

割接前准备：

1. 在服务器同规格环境完成构建与冒烟：`cargo build --release --target x86_64-unknown-linux-musl`。
2. 准备 `deploy/lpservice.service`（`ExecStart=/opt/lpservice/lpservice`，保留原有 `User/Group/WorkingDirectory/EnvironmentFile` 与沙箱选项，`ReadWritePaths=/opt/lpservice/data`）。
3. 准备回滚包：保留旧 Node 版 `dist/`、systemd 旧 unit 与 Nginx 配置，确认回滚命令已演练。
4. 备份数据库 `accounts.db` 与 `hash-cache.json`。

割接步骤（预计停服数分钟）：

1. 公告维护窗口，停止旧服务：`systemctl stop lpserver`。
2. 备份 `/opt/lpserver/data/accounts.db`、`hash-cache.json`。
3. 拷贝 `lpservice` 二进制与新版 `.env` 到 `/opt/lpservice`，确保 `data/` 可写。
4. 安装并启动 `lpservice.service`（仍监听 `127.0.0.1:3000`，Nginx 配置无需改动）。
5. 冒烟检查：`/healthz`、登录、读取账户配置、列表下载、云列表、我的谱面、管理后台页面。
6. 观察日志与错误率，确认无 5xx 异常后结束维护窗口。

回滚步骤：

1. `systemctl stop lpservice`。
2. 若数据库曾被写入且需完全回退，恢复备份的 `accounts.db`（schema 未变，通常无需恢复）。
3. `systemctl start lpserver`，确认 `/healthz` 与登录正常。

### 阶段 6：观察期与清理（1–2 周）

- 持续观察内存、CPU、慢请求、OpenList 报错与 SMTP 失败日志。
- 稳定后将仓库内旧 TypeScript 实现、`package.json`、`dist/` 构建脚本移除或归档到独立分支。
- 更新 README、部署文档、Nginx/ systemd 示例中的项目名与安装步骤为 `lpservice`；将 `deploy/lpserver.service` 替换为 `deploy/lpservice.service`。

**总工期估计**：单人约 2–3 周（10–17 个工作日）。

## 8. 重点风险与应对

| 风险 | 应对 |
| --- | --- |
| 错误码、文案、状态码细节不一致 | 契约清单 + 全量测试移植 + 差分测试 |
| 流式上传/断开取消处理不当导致内存增长或上游悬挂 | 专门的上传、超限、断连测试；确认 `Content-Length` 原样传递、不降级为 chunked |
| SQLite 阻塞调用卡住异步运行时或锁冲突 | DB/哈希/scrypt/ZIP/文件 IO 全部 `spawn_blocking`；短事务；不跨 `await` 持锁 |
| 时间格式差异破坏 SQLite 字符串比较 | 统一时间格式化工具并单测 |
| RustCrypto scrypt 性能低于 OpenSSL | 登录压测；不达标时改用 `openssl` crate 的 scrypt，保持哈希格式 |
| SMTP STARTTLS 行为与 nodemailer 差异 | 465 隐式 TLS；其他端口机会性 STARTTLS；上线前用真实邮箱联调 |
| JS 字符串长度/Unicode 语义差异 | 按 UTF-16 计数规则与 NFKC 规范化逐条移植并测试中文/特殊字符 |
| 内嵌前端更新需重新构建 | 部署文档说明构建流程；保留资源版本号便于确认 |

## 9. 验收标准（Definition of Done）

- [ ] `lpservice` 单二进制可在 Linux 上独立运行，无需 Node.js。
- [ ] 全部现有环境变量与数据库文件可直接沿用，旧账号、旧会话正常工作。
- [ ] 所有 API 路径、请求/响应格式、错误码与文案、响应头与现版一致。
- [ ] 现有测试场景在 Rust 侧全部覆盖并通过；割接冒烟清单全部通过。
- [ ] 空闲 RSS ≤ 25 MB；关键接口性能不低于 Node 基线；大文件上传内存平稳。
- [ ] 维护模式、封禁/解封、角色权限、验证码与邮件流程验证通过。
- [ ] 仓库文档、部署文件、服务名统一为 `lpservice`。
