# lpservice

基于 HuggingFace Storage Buckets 的文件下载直链与 SHA256 校验 API。

- 文件管理与传输全部经由 HuggingFace Storage Buckets 的 S3 兼容 API 完成（手写 SigV4 客户端，无额外 S3 SDK 依赖）。
- 当前仅开放模块 `sympathy`，对应存储路径 `/SongPackages/Sympathy`。
- 只扫描模块目录下的顶层文件，不递归子目录。
- 所有 API 接口使用单个 API Key（登录接口除外），支持 `X-API-Key` 和 `Authorization: Bearer`；管理后台的 `reviewer` 及以上账户会话可免 Key。
- 账户接口支持邮箱注册、邮箱 + 密码登录、修改账户信息、JSON 配置同步和权限组。
- 管理后台登录页提供“注册”和“忘记密码”，两者都需要邮箱验证码；验证码通过 `.env` 中配置的 SMTP 服务发送，注册仅允许主流邮箱提供商。
- 权限组为 `superadmin`（超级管理员）、`admin`（管理员）、`reviewer`（审核员）、`user`（普通用户）；`ADMIN_EMAILS` 和 `SUPER_ADMIN_EMAILS` 指定注册时自动获得的角色。
- 邮件接口：管理员只能发布、修改、删除自己发布的邮件；超级管理员可管理全部邮件；普通账户只能获取自己的邮件列表、标记已读和删除自己的副本。
- 云资源管理接口：管理员可浏览、搜索、新建、重命名、移动、复制、删除和上传 bucket 中的文件，操作范围限制在 `HF_BUCKET_PREFIX` 内；审核员只能浏览和操作 `/SongPackages` 下的文件。
- 普通用户可在后台“投递谱面”上传 `.lpz` 到 `/SongPackages/Pending`；上传成功后谱面的名称、标题、作者、大小、修改时间和审核状态会写入 SQLite 的 `charts` 表，“我的谱面”直接读取该表，不再遍历 bucket。管理员在云资源中移动、复制、重命名或删除谱面时，记录会同步更新。
- 超级管理员可通过 `/api/superadmin/*` 任免任意账户（包括授予或撤销超级管理员角色），并切换服务“正常运行 / 停服维护”状态。
- 内置 `/dashboard` 管理后台（LuoPulse Adornment Console），使用自包含的 Material Design 3 风格前端，按角色提供仪表板、用户管理、云资源、邮件和维护模式。
- 每封邮件最多在云端保留 30 天，过期后自动从数据库彻底删除。
- 账户与邮件数据使用 Node.js 内置 SQLite 持久化，要求 Node.js >= 22.13。

## 目录

- [快速开始](#快速开始)
- [配置说明](#配置说明)
- [鉴权](#鉴权)
- [管理后台](#管理后台)
- [API 说明](#api-说明)
- [SHA256 计算与缓存](#sha256-计算与缓存)
- [下载链接说明](#下载链接说明)
- [部署](#部署)
- [运维](#运维)
- [新增模块](#新增模块)
- [开发与测试](#开发与测试)
- [常见问题](#常见问题)
- [安全建议](#安全建议)

## 快速开始

要求 Node.js >= 22.13。

```bash
npm ci

# 创建配置文件
cp .env.example .env
# Windows cmd 使用：copy .env.example .env

# 生成 API Key，并写入 .env 的 API_KEY
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

编辑 `.env`，至少填写：

```dotenv
API_KEY=<上面生成的key>
HF_BUCKET_NAMESPACE=<你的 HuggingFace 用户名或组织名>
HF_BUCKET_NAME=<bucket 名称>
HF_S3_ACCESS_KEY_ID=HFAK...
HF_S3_SECRET_ACCESS_KEY=<S3 凭证密钥>
HF_BUCKET_PREFIX=/
```

S3 凭证在 HuggingFace 的 Access Tokens 设置页中，对具备读/写权限的 token 选择 **Generate S3 credentials** 生成；access key ID 以 `HFAK` 开头，secret 只显示一次。

启动开发服务：

```bash
npm run dev
```

服务默认监听 `127.0.0.1:3000`。生产环境使用：

```bash
npm run build
npm start
```

检查是否启动成功：

```bash
curl http://127.0.0.1:3000/healthz
# {"status":"ok"}
```

## 配置说明

配置文件为项目根目录的 `.env`，所有变量如下。

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `PORT` | 否 | `3000` | HTTP 监听端口 |
| `HOST` | 否 | `127.0.0.1` | 监听地址；使用 Nginx 反代时保持默认 |
| `API_KEY` | 是 | 无 | 所有 API 请求的鉴权 Key（登录接口除外），长度至少 32 字符 |
| `HF_BUCKET_NAMESPACE` | 是 | 无 | HuggingFace 用户名或组织名，用于构造 endpoint `https://<namespace>.s3.hf.co` |
| `HF_BUCKET_NAME` | 是 | 无 | bucket 裸名称（不含 namespace 前缀） |
| `HF_S3_ACCESS_KEY_ID` | 是 | 无 | 由 HuggingFace token 生成的 S3 access key，以 `HFAK` 开头 |
| `HF_S3_SECRET_ACCESS_KEY` | 是 | 无 | 对应的 S3 secret access key |
| `HF_S3_ENDPOINT` | 否 | `https://<namespace>.s3.hf.co` | S3 兼容网关地址，一般无需修改 |
| `HF_S3_REGION` | 否 | `us-east-1` | S3 签名区域，网关目前固定单区域 |
| `HF_BUCKET_PREFIX` | 否 | `/` | bucket 内的 key 前缀；云资源路径均相对于该前缀 |
| `STORAGE_PUBLIC_URL` | 否 | 无 | 下载链接的基础地址；留空时使用访问请求的域名与协议（需把 `/d/` 反代到本服务） |
| `STORAGE_TIMEOUT_MS` | 否 | `15000` | 单次对象存储 API 调用的超时时间（上传与下载流不设超时） |
| `CLOUD_UPLOAD_MAX_BYTES` | 否 | `2147483648` | 云资源管理单文件上传上限（字节），默认 2 GiB |
| `HASH_CACHE_PATH` | 否 | `./data/hash-cache.json` | SHA256 缓存文件路径 |
| `SHA256_CONCURRENCY` | 否 | `2` | 从对象存储流式下载并计算 SHA256 的并发数 |
| `ACCOUNT_DB_PATH` | 否 | `./data/accounts.db` | 账户、邮件与谱面元数据的 SQLite 数据库路径 |
| `METRICS_DISK_ROOT` | 否 | `./data` | 超级管理员仪表板磁盘指标统计的本地路径 |
| `ADMIN_EMAILS` | 否 | 空 | 逗号分隔的邮箱列表；这些邮箱注册时自动成为 `admin` |
| `SUPER_ADMIN_EMAILS` | 否 | 空 | 逗号分隔的邮箱列表；这些邮箱注册时自动成为 `superadmin`，优先级高于 `ADMIN_EMAILS` |
| `ACCOUNT_TOKEN_TTL_DAYS` | 否 | `30` | 登录 token 有效期（天），每次使用自动顺延 |
| `SMTP_HOST` | 否 | 空 | 发送注册/找回密码验证码的 SMTP 服务器；留空则关闭邮件验证功能 |
| `SMTP_PORT` | 否 | `465` | SMTP 端口 |
| `SMTP_SECURE` | 否 | 端口为 465 时 `true` | 是否使用 TLS 直连；`false` 时由服务端 STARTTLS 升级 |
| `SMTP_USER` | 否 | 空 | SMTP 登录用户名；设置后必须同时提供密码 |
| `SMTP_PASSWORD` | 条件必填 | 空 | SMTP 密码或授权码；设置 `SMTP_USER` 时必填 |
| `SMTP_FROM` | 条件必填 | 空 | 发件人，例如 `LuoPulse <no-reply@example.com>`；设置 `SMTP_HOST` 时必填 |

### 获取 HuggingFace S3 凭证

1. 在 [huggingface.co/settings/tokens](https://huggingface.co/settings/tokens) 创建具有 **Read** 或 **Write** 权限的 access token（需要上传/删除时选择 Write）。
2. 打开该 token 的下拉菜单，选择 **Generate S3 credentials**。
3. 复制生成的 access key ID（`HFAK...`）和 secret access key（只显示一次），写入 `.env` 的 `HF_S3_ACCESS_KEY_ID` / `HF_S3_SECRET_ACCESS_KEY`。
4. 在 [huggingface.co/new-bucket](https://huggingface.co/new-bucket) 创建 bucket（或使用 `hf buckets create`），将 owner 填到 `HF_BUCKET_NAMESPACE`，bucket 名填到 `HF_BUCKET_NAME`。建议设为私有 bucket，下载统一由本服务 `/d/` 代理。

注意：

- S3 凭证继承对应 token 的权限，建议使用仅限目标 namespace/bucket 的 fine-grained token。
- 凭证请只保存在服务器的 `.env` 中，不要提交或发送给第三方。

### 路径映射

`HF_BUCKET_PREFIX` 决定云资源与模块路径在 bucket 中的 key 前缀：

| `HF_BUCKET_PREFIX` | 模块存储路径 | bucket 中的 key |
| --- | --- | --- |
| `/` | `/SongPackages/Sympathy` | `SongPackages/Sympathy/...` |
| `/lpservice` | `/lpservice/SongPackages/Sympathy` | `lpservice/SongPackages/Sympathy/...` |

bucket 没有真实目录，目录由对象 key 的前缀推导；空目录不会存在。

### 下载地址来源

下载链接按以下优先级确定基础地址：

1. `STORAGE_PUBLIC_URL`（显式配置时）
2. 当前请求的域名与协议（默认），例如 `https://你的域名/d/...`

链接中的 `/d/` 由本服务代理：服务端带 S3 签名向 bucket 读取对象并流式返回（支持 `Range` 断点续传），因此 bucket 可以保持私有。Nginx 需要把 `/d/` 反代到本服务（`deploy/nginx-lpservice.conf` 已包含该配置），反向代理需传递 `Host` 和 `X-Forwarded-Proto`。

`/d/` 下载链接本身不经过本服务鉴权，任何人（包括未登录的客户端用户）拿到链接即可下载；获取链接的接口仍按[鉴权](#鉴权)规则校验 API Key。

## 鉴权

除下列账户鉴权接口外，所有 `/api/*` 请求默认要求 API Key：`POST /api/account/login`、`POST /api/account/register`、`POST /api/account/register/code`、`POST /api/account/password-reset`、`POST /api/account/password-reset/code`。账户 token 用于识别用户和角色；管理后台使用 `reviewer`、`admin` 或 `superadmin` 账户登录后，后续请求可以只带账户 token，服务端识别到管理角色后免除 API Key。`user` 账户登录后可以只带 token 访问自身账户接口（`/api/account/me`、`/api/account/password`、`/api/account/config`、`/api/account/logout`、`/api/account/email-change/code`）；匿名请求、其他接口以及下载/SHA256 接口仍必须携带 API Key。

| 接口 | API Key | 账户 token / 角色 |
| --- | --- | --- |
| `/api/account/login` | 不需要 | 不需要；验证邮箱和密码后返回 token |
| `/api/account/register`、`/api/account/register/code` | 不需要 | 不需要；需先获取并校验邮箱验证码 |
| `/api/account/password-reset`、`/api/account/password-reset/code` | 不需要 | 不需要；通过邮箱验证码重置密码 |
| `/api/account/me`、`/api/account/password`、`/api/account/config`、`/api/account/logout` | 需要；已登录账户访问自身账户接口可免（含 `user`） | 需要 |
| `/api/account/email-change/code` | 需要；已登录账户可免 | 需要；验证码发送到已登录账户的新邮箱 |
| `/api/mails`、`/api/mails/*` | 需要；`reviewer` 及以上可免 | 需要 |
| `/api/admin/mails`、`/api/admin/mails/*` | 需要；`reviewer` 及以上可免 | 需要，且角色为 `admin` 或 `superadmin` |
| `/api/admin/cloud/*` | 需要；`reviewer` 及以上可免 | 需要；浏览、搜索、重命名、移动、删除：`reviewer` 及以上；新建目录、复制、上传：`admin` 及以上 |
| `/api/admin/users` | 需要；`reviewer` 及以上可免 | 需要，且角色为 `admin` 或 `superadmin` |
| `/api/admin/users/{id}/ban`、`/api/admin/users/{id}/unban`、`/api/admin/users/{id}/profile`、`DELETE /api/admin/users/{id}` | 需要；`reviewer` 及以上可免 | 需要；`admin` 只能操作 `user` 账户，`superadmin` 可操作所有非超级管理员账户 |
| `/api/dashboard/overview` | 需要；`reviewer` 及以上可免 | 需要，且角色为 `reviewer` 及以上 |
| `/api/superadmin/*` | 需要；`reviewer` 及以上可免 | 需要，且角色必须为 `superadmin` |
| `/api/download`、`/api/sha256` | 需要；账户 token 不免除 | 不需要 |
| `/dashboard`、`/dashboard/*` | 不需要 | 不需要；返回静态管理后台页面 |
| `/healthz` | 不需要 | 不需要 |

API Key 是服务级门槛，不能替代账户 token；账户 token 也不能用于下载/SHA256。角色不足时返回 `403 forbidden`。

停服维护开启后，`/api/download`、`/api/sha256` 返回 `503 service_maintenance`；已登录的 `user` 访问账户和邮件接口也会返回 503，`reviewer`、`admin`、`superadmin` 不受影响。`/api/account/login` 与注册、找回密码接口始终可用，不做停服拦截。

### API Key

除 `/api/account/login` 外，所有 `/api/*` 请求都需要 API Key。单独调用时，任选一种方式：

```http
X-API-Key: <API_KEY>
```

```http
Authorization: Bearer <API_KEY>
```

同时使用账户 token 时，API Key 必须放在 `X-API-Key`，`Authorization` 留给账户 token：

```http
X-API-Key: <API_KEY>
Authorization: Bearer <token>
```

管理后台使用 `reviewer`、`admin` 或 `superadmin` 账户登录后，可以只带账户 token，不需要 API Key。`user` 账户登录后可只带 token 访问自身账户接口；匿名请求、其他接口以及 `/api/download`、`/api/sha256` 必须携带 API Key。

鉴权失败返回：

```http
HTTP/1.1 401 Unauthorized
Content-Type: application/json

{
  "error": "unauthorized",
  "message": "missing or invalid API key"
}
```

### 账户 token

注册或登录成功后返回 `token`，后续请求放在 Authorization 头：

```http
Authorization: Bearer <token>
```

- token 由服务端生成，数据库只保存其 SHA-256。
- 默认有效期 30 天，每次使用自动顺延；无操作超过期限后失效。
- 登出会立即撤销当前 token。
- token 缺失、错误或过期时返回 `401 unauthorized`。
- `user` 会话可只带 token 调用自身账户接口和 `/api/charts/*` 谱面接口；调用邮件、云资源等其他接口时仍需同时携带 API Key。`reviewer`、`admin`、`superadmin` 会话可只带 token。

服务日志默认会对 `authorization` 和 `x-api-key` 请求头做脱敏。

## 管理后台

LuoPulse Adornment Console 地址：`https://<你的域名>/dashboard`

- 使用已有账户的邮箱 + 密码登录，`superadmin`、`admin`、`reviewer`、`user` 均可进入；`user` 账户看到“我的谱面”“投递谱面”和账户设置，可在“投递谱面”上传 `.lpz`，并在“我的谱面”查看、下载和删除自己的谱面；`reviewer` 也可通过“投递谱面”上传自己的 `.lpz`。
- 登录页提供“忘记密码”和“注册”入口，两者都通过邮箱验证码完成；注册仅接受主流邮箱域名。
- 登录 token 保存在当前浏览器的 `localStorage` 中，退出登录后立即从浏览器和服务端撤销。
- 页面使用自包含的 Material Design 3 风格实现，位于 `public/dashboard/`，由 Fastify 直接提供静态文件，无需前端构建步骤或外部 CDN。
- 静态页面本身无需鉴权，但所有数据接口仍然校验账户 token 和角色；`reviewer` 及以上账户会话免 API Key，普通用户仍需携带 Key。页面响应带有 CSP、`X-Frame-Options`、`X-Content-Type-Options` 等安全头。
- 路由使用 hash：`#/overview`、`#/users`、`#/cloud`、`#/mails`、`#/maintenance`、`#/charts`、`#/submit`，按角色显示可用入口；`reviewer` 及以上默认进入仪表板，`user` 默认进入“我的谱面”。

### 功能与角色

| 功能 | `superadmin` | `admin` | `reviewer` | `user` |
| --- | --- | --- | --- | --- |
| 仪表板（总用户数、服务状态） | 可查看 | 可查看 | 可查看 | 无入口 |
| 服务器资源占用（CPU/内存/磁盘/负载/运行时长） | 可查看 | 不可查看 | 不可查看 | 不可查看 |
| 用户管理 | 查看全部账户，任免角色（含超级管理员），封禁/解封、修改资料、删除非超级管理员账户 | 查看全部账户，封禁/解封、修改资料、删除 `user` 账户 | 无入口 | 无入口 |
| 云资源管理 | 全部目录与操作 | 全部目录与操作 | 仅 `/SongPackages`，仅文件重命名/移动/删除 | 无入口 |
| 邮件管理 | 管理全部邮件 | 管理自己发布的邮件 | 无入口 | 无入口 |
| 维护模式 | 可切换 | 无入口 | 无入口 | 无入口 |
| 我的谱面、投递谱面 | 无入口 | 无入口 | 可使用“投递谱面”上传自己的 `.lpz`（无“我的谱面”入口） | 上传自己的 `.lpz`，查看、下载和删除 `chart.lp` 中 `Creator` 与本人用户名一致的谱面 |
| 账户设置 | 可用 | 可用 | 可用 | 可用 |

仪表板中的服务器指标由后端采样：

- CPU：短间隔采样的宿主机总体使用率与逻辑核心数。
- 内存：宿主机总内存、已用/空闲内存与使用率。
- 磁盘：`METRICS_DISK_ROOT` 所在文件系统的总量、已用、可用与使用率；路径不可读时显示为不可用。
- 负载与运行时长：`os.loadavg()` 与 `os.uptime()`。

用户管理的限制：

- 任何人都不能封禁、修改资料或删除自己的账户，也不能封禁、修改资料或删除 `superadmin` 账户；超级管理员可以变更其他超级管理员的角色，但不能变更自己的角色。
- `admin` 只能对 `user` 账户执行封禁、修改资料、删除；不能变更任何角色。
- 封禁支持 1 天、7 天、30 天、永久或自定义天数（1-36500 天）。封禁会立即删除该账户的全部会话，临时封禁到期后自动解除，永久封禁需手动解除。
- 删除账户会级联删除会话、配置、邮件收件关系与邮件已读状态；该账户发布过的邮件会保留，但发布者字段置空。

## API 说明

端点: https://lpservice.thirhythm.top

以下示例为简洁起见默认省略 `X-API-Key`；除登录、注册、找回密码等公开鉴权接口外，其余请求都需要携带。`user` 调用自身账户接口时可只带 `Authorization`，调用邮件等其他接口时请同时提供 `X-API-Key`。

### 获取模块文件下载链接

```http
GET /api/download?module=sympathy
X-API-Key: <API_KEY>
```

`module` 为必填参数，当前合法值只有 `sympathy`。

响应：

```json
{
  "module": "sympathy",
  "files": [
    {
      "name": "a.zip",
      "path": "SongPackages/Sympathy/a.zip",
      "size": 123456,
      "modified": "2026-01-01T00:00:00Z",
      "url": "https://api.example.com/d/SongPackages/Sympathy/a.zip"
    }
  ]
}
```

字段说明：

| 字段 | 说明 |
| --- | --- |
| `module` | 请求的模块名 |
| `files` | 顶层文件列表，按 `name` 升序排列 |
| `name` | 文件名 |
| `path` | 存储内完整路径（不含开头 `/`） |
| `size` | 文件大小（字节） |
| `modified` | 对象的最后修改时间；为空时是空字符串 |
| `url` | 本服务 `/d/` 下载链接，访问时由服务端从 bucket 代理下载 |

示例：

```bash
curl -H "X-API-Key: $API_KEY" \
  "http://127.0.0.1:3000/api/download?module=sympathy"
```

客户端拿到 `url` 后向本服务 `/d/` 下载，由服务端带凭证访问私有 bucket。

### 获取模块文件 SHA256

```http
GET /api/sha256?module=sympathy
Authorization: Bearer <API_KEY>
```

响应：

```json
{
  "module": "sympathy",
  "files": [
    {
      "name": "a.zip",
      "path": "SongPackages/Sympathy/a.zip",
      "size": 123456,
      "modified": "2026-01-01T00:00:00Z",
      "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
    }
  ]
}
```

示例：

```bash
curl -H "X-API-Key: $API_KEY" \
  "http://127.0.0.1:3000/api/sha256?module=sympathy"
```

该接口返回该目录全部顶层文件的 SHA256。任意一个文件计算失败时，整个请求返回 502，不会返回部分结果，避免客户端拿到不完整的校验清单。

### 账户注册

注册前必须通过邮箱获取验证码。验证码为 6 位数字，10 分钟内有效；同一邮箱 60 秒内不能重复获取，连续输错 5 次后失效。验证码通过 `SMTP_*` 配置的第三方邮箱服务发送；未配置 SMTP 时相关接口返回 `503 mail_not_configured`。

#### 获取注册验证码

```http
POST /api/account/register/code
Content-Type: application/json

{
  "email": "alice@qq.com"
}
```

- 仅允许主流邮箱提供商的地址：QQ、Foxmail、163、126、yeah.net、139、189、21CN、新浪、搜狐、阿里云、Gmail、Outlook、Hotmail、Live、Yahoo、iCloud、Proton、GMX、Zoho、AOL 等。
- 邮箱已注册时返回 `409 account_exists`。
- 成功返回 `200`：`{"ok":true,"retryAfterSeconds":60,"expiresInSeconds":600}`。

#### 提交注册

```http
POST /api/account/register
Content-Type: application/json

{
  "username": "alice",
  "email": "alice@qq.com",
  "password": "password123",
  "code": "123456"
}
```

规则：

- `username`：2-32 位中文、字母、数字或下划线，唯一（NFKC 归一化后不区分大小写）。
- `email`：唯一（不区分大小写），必须是白名单域名，并与获取验证码时的邮箱一致。
- `password`：8-256 位。
- `code`：6 位数字验证码。
- 邮箱出现在 `SUPER_ADMIN_EMAILS` 中时角色为 `superadmin`；否则出现在 `ADMIN_EMAILS` 中时为 `admin`；否则为 `user`。
- 两个列表中的邮箱不区分大小写；同一邮箱同时出现在两个列表时按超级管理员处理。
- 注册后直接可用，无需审核。

返回 `201`，同时签发登录 token：

```json
{
  "token": "...",
  "expiresAt": "2026-12-22T12:00:00.000Z",
  "user": {
    "id": "5f0c...",
    "username": "alice",
    "email": "alice@example.com",
    "role": "user",
    "status": "active",
    "bannedUntil": null,
    "createdAt": "2026-11-22T12:00:00.000Z",
    "updatedAt": "2026-11-22T12:00:00.000Z"
  }
}
```

### 登录

```http
POST /api/account/login
Content-Type: application/json

{
  "email": "alice@example.com",
  "password": "password123"
}
```

`email` 为注册时使用的邮箱（不区分大小写）。账号不存在和密码错误统一返回 `401 invalid_credentials`。成功响应与注册相同。

### 找回密码

```http
POST /api/account/password-reset/code
Content-Type: application/json

{
  "email": "alice@qq.com"
}

POST /api/account/password-reset
Content-Type: application/json

{
  "email": "alice@qq.com",
  "code": "123456",
  "newPassword": "newpassword123"
}
```

- 验证码规则与注册一致：6 位数字、10 分钟有效、60 秒重发间隔、最多 5 次尝试。
- 邮箱未注册时仍返回 `200`，但不会发送邮件，避免暴露账户是否存在。
- 重置成功后返回 `{"ok":true}`，该账户所有旧会话立即失效；需要用新密码重新登录。

### 当前账户

```http
GET /api/account/me
Authorization: Bearer <token>
```

```json
{
  "user": {
    "id": "5f0c...",
    "username": "alice",
    "email": "alice@example.com",
    "role": "user",
    "status": "active",
    "bannedUntil": null,
    "createdAt": "2026-11-22T12:00:00.000Z",
    "updatedAt": "2026-11-22T12:00:00.000Z"
  }
}
```

### 修改账户信息

修改邮箱前，必须先向新邮箱获取验证码：

```http
POST /api/account/email-change/code
Authorization: Bearer <token>
Content-Type: application/json

{
  "email": "alice_new@qq.com"
}
```

- 新邮箱仅支持主流邮箱提供商，否则返回 `400 email_not_allowed`。
- 邮箱已被其他账户使用时返回 `409 account_exists`。
- 验证码规则与注册一致：6 位数字、10 分钟有效、60 秒重发间隔、最多 5 次尝试。

```http
PATCH /api/account/me
Authorization: Bearer <token>
Content-Type: application/json

{
  "username": "alice_new",
  "email": "alice_new@qq.com",
  "code": "123456"
}
```

- `username` 和 `email` 至少提供一个；规则与注册相同，且都不能与其他账户重复。
- 修改邮箱时必须同时提供新邮箱收到的 `code`；仅修改用户名不需要验证码。
- 修改成功后返回 `{ "user": { ... } }`，当前 token 继续有效，其他设备上的会话也保持登录。
- 修改用户名或邮箱不会改变角色。

### 修改密码

```http
PUT /api/account/password
Authorization: Bearer <token>
Content-Type: application/json

{
  "currentPassword": "password123",
  "newPassword": "newpassword123"
}
```

- 必须提供当前密码，错误时返回 `400 invalid_current_password`。
- 新密码长度 8-256 位。
- 修改成功后保留当前 token，其他已登录会话全部失效。

### 登出

```http
POST /api/account/logout
Authorization: Bearer <token>
```

返回 `{"ok":true}`，当前 token 立即失效。

### 读取配置

```http
GET /api/account/config
Authorization: Bearer <token>
```

未保存过配置时返回：

```json
{"version":0,"config":null,"updatedAt":null}
```

### 保存配置

```http
PUT /api/account/config
Authorization: Bearer <token>
Content-Type: application/json

{
  "version": 1,
  "config": {
    "theme": "dark",
    "modules": ["sympathy"]
  }
}
```

- `config` 可以是任意 JSON 值，序列化后不得超过 1 MiB。
- `version` 必须等于当前版本，首次保存传 `0`。
- 保存成功后版本号加一，返回 `{ "version", "config", "updatedAt" }`。
- 版本不匹配返回 `409 version_conflict`，响应中的 `version` 字段是服务端当前版本，客户端应合并后重试。

示例：

```bash
TOKEN="<登录返回的 token>"

curl -H "Authorization: Bearer $TOKEN" \
  http://127.0.0.1:3000/api/account/config

curl -X PUT \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"version":0,"config":{"theme":"dark"}}' \
  http://127.0.0.1:3000/api/account/config
```

### 邮件

邮件与账户共用 `ACCOUNT_DB_PATH` 数据库。除特别说明外，邮件接口都使用账户 token：

```http
Authorization: Bearer <token>
```

#### 客户端获取邮件列表

```http
GET /api/mails
Authorization: Bearer <token>
```

返回当前账户可见且未过期的邮件，置顶邮件优先，其次按发布时间倒序：

```json
{
  "mails": [
    {
      "id": "0f4c2f6d-...",
      "title": "停机维护通知",
      "content": "今晚 23:00 进行维护。",
      "sender": "系统",
      "pinned": true,
      "createdAt": "2026-11-22T12:00:00.000Z",
      "updatedAt": "2026-11-22T12:00:00.000Z",
      "expiresAt": "2026-12-22T12:00:00.000Z",
      "read": false,
      "readAt": null
    }
  ]
}
```

- 全员广播邮件对所有账户可见，包括发布之后新注册的账户。
- 指定用户邮件只有发布时列出的账户可见。
- `read` 和 `readAt` 是当前账户自己的状态。
- 已过期或已被当前账户删除的邮件不会出现在列表中。

#### 标记邮件已读

```http
POST /api/mails/{id}/read
Authorization: Bearer <token>
```

```json
{"ok": true, "readAt": "2026-11-22T12:05:00.000Z"}
```

重复调用不会改变首次已读时间。邮件不存在、已过期或已被当前账户删除时返回 `404 mail_not_found`。

#### 删除自己的邮件副本

```http
DELETE /api/mails/{id}
Authorization: Bearer <token>
```

只对当前账户隐藏该邮件，不影响其他账户或管理员的邮件记录。重复删除仍返回 `{"ok":true}`；邮件不存在、已过期或不可见时返回 `404 mail_not_found`。

#### 管理员发布邮件

```http
POST /api/admin/mails
Authorization: Bearer <admin token>
Content-Type: application/json

{
  "title": "停机维护通知",
  "sender": "系统",
  "content": "今晚 23:00 进行维护。",
  "pinned": true,
  "ttlDays": 7
}
```

字段说明：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `title` | 是 | 标题，去除首尾空白后 1-120 个字符 |
| `sender` | 是 | 发送者名称，去除首尾空白后 1-64 个字符 |
| `content` | 是 | 正文，非空，UTF-8 编码后不超过 64 KiB |
| `pinned` | 否 | 是否置顶，默认 `false` |
| `ttlDays` | 否 | 云端保留天数，1-30 的整数，默认 `30`；从发布时间开始计算 |
| `audience` | 否 | `all`（全员广播，默认）或 `users`（指定用户） |
| `recipients` | 条件必填 | `audience` 为 `users` 时必填，用户名或邮箱数组，最多 500 项，重复项自动去重 |

指定用户示例：

```json
{
  "title": "内测通知",
  "sender": "运营组",
  "content": "你已获得内测资格。",
  "audience": "users",
  "recipients": ["alice", "bob@example.com"]
}
```

- 收件人通过用户名或邮箱匹配，不区分大小写；任意一个标识不存在时返回 `400 unknown_recipient`，并在 `recipient` 字段指出该标识。
- 发布成功返回 `201`，响应为 `{ "mail": { ... } }`，其中包含 `audience`、`recipients` 和发布者 `createdBy`。
- 投递范围、收件人和有效期只在发布时确定，后续不可修改。
- `admin` 只能管理自己发布的邮件；`superadmin` 可以管理全部邮件，包括迁移前没有发布者的历史邮件。

#### 管理员获取邮件

```http
GET /api/admin/mails
Authorization: Bearer <admin token>
```

`admin` 只返回自己发布的未过期邮件；`superadmin` 返回全部未过期邮件。非置顶邮件按发布时间倒序，包含 `audience`、收件人信息和 `createdBy`：

```json
{
  "mails": [
    {
      "id": "0f4c2f6d-...",
      "title": "内测通知",
      "content": "你已获得内测资格。",
      "sender": "运营组",
      "pinned": false,
      "audience": "users",
      "createdBy": "5f0c...",
      "recipients": [
        {"id": "5f0c...", "username": "alice", "email": "alice@example.com"},
        {"id": "7a1b...", "username": "bob", "email": "bob@example.com"}
      ],
      "createdAt": "2026-11-22T12:00:00.000Z",
      "updatedAt": "2026-11-22T12:00:00.000Z",
      "expiresAt": "2026-11-29T12:00:00.000Z"
    }
  ]
}
```

#### 管理员修改邮件

```http
PATCH /api/admin/mails/{id}
Authorization: Bearer <admin token>
Content-Type: application/json

{
  "title": "停机维护通知（更新）",
  "pinned": false
}
```

- 只允许修改 `title`、`content`、`sender`、`pinned`，至少提供一个字段。
- 不能修改投递范围、收件人和有效期；需要调整时请删除后重新发布。
- `admin` 只能修改自己发布的邮件，否则返回 `403 forbidden`；`superadmin` 不受此限制。
- 邮件不存在或已过期时返回 `404 mail_not_found`。

#### 管理员删除邮件

```http
DELETE /api/admin/mails/{id}
Authorization: Bearer <admin token>
```

彻底删除邮件，所有账户的列表立即不再返回该邮件；`admin` 只能删除自己发布的邮件，否则返回 `403 forbidden`。邮件不存在或已过期时返回 `404 mail_not_found`。

#### 过期与清理

- 每封邮件从发布时起最多保留 30 天；`ttlDays` 只能设置更短的有效期。
- 过期邮件会被彻底删除，关联的已读/客户端删除状态一并级联删除，无法恢复。
- 每次调用邮件接口前都会先清理过期数据；服务运行时还会每小时后台清理一次。

### 云资源管理（管理员与审核员）

管理员可以直接浏览和管理 `HF_BUCKET_PREFIX` 范围内的文件，供后台管理面板使用。所有操作都经由 HuggingFace Storage Buckets 的 S3 兼容 API 完成，配置的 S3 凭证必须具备对应 bucket 的读写权限。

审核员也可以登入后台面板，但权限受限：

- 只能浏览、搜索 `/SongPackages` 及其子目录，访问其他路径返回 `403 forbidden`。
- 只能对文件执行重命名、移动、删除；对目录执行这些操作返回 `403 forbidden`。
- 不能新建目录、复制或上传文件。
- 移动文件的源目录和目标目录都必须位于 `/SongPackages` 内。

下文中列出、详情、目录树、搜索、重命名、移动、删除接口的 `<admin token>` 可替换为 `<reviewer token>`，但审核员受上述限制；新建目录、复制、上传只允许 `admin` 及以上角色。

通用规则：

- 路径规则：接口中的路径都相对于 `HF_BUCKET_PREFIX`，以 `/` 开头，根目录为 `/`。例如 `HF_BUCKET_PREFIX=/local` 时，`/SongPackages` 实际对应 bucket 中的 `local/SongPackages/...`。
- 包含 `..` 或跳出前缀的路径返回 `400 invalid_path`。
- 响应中的 `path` 是前缀内相对路径，文件 `url` 是本服务 `/d/` 下载链接。
- 删除是永久操作，bucket 无版本控制，无法恢复。
- 目录是虚拟的：`mkdir` 不会创建真实目录，空目录不会保留；重命名/移动目录会递归复制对象后再删除原对象，非原子操作。
- 单个对象超过 5 GiB 时无法服务端复制（网关不支持 `UploadPartCopy`），重命名/移动/复制会失败。
- 搜索没有服务端索引：`folder` 范围只列当前目录；`recursive` 范围会递归列出对象后在服务端过滤，对象很多时较慢。

#### 列出目录

```http
GET /api/admin/cloud/list?path=/&page=1&perPage=100&refresh=false
Authorization: Bearer <admin token>
```

`perPage=0` 表示返回全部条目，最大 `1000`。响应示例：

```json
{
  "path": "/",
  "files": [
    {
      "name": "a.zip",
      "path": "/a.zip",
      "isDir": false,
      "size": 1024,
      "modified": "2026-01-01T00:00:00Z",
      "created": "",
      "type": 0,
      "hashInfo": null,
      "url": "https://api.example.com/d/a.zip"
    }
  ],
  "total": 1,
  "write": true,
  "provider": "huggingface"
}
```

#### 文件详情

```http
GET /api/admin/cloud/info?path=/a.zip
```

#### 目录树

```http
GET /api/admin/cloud/dirs?path=/
```

返回该路径下所有层级的目录（仅目录，不读取文件）。

#### 搜索

```http
GET /api/admin/cloud/search?parent=/&q=keyword&scope=folder&page=1&perPage=30
```

`scope` 可为 `folder`（仅当前目录，默认）或 `recursive`（递归列出对象后按名称过滤）。对象存储没有搜索索引，递归搜索会扫描前缀下的对象，最多收集 50000 个对象。

#### 新建目录

```http
POST /api/admin/cloud/mkdir
Authorization: Bearer <admin token>
Content-Type: application/json

{"parent": "/", "name": "incoming"}
```

#### 重命名

```http
POST /api/admin/cloud/rename

{"path": "/a.zip", "name": "b.zip", "overwrite": false}
```

根目录不能重命名。

#### 移动 / 复制

```http
POST /api/admin/cloud/move
POST /api/admin/cloud/copy

{
  "srcDir": "/incoming",
  "dstDir": "/archive",
  "names": ["a.zip", "b.zip"],
  "overwrite": false,
  "skipExisting": false,
  "merge": false
}
```

`overwrite` 与 `skipExisting` 不能同时为 `true`。目标目录不能与源目录相同，也不能位于被移动/复制的目录内部。

#### 删除

```http
POST /api/admin/cloud/remove

{"dir": "/incoming", "names": ["a.zip"]}
```

#### 上传

```http
PUT /api/admin/cloud/upload?path=/incoming/a.zip&overwrite=false
Authorization: Bearer <admin token>
Content-Type: application/octet-stream
Content-Length: <字节数>

<原始文件内容>
```

- 请求体必须是原始二进制流，不能使用 `multipart/form-data` 或 JSON。
- 必须提供 `Content-Length`，否则返回 `411 length_required`。
- 单文件大小不能超过 `CLOUD_UPLOAD_MAX_BYTES`，否则返回 `413 upload_too_large`。
- 默认不覆盖同名文件；设置 `overwrite=true` 才会覆盖。
- 可选请求头 `X-File-Sha256` 会被接收，但 bucket 不保存自定义对象元数据，因此不会持久化。
- 服务端流式转发；超过 256 MiB 的文件自动使用分片上传（256 MiB 分片，临时文件落盘），不会把整个文件读入内存。

```bash
curl -X PUT \
  -H "Authorization: Bearer <admin token>" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @a.zip \
  "https://api.example.com/api/admin/cloud/upload?path=/incoming/a.zip"
```

### 我的谱面（已登录账户）

谱面接口均使用账户 token 鉴权（无需 API Key），所有操作都以 `request.account.username` 为准，不能操作他人谱面。上传时服务会解包 `.lpz`（ZIP），解析其中 `chart.lp`（JSON）的 `General.Creator` 和 `General.Title`，校验 `Creator` 与当前账户一致后，将谱面元数据写入 SQLite 的 `charts` 表。`/api/charts/mine` 直接读取该表，不再遍历 bucket。`Creator` 与账户用户名比较时忽略首尾空格和大小写。

`/SongPackages/Pending` 中的谱面审核状态为 `待审核`，其余两个目录中的为 `已上架`；接口中分别返回 `pending` 和 `published`。

#### 列出我的谱面

```http
GET /api/charts/mine
Authorization: Bearer <account token>
```

```json
{
  "charts": [
    {
      "name": "song.lpz",
      "path": "/SongPackages/Pending/song.lpz",
      "title": "心印",
      "creator": "alice",
      "size": 123456,
      "modified": "2026-11-23T00:00:00Z",
      "status": "pending",
      "url": "https://api.example.com/d/SongPackages/Pending/song.lpz"
    }
  ],
  "skipped": 0
}
```

- 只返回 `charts` 表中 `creator_lower` 与当前用户名一致的谱面。
- `skipped` 固定为 `0`（保留字段以兼容旧客户端）。
- `modified` 为上传时记录的时间，`url` 为本服务 `/d/` 下载链接。
- 列表按修改时间倒序排列。
- 管理员在云资源管理中移动、复制、重命名或删除谱面时，会同步更新/删除 `charts` 表中的记录；移动或重命名到三个谱面目录之外时记录会被移除。
- 迁移前已存在于 bucket 的谱面没有 `charts` 记录，不会自动出现在列表中；可让用户重新上传，或手动向 `charts` 表补充记录。

#### 上传谱面

```http
PUT /api/charts/upload?name=song.lpz
Authorization: Bearer <account token>
Content-Type: application/octet-stream
Content-Length: <字节数>

<原始 .lpz 文件内容>
```

- 只接受 `.lpz` 扩展名和原始二进制流，必须提供 `Content-Length`。
- 文件大小上限与云资源上传一致，由 `CLOUD_UPLOAD_MAX_BYTES` 控制。
- 上传前会解包校验 `chart.lp`，并要求 `General.Creator` 与当前账户用户名一致；否则返回 `403 creator_mismatch`。
- 文件保存到 `/SongPackages/Pending`；同名文件自动重命名为 `song (1).lpz`、`song (2).lpz` 等。
- 上传成功后会向 `charts` 表写入一条状态为 `pending` 的记录。

```json
{
  "ok": true,
  "name": "song (1).lpz",
  "path": "/SongPackages/Pending/song (1).lpz",
  "title": "心印",
  "renamed": true
}
```

#### 删除谱面

```http
POST /api/charts/remove
Authorization: Bearer <account token>
Content-Type: application/json

{ "path": "/SongPackages/Sympathy/song.lpz" }
```

- `path` 为相对于 `HF_BUCKET_PREFIX` 的谱面路径，必须位于上述三个谱面目录内。
- 删除前会校验 `charts` 表中的 `creator`，只能删除自己的谱面；对于没有记录的旧文件，会通过 Range 读取 `.lpz` 中的 `chart.lp` 校验 `Creator`。审核状态不影响删除，删除已上架谱面等同于下架。
- 删除会同时删除 bucket 中的对象和 `charts` 表中的记录，且不可恢复。

### 超级管理员

超级管理员接口均要求 `superadmin` 角色。

#### 用户列表

```http
GET /api/superadmin/users?q=ali&role=user&page=1&perPage=50
Authorization: Bearer <superadmin token>
```

- `q`（或 `search`）按用户名和邮箱模糊搜索，最多 128 个字符。
- `role` 可选 `superadmin`、`admin`、`reviewer`、`user`。
- `perPage` 最大 200。
- 返回 `{ users, total, page, perPage }`。

#### 任免角色

```http
PATCH /api/superadmin/users/{id}/role
Authorization: Bearer <superadmin token>
Content-Type: application/json

{"role": "admin"}
```

- `role` 可以是 `user`、`reviewer`、`admin` 或 `superadmin`。
- 可以将任意其他账户提升为超级管理员，也可以撤销其他账户的超级管理员角色。
- 不能修改自己的角色，否则返回 `403 forbidden`。
- 角色变更立即生效，无需重新登录。
- 用户不存在时返回 `404 user_not_found`。

#### 服务运行状态

```http
GET /api/superadmin/service-state
Authorization: Bearer <superadmin token>
```

```json
{"mode": "running", "updatedAt": null}
```

```http
PUT /api/superadmin/service-state
Authorization: Bearer <superadmin token>
Content-Type: application/json

{"mode": "maintenance"}
```

`mode` 只能是 `running` 或 `maintenance`，状态持久化在 SQLite 中，重启后仍生效。维护模式下：

- `/api/download`、`/api/sha256` 返回 `503 service_maintenance`。
- `user` 角色访问 `/api/account/*`、`/api/mails*` 返回 503。
- `reviewer`、`admin`、`superadmin` 和后台管理接口不受影响。
- 登录、注册和找回密码接口保持可用，不做停服拦截。

### 管理后台数据接口

#### 仪表板概览

```http
GET /api/dashboard/overview
Authorization: Bearer <reviewer/admin/superadmin token>
```

```json
{
  "totalUsers": 12,
  "service": {"mode": "running", "updatedAt": null},
  "generatedAt": "2026-11-22T13:00:00.000Z"
}
```

`superadmin` 调用时额外返回 `system` 字段：

```json
{
  "system": {
    "sampledAt": "2026-11-22T13:00:00.100Z",
    "hostname": "lpservice",
    "platform": "linux",
    "arch": "x64",
    "uptimeSeconds": 86400,
    "cpu": {"usagePercent": 12.5, "cores": 4},
    "memory": {"totalBytes": 8589934592, "usedBytes": 4294967296, "freeBytes": 4294967296, "usagePercent": 50},
    "disk": {"path": "/opt/lpservice/data", "totalBytes": 107374182400, "usedBytes": 53687091200, "availableBytes": 53687091200, "usagePercent": 50},
    "load": {"one": 0.42, "five": 0.5, "fifteen": 0.6}
  }
}
```

- `reviewer`、`admin`、`superadmin` 均可访问总用户数与服务状态。
- 服务器指标只对 `superadmin` 返回；磁盘路径不可读时 `disk` 为 `null`。

#### 管理员用户列表

```http
GET /api/admin/users?q=ali&role=user&page=1&perPage=50
Authorization: Bearer <admin or superadmin token>
```

- 参数和返回结构与 `GET /api/superadmin/users` 一致。
- `admin` 可以查看全部账户，但只能封禁、修改资料或删除 `user` 账户；角色变更仍使用 `/api/superadmin/users/{id}/role`，仅超级管理员可调用。

#### 封禁账户

```http
PATCH /api/admin/users/{id}/ban
Authorization: Bearer <admin or superadmin token>
Content-Type: application/json

{"durationDays": 7}
```

- `durationDays` 为 1-36500 的整数表示封禁天数，传 `null` 表示永久封禁。
- `admin` 只能操作 `user` 账户；`superadmin` 可操作所有非 `superadmin` 账户。
- 不能封禁自己或任何 `superadmin` 账户，否则返回 `403 forbidden`。
- 封禁会立即删除目标账户的全部会话；临时封禁到期后自动解除，永久封禁需手动解封。

#### 解除封禁

```http
PATCH /api/admin/users/{id}/unban
Authorization: Bearer <admin or superadmin token>
```

- 权限规则与封禁一致。
- 解除后账户状态恢复为 `active`，`bannedUntil` 清空。

#### 修改账户资料

```http
PATCH /api/admin/users/{id}/profile
Authorization: Bearer <admin or superadmin token>
Content-Type: application/json

{"username": "alice2", "email": "alice2@example.com", "password": "newpassword123"}
```

- `username`、`email`、`password` 至少提供一个，按需修改。
- 修改邮箱时同样只允许主流邮箱提供商，否则返回 `400 email_not_allowed`；管理员修改他人邮箱不需要验证码。
- 用户名重复（NFKC 归一化后不区分大小写）或邮箱重复时返回 `409 account_exists`；密码长度需为 8-256 个字符。
- 修改密码会立即清除目标账户的全部会话。
- 权限规则与封禁一致：不能修改自己或 `superadmin` 账户。

#### 删除账户

```http
DELETE /api/admin/users/{id}
Authorization: Bearer <admin or superadmin token>
```

- 权限规则与封禁一致：`admin` 只能删除 `user` 账户；不能删除自己或 `superadmin`。
- 删除会级联移除该账户的会话、配置、邮件收件关系和已读状态；其发布的邮件保留，`created_by` 置空。

### 权限组

| 角色 | 说明 |
| --- | --- |
| `superadmin` | 超级管理员，注册邮箱在 `SUPER_ADMIN_EMAILS` 中时自动获得；拥有管理员全部权限，可任免角色（含授予/撤销超级管理员）、管理所有非超级管理员账户、切换服务运行状态，并在仪表板查看服务器资源指标 |
| `admin` | 管理员，注册邮箱在 `ADMIN_EMAILS` 中时自动获得；可管理自己发布的邮件、全部云资源，并可查看全部用户、封禁/解封、修改资料、删除 `user` 账户 |
| `reviewer` | 审核员，由超级管理员任命；可登录管理后台，浏览 `/SongPackages`，并对其中文件执行重命名、移动、删除；也可通过“投递谱面”上传自己的 `.lpz` |
| `user` | 普通用户，默认角色；可登录管理后台，使用“我的谱面”“投递谱面”管理自己的 `.lpz` 谱面，也可使用账户与客户端邮件接口 |

角色等级为 `user` < `reviewer` < `admin` < `superadmin`，管理接口按等级校验。

### 健康检查

```http
GET /healthz
```

无需鉴权，返回：

```json
{"status":"ok"}
```

### 错误响应

错误统一返回：

```json
{
  "error": "invalid_module",
  "message": "invalid module 'other'; valid values: sympathy"
}
```

| HTTP 状态 | `error` | 说明 |
| --- | --- | --- |
| 400 | `invalid_module` | `module` 缺失或不在白名单 |
| 400 | `invalid_input` / `invalid_username` / `invalid_email` / `invalid_password` | 注册、登录、邮件或云资源参数不合法 |
| 400 | `email_not_allowed` | 注册或修改邮箱时不在主流邮箱提供商白名单内 |
| 400 | `invalid_code` | 验证码格式错误或校验失败，响应包含剩余尝试次数 |
| 400 | `code_not_found` | 验证码不存在（未获取或已被使用） |
| 400 | `code_expired` | 验证码已超过 10 分钟有效期 |
| 429 | `code_throttled` | 同一邮箱在 60 秒内重复获取验证码，响应包含 `retryAfterSeconds` |
| 429 | `too_many_attempts` | 验证码连续输错 5 次，需要重新获取 |
| 502 | `mail_send_failed` | SMTP 投递失败 |
| 503 | `mail_not_configured` | 未配置 `SMTP_HOST` 等邮件服务参数 |
| 400 | `invalid_version` / `invalid_config` | 配置版本缺失或 `config` 缺失 |
| 400 | `invalid_current_password` | 修改密码时当前密码错误 |
| 400 | `invalid_role` | 角色不是 `user` / `reviewer` / `admin` / `superadmin`（或查询参数中的角色非法） |
| 400 | `invalid_duration` | 封禁时长不是 `null` 或 1-36500 的整数 |
| 400 | `invalid_service_mode` | 服务状态不是 `running` 或 `maintenance` |
| 400 | `unknown_recipient` | 邮件收件人用户名或邮箱不存在，响应包含 `recipient` |
| 400 | `invalid_json` | 请求体不是合法 JSON |
| 400 | `invalid_path` | 云资源路径非法或超出 `HF_BUCKET_PREFIX` |
| 400 | `invalid_name` | 谱面文件名不是合法的单段 `.lpz` 文件名 |
| 400 | `invalid_chart_package` | 上传的 `.lpz` 不是合法 ZIP、缺少 `chart.lp` 或 `chart.lp` 不是合法 JSON |
| 400 | `length_mismatch` | 谱面实际上传字节数与 `Content-Length` 不一致 |
| 401 | `unauthorized` | API Key 缺失/错误（登录接口除外），或账户 token 缺失、错误、已过期 |
| 401 | `invalid_credentials` | 邮箱或密码错误 |
| 403 | `account_banned` | 账户已被封禁，响应中的 `bannedUntil` 为 `null` 表示永久封禁 |
| 403 | `forbidden` | 角色不足、修改超级管理员/自己的账户、管理员操作非 `user` 账户、管理他人邮件，审核员访问 `/SongPackages` 外的路径/目录，或删除他人谱面 |
| 403 | `creator_mismatch` | 上传谱面时 `chart.lp` 的 `General.Creator` 与当前账户用户名不一致 |
| 403 | `storage_error` | 对象存储拒绝操作，例如 S3 凭证没有该 bucket 的写权限 |
| 404 | `not_found` | 模块目录、云资源文件或目录在 bucket 中不存在 |
| 404 | `mail_not_found` | 邮件不存在、已过期或当前账户不可见 |
| 404 | `user_not_found` | 用户管理接口指定的用户不存在 |
| 404 | `chart_not_found` | 要删除的谱面文件不存在 |
| 409 | `account_exists` | 用户名或邮箱已被注册 |
| 409 | `version_conflict` | 配置版本不匹配，响应包含当前 `version` |
| 503 | `service_maintenance` | 服务处于停服维护状态 |
| 411 | `length_required` | 云资源上传缺少 `Content-Length` |
| 413 | `config_too_large` / `body_too_large` | 配置超过 1 MiB 或请求体过大（邮件请求体上限 256 KiB） |
| 413 | `upload_too_large` | 上传文件超过 `CLOUD_UPLOAD_MAX_BYTES` |
| 415 | `unsupported_media_type` | 云资源上传请求体不是原始二进制流 |
| 409 | `storage_error` | 目标对象已存在（未开启 `overwrite`）或条件写入失败 |
| 502 | `storage_error` | 对象存储不可达、凭证无效或 S3 接口返回错误 |
| 504 | `storage_error` | 对象存储接口超时 |
| 502 | `hash_failed` | 无法从 bucket 读取对象，或读取期间文件大小发生变化 |
| 500 | `internal_error` | 服务内部错误 |

## SHA256 计算与缓存

单个文件的 SHA256 按以下顺序获取：

1. 本地持久化缓存：命中 `路径 + 大小 + 修改时间` 时直接返回。
2. 缓存未命中时，服务端带 S3 签名以流式方式从 bucket 读取对象并计算 SHA256。

文件大小或修改时间变化后，旧缓存自动失效并重新计算。每次成功返回 SHA256 后，服务会清理该模块中已删除文件的缓存并写回磁盘。

相关配置：

```dotenv
HASH_CACHE_PATH=./data/hash-cache.json
SHA256_CONCURRENCY=2
```

注意事项：

- 首次请求需要从 bucket 下载全部未缓存对象，大文件或对象较多时耗时较长。
- 服务已关闭 Node 的请求超时；Nginx 示例配置将读写超时设为 1800 秒。如果文件特别大，可继续调大。
- 缓存目录必须可写；systemd 配置假设为 `/opt/lpservice/data`。

## 下载链接说明

- 下载链接格式为 `{基础地址}/d/{URL 编码后的路径}`；基础地址默认取访问请求的域名与协议，也可用 `STORAGE_PUBLIC_URL` 覆盖。
- `/d/` 由本服务处理：服务端带 S3 签名从 bucket 读取对象并流式返回，支持 `Range` 断点续传，并把上游的 `Content-Length`、`Content-Type`、`Content-Range`、`ETag`、`Last-Modified` 透传给客户端。
- Nginx 需要把 `/d/` 反代到本服务；反向代理需传递 `Host` 与 `X-Forwarded-Proto`。
- bucket 可以保持私有；下载凭证只存在于服务端，不会返回给客户端。
- 本服务只保护“获取链接”这个动作；链接一旦被客户端拿到，任何人（包括未登录用户）都可以直接下载。若需要更严格的访问控制，可在 Nginx 侧增加鉴权或限制来源。
- 文件名中的空格、`#`、中文等会被正确 URL 编码。

## 部署

以下步骤假设：

- 项目部署在 `/opt/lpservice`
- 服务用户为 `user000`
- Node 位于 `/usr/bin/node`
- 服务器可访问 `https://<namespace>.s3.hf.co`

请根据实际情况调整路径和用户。

### 1. 构建

```bash
cd /opt/lpservice
npm ci
npm run build
mkdir -p data
chown -R user000:user000 /opt/lpservice
```

管理后台静态文件位于 `public/dashboard/`，服务按 `dist/index.js` 的同级目录 `../public/dashboard` 查找资源。部署时请保留整个项目目录（至少同时保留 `dist/` 和 `public/`），不要只复制 `dist/`。

确认服务用户可写 `data` 目录（SQLite 数据库与 SHA256 缓存）：

```bash
sudo -u user000 test -w /opt/lpservice/data && echo writable
```

### 2. 配置

编辑 `/opt/lpservice/.env`，填写 `HF_BUCKET_NAMESPACE`、`HF_BUCKET_NAME`、`HF_S3_ACCESS_KEY_ID`、`HF_S3_SECRET_ACCESS_KEY`，并按需设置 `HF_BUCKET_PREFIX` 与 `STORAGE_PUBLIC_URL`。

建议收紧配置文件权限：

```bash
chmod 600 /opt/lpservice/.env
```

### 3. systemd

```bash
cp deploy/lpservice.service /etc/systemd/system/lpservice.service
systemctl daemon-reload
systemctl enable --now lpservice
systemctl status lpservice
```

查看日志：

```bash
journalctl -u lpservice -f
```

### 4. Nginx

```bash
cp deploy/nginx-lpservice.conf /etc/nginx/conf.d/lpservice.conf
nginx -t
systemctl reload nginx
```

需要修改：

- `server_name`
- HTTPS 证书路径，并启用 `listen 443 ssl http2`
- 如果使用非默认端口或地址，调整 `proxy_pass`
- `/d/` location 指向本服务（示例为 `http://127.0.0.1:3000`）；下载链接由请求域名生成，缺少该反代会导致下载 404
- 云资源上传的 `client_max_body_size`（示例为 `2048m`），需要与 `.env` 中的 `CLOUD_UPLOAD_MAX_BYTES` 保持一致；该 location 已关闭 `proxy_request_buffering`，上传会直接流式转发到服务端

Nginx 示例只允许 `GET`、`POST`、`PUT`、`PATCH`、`DELETE` 访问 `/api/`，并为 SHA256 首次计算保留了较长的超时时间。`/dashboard` 只允许 `GET`，用于访问管理后台静态页面和资源。

### 5. 验证

```bash
curl -H "X-API-Key: <API_KEY>" \
  "https://api.example.com/api/download?module=sympathy"

curl -H "X-API-Key: <API_KEY>" \
  "https://api.example.com/api/sha256?module=sympathy"
```

`/api/download` 响应中的 `url` 应以 `https://api.example.com/d/` 开头；如果仍是 `127.0.0.1`，检查反向代理是否传递了 `Host` 与 `X-Forwarded-Proto`。

然后在浏览器中打开 `https://api.example.com/dashboard`，使用管理员账户登录并确认对应角色的导航与功能可见。

### 在 1Panel 面板上安装 Node.js

1Panel 有两种方式。按本项目的 systemd 部署方案，推荐方式一。

#### 方式一：在宿主机安装（推荐，适配 systemd）

1. 打开 1Panel → 主机 → 终端，或直接 SSH 登录服务器。
2. 确认系统类型：

```bash
cat /etc/os-release
```

3. Ubuntu / Debian：

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
```

Rocky / AlmaLinux / CentOS Stream / Fedora：

```bash
curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
sudo dnf install -y nodejs
```

4. 验证：

```bash
node -v    # 需要 >= 22.13，推荐 22.x LTS 或 24 LTS
npm -v
which node
```

5. 如果 `which node` 不是 `/usr/bin/node`，把 `deploy/lpservice.service` 中的 `ExecStart` 改成实际路径。
6. 之后按上一节完成构建与 systemd 配置。

不建议用 nvm 安装后再配 systemd：nvm 的 Node 只对当前 shell 生效，systemd 默认找不到。若坚持使用 nvm，需要在 unit 中写 Node 的绝对路径并显式设置环境变量。

#### 方式二：使用 1Panel 的 Node.js 运行环境（容器化）

1Panel → 运行环境 → Node.js 运行环境 → 创建，选择 22 LTS。

注意这种方式本质是容器，不是宿主机安装：

- 启动命令示例：`npm ci && npm run build && node dist/index.js`
- 需要持久化 `data` 目录（SQLite 数据库与 SHA256 缓存）以及 `.env` 配置。
- 容器需要能访问外网 `https://<namespace>.s3.hf.co`；如使用代理，请配置容器环境变量。
- 该方式不使用 systemd，由 1Panel 管理容器，`deploy/lpservice.service` 不再适用。

本项目推荐方式一：systemd 部署更简单，且 SQLite 与缓存文件直接落在宿主机 `data/` 目录。

#### 在 1Panel 中配置反向代理

1Panel 的 OpenResty 配置由面板统一管理。不要把 `deploy/nginx-lpservice.conf` 直接复制到 `/etc/nginx/conf.d/`，该目录可能不在 1Panel OpenResty 的 include 路径中。

推荐步骤：

1. 1Panel → 网站 → 创建网站 → 反向代理。
2. 域名填写你的域名；如果暂时用 IP 访问，填写服务器 IP，或先创建一个域名站点。
3. 代理地址填写 `http://127.0.0.1:3000`。
4. 再新增一条 `/d/` 的反向代理，指向本服务（例如 `http://127.0.0.1:3000`），否则下载链接会 404。
5. 保存后，1Panel 会自动生成配置并重载 OpenResty。

说明：

- 通过 IP 访问出现 OpenResty 的 404，通常是没有匹配到站点（`server_name` 不匹配），不是 lpservice 返回的。
- 如果使用域名，可以用 `curl -H "Host: 你的域名" http://服务器IP/healthz` 测试。
- 如果改成反向代理后出现 502，说明 OpenResty 无法访问 `127.0.0.1:3000`。确认 lpservice 正在监听，并检查 OpenResty 是否为容器网络；容器内访问宿主机可用 `host.docker.internal` 或宿主机网关地址。
- 反向代理的超时时间需要在 1Panel 站点配置中调大，否则首次 SHA256 计算可能被截断。

## 运维

### 更换 API Key

1. 修改 `.env` 中的 `API_KEY`。
2. 重启服务：

```bash
systemctl restart lpservice
```

3. 通知所有客户端更新 Key；管理后台使用管理账户登录，无需更新 Key。

### 备份账户数据库

账户数据保存在 `ACCOUNT_DB_PATH`（默认 `/opt/lpservice/data/accounts.db`）。SQLite 使用 WAL 模式，复制前建议先停止服务：

```bash
systemctl stop lpservice
cp /opt/lpservice/data/accounts.db* /path/to/backup/
systemctl start lpservice
```

### 清空 SHA256 缓存

```bash
systemctl stop lpservice
rm -f /opt/lpservice/data/hash-cache.json
systemctl start lpservice
```

下次请求会重新计算并生成缓存。也可以在服务运行时只删除单个条目，但需要先停止服务避免覆盖。

### 更新代码

```bash
cd /opt/lpservice
npm ci
npm run build
systemctl restart lpservice
```

## 新增模块

模块白名单定义在 `src/modules.ts`：

```ts
export const MODULES = {
  sympathy: { storagePath: "SongPackages/Sympathy" },
  // 新增模块示例
  another: { storagePath: "SongPackages/Another" },
} as const satisfies Readonly<Record<string, ModuleDefinition>>;
```

修改后重新构建并重启：

```bash
npm run build
systemctl restart lpservice
```

之后即可调用：

```http
GET /api/download?module=another
GET /api/sha256?module=another
```

`storagePath` 相对于 `HF_BUCKET_PREFIX` 解析，不需要写开头的 `/`。

## 开发与测试

```bash
npm run typecheck   # TypeScript 类型检查
npm test            # 运行测试（使用内存 S3 假服务，不依赖真实 bucket）
npm run build       # 编译到 dist/
npm run dev         # 开发模式，自动重载
```

测试覆盖：

- SigV4 签名、`ListObjectsV2` 分页与 XML 解析、对象读写/复制/删除、分片上传、重定向去凭证、错误码映射
- bucket 适配层的虚拟目录、搜索、重命名/移动/复制/删除、小文件上传与分片上传、Range 读取与下载
- `/d/` 代理下载、Range 与链接编码
- 全局 API Key 鉴权（登录豁免、管理角色免 Key）
- 账户注册、邮箱登录、登出和 token 失效
- `ADMIN_EMAILS` / `SUPER_ADMIN_EMAILS` 角色与超级管理员任免
- 账户资料、密码修改与其他会话失效
- 停服维护状态与接口拦截
- 管理员邮件归属与审核员云资源路径限制
- 配置版本冲突、大小限制和鉴权
- 模块白名单
- SHA256 流式计算与缓存复用
- 谱面元数据写入 `charts` 表、按账户查询、删除校验，以及云资源操作同步记录
- 目录映射与路径安全

## 常见问题

### 返回 401

确认请求头名称和值：

```bash
curl -v -H "X-API-Key: $API_KEY" ...
```

也确认修改 `.env` 后已经重启服务。

### 返回 502 `storage_error`

按顺序检查：

1. 服务器能否访问 `https://<HF_BUCKET_NAMESPACE>.s3.hf.co`（DNS、防火墙、代理）。
2. `HF_BUCKET_NAMESPACE`、`HF_BUCKET_NAME` 是否与 bucket 的实际归属一致。
3. `HF_S3_ACCESS_KEY_ID` / `HF_S3_SECRET_ACCESS_KEY` 是否有效，token 是否具备所需读写权限。
4. `HF_S3_ENDPOINT` / `HF_S3_REGION` 是否被错误覆盖（默认分别为 `https://<namespace>.s3.hf.co` 与 `us-east-1`）。
5. 如返回 403，确认 token 对该 bucket 有写权限（上传、删除、复制需要 Write）。

### 返回 404 `not_found`

检查 bucket 中是否存在对应对象：

- `HF_BUCKET_PREFIX=/` 时，对象 key 应以 `SongPackages/Sympathy/` 开头。
- 如果设置了 `HF_BUCKET_PREFIX=/lpservice`，对象 key 应以 `lpservice/SongPackages/Sympathy/` 开头。

### 下载链接是 127.0.0.1 或内网地址

服务默认用访问请求的域名生成下载链接。如果仍看到内网地址，按顺序检查：

1. 反向代理是否传递了 `Host` 和 `X-Forwarded-Proto`，且 `trustProxy` 生效（本服务默认开启）。
2. Nginx 是否配置了 `/d/` 反代到本服务（见 `deploy/nginx-lpservice.conf`）；未配置会让下载链接 404。
3. 如需让链接固定指向对外域名，设置：

```dotenv
STORAGE_PUBLIC_URL=https://你的API域名
```

然后重启服务。

### 返回 502 `hash_failed`

常见原因：

- 无法从 bucket 读取对象（凭证失效、网络问题或对象已被删除）。
- 对象在列出后、读取完成前被覆盖，导致大小与 `LastModified` 不一致。

检查服务日志中的底层错误，并确认 `HF_S3_*` 配置与 bucket 状态。

### 首次 SHA256 请求很慢或 Nginx 504

首次需要读取全部文件计算哈希。可以：

- 增大 Nginx 的 `proxy_read_timeout` 和 `proxy_send_timeout`。
- 适当提高 `SHA256_CONCURRENCY`，但注意磁盘 IO。
- 错峰或预热请求。

缓存生成后，后续请求会很快返回。

### 服务启动时报 `API_KEY must be at least 32 characters`

说明 `.env` 中的 `API_KEY` 为空、仍是 `.env.example` 的占位符 `replace-with-64-hex-chars`，或长度不足 32 字符。

```bash
cd /opt/lpservice
KEY=$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")
sed -i "s|^API_KEY=.*|API_KEY=$KEY|" .env
grep '^API_KEY=' .env | awk -F= '{print "API_KEY length:", length($2)}'
```

修改后重启服务。注意 `.env` 已被 `.gitignore` 排除，上传代码时不会自动带上，需要在服务器上单独创建或配置。

### 服务启动时报缺少环境变量

按 `.env.example` 检查必填项：

- `API_KEY`
- `HF_BUCKET_NAMESPACE`
- `HF_BUCKET_NAME`
- `HF_S3_ACCESS_KEY_ID`
- `HF_S3_SECRET_ACCESS_KEY`

`API_KEY` 至少 32 个字符。

## 安全建议

- `.env` 已被 `.gitignore` 排除，不要提交或公开。
- 生产环境务必使用 HTTPS。
- 账户密码使用 scrypt 加盐哈希，账户 token 只保存 SHA-256；token 等同于密码，不要写入日志。
- `ADMIN_EMAILS` / `SUPER_ADMIN_EMAILS` 只在注册时决定角色，后续修改环境变量不会自动提升已有账户；已有账户的角色由超级管理员在后台任免。
- 注册接口公开，但要求白名单邮箱验证码；如需进一步限制可在 Nginx 侧增加访问控制。
- 验证码发送依赖 `SMTP_*` 配置，建议使用独立邮箱账号并妥善保管授权码。
- 定期轮换 API Key。
- 服务默认只监听 `127.0.0.1`，不要直接暴露 Node 端口，统一走 Nginx。
- 如需进一步限制来源，可在 Nginx 中配置 `allow` / `deny`。
- 下载直链本身不经过本服务鉴权，若文件敏感，请在 Nginx 侧增加鉴权或访问控制；bucket 保持私有，凭证只保存在服务端。
- SHA256 缓存目录只允许服务用户读写。
