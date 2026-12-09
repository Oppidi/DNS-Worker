---
title: API / 应用程序接口
description: DNS Worker 根路径非前端网络路径（DoH、Linux 安装脚本、地图代理、DoT/UDP）以及 /api/* HTTP / WebSocket 控制台接口参考。
---

DNS Worker 在与控制台 / Worker 相同的域名下同时提供 **根路径 `/` 下的非前端路径**（如基于 `/:key` 的 RFC 8484 DoH 服务、安装脚本与拓扑代理等），以及位于 `/api/*` 下的 **JSON REST API / WebSocket 实时接口**。

## 根路径网络接口（`/` 下非前端路径）

除前端页面、静态资源与 SPA 路由兜底（`handleAssetsRouter`）外，根路径 `/` 下的网络请求会按以下规则直接分发至 DNS 与网络服务处理器（以下路径均无需 Bearer JWT 或 CSRF Token）：

| 路径 / 传输方式 | 方法 / 协议 | 参数与格式要求 | 说明 |
| --- | --- | --- | --- |
| `/:key` | `GET`、`POST`、`OPTIONS`（HTTPS / HTTP/1.1+，推荐 HTTP/2+） | `key` 匹配 `^[a-zA-Z0-9]{5,12}$`；`GET ?dns=<base64url>` 或携带 `Accept: application/dns-message`；`POST` 请求体为原始 DNS 二进制报文（`application/dns-message`，Serverfull 模式上限 `65,535` 字节） | **DoH 接入端点（RFC 8484）**。优先匹配用户级 `access_points.token`（用于设备归因与动态 Profile 绑定路由），其次匹配 `profiles.profile_key` 或 `profiles.id`。若匹配的接入点处于未绑定状态（`profile_id IS NULL`），将直接回退至 `FAIL_OPEN_UPSTREAM` 解析（不匹配 `profile_key`，也不返回 `404` 且不记日志）；系统刻意不开放无密钥的 `/dns-query` 路径。响应返回 `application/dns-message`、`Cache-Control: max-age=<ttl>` 与全放行 CORS 头（`*`）。 |
| `/setup.sh` | `GET` | 查询参数 `key` 需匹配 `^[a-zA-Z0-9]{5,12}$`，且 `Host` 须为合法 HTTP/HTTPS 来源 | 动态生成 `text/plain` 格式的 Linux 一键安装脚本（安装 `cloudflared` 并注册 `systemd` 服务 `cloudflared-dns.service`，将 `--upstream <origin>/<key>` 映射到本地 `53` 端口）。 |
| `/world-110m.json` | `GET` | 无 | GeoIP 世界地图 TopoJSON 代理接口，自动补全 3 位国家数字 ID 并启用边缘缓存（`max-age=2592000`，30 天），响应带 `Access-Control-Allow-Origin: *`。 |

### DoH 协议约束与响应说明（`/:key`）

- **Access Key 校验与 Durable Objects 容灾**：合法的 Access Key（含 `access_points.token`、`profiles.profile_key` 与 `profiles.id`）会同步写入基于 SQLite 的 Durable Objects（`ACCESS_KEY_DO`，分为 16 个确定性分片）。已绑定的接入点按其当前 `profile_id` 路由，未绑定接入点（`profile_id = null`）直接回退至 `FAIL_OPEN_UPSTREAM`（零日志）；当 D1 或 Turso 下线或达到读取配额进入 `FAIL_OPEN` 状态时，合法 Access Key 仍可通过 DO 容灾继续完成解析，而未注册或已吊销的无效 Key 将被拒绝（`404 Invalid Profile Key`）。
- **HTTP 最低版本策略与协议升级引导（`MIN_HTTP_VERSION`）**：入站 DoH 版本下限由环境变量 `MIN_HTTP_VERSION` 控制，默认为 `1.1`（允许 `HTTP/1.1`、`HTTP/2`、`HTTP/3`，兼容仅支持 HTTP/1.1 的路由器与嵌入式客户端）。对允许通行的 `HTTP/1.x` 请求，响应会附带 `Alt-Svc`（通告 `h3` 与 `h2`）及 RFC 9110 §7.8 `Upgrade` 引导头部，鼓励客户端自动升级；若请求版本低于当前配置的 `MIN_HTTP_VERSION`（例如将下限严格设为 `2` 或 `3`，或默认拒收 `HTTP/1.0`），服务端将返回 `505 HTTP Version Not Supported` 并提示建议协议。
- **CORS 预检（`OPTIONS`）**：返回 `204 No Content`，携带 `Access-Control-Allow-Origin: *`、`Access-Control-Allow-Methods: GET, POST, OPTIONS`、`Access-Control-Allow-Headers: Content-Type, Accept` 与 `Access-Control-Max-Age: 86400`。
- **异常与故障开放（Fail-Open）**：
  - `400 Invalid DNS Query`：非标准或损坏的 DNS 线缆格式请求报文（要求 `QR=0`、`OPCODE=0`、`QDCOUNT=1`、`QNAME <= 253` 字符）。
  - `404 Invalid Profile Key`：未匹配到有效的接入点令牌或配置文件密钥。
  - `413 Payload Too Large`：Serverfull HTTP 处理器拒绝超过 `65,535` 字节（`MAX_DOH_BODY_BYTES`）的 DoH `POST` 请求体（普通 JSON/API 请求体上限为 `2 MB`）。
  - `502 Upstream Resolution Failed` / `500 Internal Server Error`：流水线或数据库异常时会先尝试通过 `FAIL_OPEN_UPSTREAM` 完成应急解析后再决定是否返回错误。

```bash
# 示例：通过 HTTP/2 POST 发送二进制 DNS 请求包到指定 Key 的 DoH 端点
curl --http2 -sS -X POST https://dns.example.com/<accessKey> \
  -H "Content-Type: application/dns-message" \
  -H "Accept: application/dns-message" \
  --data-binary @query.dns -o response.dns

# 示例：获取指定 Key 的 Linux cloudflared 一键配置脚本
curl -fsSL "https://dns.example.com/setup.sh?key=<accessKey>"
```

### 非 HTTP DNS 传输接口（Serverfull 模式）

在独立部署的 Serverfull 模式下，除 HTTP / DoH 服务外还会监听以下原生 DNS 网络端口：

- **DNS-over-TLS（DoT，RFC 7858）**：使用 ALPN `dot` 协议并要求配置泛域名证书（`*.domain`）。支持从 TLS SNI 中提取 `5–12` 位字母数字密钥（例如 `<accessKey>.dns.example.com`）以绑定对应配置文件或接入点；未携带 SNI 密钥的裸基础域名或无效密钥连接会直接断开，不会回退至默认配置文件。
- **传统 UDP 与 TCP DNS（RFC 1035 / RFC 6891 / RFC 7766）**：在 `--dns-port`（默认 `53`）同时监听 UDP（`udp.ts`）与带长度前缀的 TCP（`tcp.ts`）请求，内置单 IP 令牌桶限流（突发容量 `120` 包、速率 `60/s`），统一通过 `resolveDefaultProfile` 解析请求。

---

## 认证机制、CSRF 与前置拦截

### Bearer Token 与 Refresh Cookie

- **公开接口**无需携带 `Authorization` 请求头：
  - `GET /api/auth/config`、`GET /api/auth/check-username`、`POST /api/auth/check-invite-code`
  - `POST /api/auth/signup`、`POST /api/auth/prelogin`、`POST /api/auth/login`
  - `POST /api/auth/refresh`、`POST /api/auth/logout`
  - `GET|POST /api/auth/unlock-session`（在锁屏处理器内部直接校验 `Authorization: Bearer <accessToken>`）
  - `POST /api/auth/forgot-password/init`、`POST /api/auth/forgot-password/verify`、`POST /api/auth/forgot-password/reset`
  - `POST /api/auth/find-username/options`、`POST /api/auth/find-username/verify`
  - `GET /api/clientinfo`、`GET /api/substitute`、`GET /api/resolve`、`GET /api/geoip`、`GET /api/icon/:domain`、`GET /api/presets/*`
- **受保护接口**必须在请求头中携带 `Authorization: Bearer <accessToken>`。令牌缺失或无效时返回 `401 Unauthorized`。
- **刷新流程**：`POST /api/auth/login` 与 `POST /api/auth/signup` 会下发 `HttpOnly` 的 `refresh_token` Cookie，客户端随后可调用 `POST /api/auth/refresh` 换取新的 Access Token。

### 双重提交 CSRF 防护（Double-Submit）

所有已认证的变更类请求（`POST`、`PUT`、`PATCH`、`DELETE`），以及携带 Refresh Cookie 发起的 `POST /api/auth/refresh` 和 `POST /api/auth/logout`，均受双重提交 CSRF 校验保护：

1. 服务端响应会写入 `csrf_token` Cookie。
2. 客户端发起变更请求时，必须在请求头 `X-CSRF-Token` 中携带一致的值。
3. 缺失或不匹配时将返回 `403 Forbidden`（`CSRF validation failed`）。

### 会话锁定（Paused / Locked Sessions）

当通过 `POST /api/auth/lock-session` 锁定会话后，后续已认证 API 请求将返回 `403`（`session_paused`），仅放行以下接口：

- `GET|POST /api/auth/unlock-session`
- `POST /api/auth/refresh`
- `POST /api/auth/logout`
- `PATCH /api/account/me`（仅限修改 `locale` 语言字段）

### 就绪检查、配额门控与常见状态码

| 状态码 | 含义 | 说明 |
| --- | --- | --- |
| `400` | Bad Request | JSON 请求体格式错误、缺少必填参数或字段校验未通过 |
| `401` | Unauthorized | 缺少 Bearer Token，或会话已过期 / 被吊销 |
| `403` | Forbidden | CSRF 校验失败、`session_paused` 锁定中、缺少二次高危认证，或非管理员调用 `/api/admin/*` |
| `503` | Service Unavailable | `error: "configuration_error"`（数据库或 `JWT_SECRET` 未就绪）或 `error: "database_quota_exceeded"`（Turso 读取配额耗尽；此时 DoH 故障开放解析仍保持可用） |

---

## 快速示例（`curl`）

```bash
# 1. 登录并保存 Cookie（包含 refresh_token 与 csrf_token）
curl -s -c cookies.txt -X POST https://dns.example.com/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"your-password"}'

# 从 cookies.txt 提取 CSRF Token，并将登录响应中的 accessToken 赋值给 ACCESS_TOKEN
CSRF=$(awk '$6=="csrf_token"{print $7}' cookies.txt)

# 2. 获取配置文件列表
curl -s -b cookies.txt https://dns.example.com/api/profiles \
  -H "Authorization: Bearer $ACCESS_TOKEN"

# 3. 测试指定配置文件的域名规则匹配（变更类请求必须携带 X-CSRF-Token）
curl -s -b cookies.txt -X POST https://dns.example.com/api/profiles/<profileId>/test \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "X-CSRF-Token: $CSRF" \
  -H "Content-Type: application/json" \
  -d '{"domain":"ads.example.com","type":"A"}'
```

---

## 身份认证（`/api/auth/*`）

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/auth/config` | Public | 返回公开认证配置（是否开放注册、Turnstile Site Key、运行模式标识等）。 |
| `GET` | `/api/auth/check-username?username=...` | Public | 检查用户名是否已注册，仅返回 `{ exists: boolean }`。 |
| `POST` | `/api/auth/check-invite-code` | Public | 注册前预校验邀请码有效性（`{ inviteCode }` -> `{ valid: true }`，按 IP 限流）。 |
| `POST` | `/api/auth/signup` | Public | 注册新账户并签发 Access / Refresh Token。 |
| `POST` | `/api/auth/prelogin` | Public | 查询目标用户的登录方式（Passkey、MFA、无密码登录状态等）。 |
| `POST` | `/api/auth/login` | Public | 使用密码、Passkey 断言或 TOTP / MFA 完成登录并写入会话 Cookie。 |
| `POST` | `/api/auth/refresh` | Cookie + CSRF | 轮换 `refresh_token` Cookie 并返回新的短期 Access Token。 |
| `POST` | `/api/auth/logout` | Cookie + CSRF | 注销当前会话并清理认证 Cookie。 |
| `GET` | `/api/auth/unlock-session` | Bearer | 下发 5 分钟有效期的 PIN 解锁挑战（`{ nonce, legacy, userId, username }`）。 |
| `POST` | `/api/auth/unlock-session` | Bearer | 提交客户端 PIN 哈希与 `nonce` 解锁已暂停会话（`{ pinHash, nonce }`）。 |
| `POST` | `/api/auth/lock-session` | Bearer + CSRF | 将当前会话标记为锁定（Paused）状态。 |
| `POST` | `/api/auth/forgot-password/init` | Public | 初始化找回密码流程。 |
| `POST` | `/api/auth/forgot-password/verify` | Public | 校验找回密码恢复密钥或挑战信息。 |
| `POST` | `/api/auth/forgot-password/reset` | Public | 完成密码重置并更新相关凭据状态。 |
| `POST` | `/api/auth/find-username/options` | Public | 检查 Turnstile/速率限制并下发用于找回用户名的 WebAuthn Passkey 挑战选项。 |
| `POST` | `/api/auth/find-username/verify` | Public | 验证 Passkey 断言并返回该凭据关联的匹配用户名列表。 |

---

## 系统与公共工具（`/api/*`）

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/clientinfo` | Public | 返回探测到的客户端 IP 与 GeoIP / ASN 网络信息；仅在 `DEMO_MODE=true` 时返回来自 `demoConfig` 的脱敏数据及 `isDemoMode`、`demoDomain` 字段。 |
| `GET` | `/api/substitute` | Public | 返回辅助域名 IPv4/IPv6 探测结果（`DEMO_MODE=true` 时返回 `demoConfig` 标准演示 IP）。 |
| `GET` | `/api/presets/upstreams` | Public | 获取内置上游 DoH/DoT 解析器预设列表。 |
| `GET` | `/api/presets/filters` | Public | 获取预设过滤规则列表 URL 与分类。 |
| `GET` | `/api/presets/ech-fronting-domains` | Public | 获取预设 ECH / Fronting 域名列表。 |
| `GET` | `/api/icon/:domain` | Public | 代理获取目标域名的站点图标（Favicon）。 |
| `GET` | `/api/geoip?ip=...` | Public | 查询指定 IP 的 GeoIP 地理位置与 ASN 信息（`DEMO_MODE=true` 时返回脱敏固定地区）。 |
| `GET` | `/api/resolve?name=...` | Public | 执行 DNS 记录解析查询（支持 `name` 或 `domain` 参数；`DEMO_MODE=true` 时返回演示 IP）。 |

---

## 账户与安全（`/api/account/*`）

### 个人资料、审计日志与会话管理

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/account/me` | Bearer | 获取当前账户信息、角色、偏好设置（`locale`）及安全状态摘要。 |
| `PATCH` | `/api/account/me` | Bearer + CSRF | 更新账户偏好设置（如 `locale`；锁屏状态下仅允许更新 `locale`）。 |
| `DELETE` | `/api/account/me` | Bearer + CSRF | 注销并删除当前账户（需先通过高危二次认证 Step-up Reauth）。 |
| `POST` | `/api/account/delete` | Bearer + CSRF | 删除账户的备选 POST 接口（需 Step-up Reauth）。 |
| `DELETE` | `/api/account/logs` | Bearer + CSRF | 清空当前用户旗下所有配置文件的 DNS 查询日志。 |
| `GET` | `/api/account/activity?limit=&before=` | Bearer | 分页查询账户安全审计事件记录。 |
| `GET` | `/api/account/sessions` | Bearer | 列出当前账户所有活跃会话。 |
| `DELETE` | `/api/account/sessions/others` | Bearer + CSRF | 踢出除当前会话外的所有其他会话。 |
| `DELETE` | `/api/account/sessions/:id` | Bearer + CSRF | 按会话 ID 注销指定会话。 |

### 凭据、MFA、Passkeys 与恢复密钥

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `POST` | `/api/account/password` | Bearer + CSRF | 修改账户登录密码（需 Step-up Reauth）。 |
| `POST` | `/api/account/migrate-password` | Bearer + CSRF | 迁移或升级密码哈希版本。 |
| `POST` | `/api/account/pin` | Bearer + CSRF | 设置或更新会话快速锁屏 PIN 码。 |
| `DELETE` | `/api/account/pin` | Bearer + CSRF | 移除会话锁屏 PIN 码。 |
| `POST` | `/api/account/recovery-keys/rotate` | Bearer + CSRF | 通过 Passkey 或原恢复密钥二次认证后，轮换生成单个新恢复密钥（返回 `{ success: true, recovery_key }`）。 |
| `GET` | `/api/account/totp/setup` | Bearer | 生成 TOTP 密钥及 `otpauth://` 配置 URI。 |
| `POST` | `/api/account/totp/confirm` | Bearer + CSRF | 校验动态验证码并正式启用 TOTP。 |
| `POST` | `/api/account/totp/test` | Bearer + CSRF | 测试当前输入的 TOTP 验证码是否有效。 |
| `PATCH` | `/api/account/totp/settings` | Bearer + CSRF | 更新 MFA 与无密码登录开关（与 `/api/account/mfa/settings` 共用处理逻辑）。 |
| `DELETE` | `/api/account/totp` | Bearer + CSRF | 关闭并解除当前账户的 TOTP 两步验证。 |
| `PATCH` | `/api/account/mfa/settings` | Bearer + CSRF | 更新 MFA / 无密码登录安全策略设置。 |
| `GET` | `/api/account/passkeys` | Bearer | 列出已绑定的 WebAuthn Passkeys。 |
| `POST` | `/api/account/passkeys/auth-options` | Bearer + CSRF | 下发用于二次校验或测试的 WebAuthn 认证挑战选项。 |
| `POST` | `/api/account/passkeys/test` | Bearer + CSRF | 验证 Passkey 断言（不修改凭据）。 |
| `POST` | `/api/account/passkeys/register/options` | Bearer + CSRF | 下发注册新 Passkey 所需的 WebAuthn 注册选项。 |
| `POST` | `/api/account/passkeys/register/verify` | Bearer + CSRF | 校验新 Passkey 注册凭据并保存。 |
| `PATCH` | `/api/account/passkeys/:id` | Bearer + CSRF | 重命名已绑定的 Passkey。 |
| `DELETE` | `/api/account/passkeys/:id` | Bearer + CSRF | 删除已绑定的 Passkey。 |

### 用户级过滤列表与账户 E2EE

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/account/user-lists` | Bearer | 获取账户级过滤列表（自动继承至名下所有配置文件）。 |
| `POST` | `/api/account/user-lists` | Bearer + CSRF | 新增用户级过滤列表。 |
| `PATCH` | `/api/account/user-lists/:id` | Bearer + CSRF | 更新用户级过滤列表状态（如启用 / 停用）。 |
| `DELETE` | `/api/account/user-lists/:id` | Bearer + CSRF | 删除用户级过滤列表。 |
| `GET` | `/api/account/e2ee/status` | Bearer | 查询账户级 E2EE 状态与密钥封装情况。 |
| `GET` | `/api/account/e2ee/wrapped-key` | Bearer | 获取通过 Passkey PRF 封装的 ML-KEM-1024 私钥（`?passkey_id=...`，未指定或未命中时回退至同用户其他密钥）。 |
| `GET` | `/api/account/e2ee/recovery-wrapped-key` | Bearer | 获取由恢复密钥封装的私钥副本。 |
| `POST` | `/api/account/e2ee/init` | Bearer + CSRF | 初始化账户 E2EE 封装密钥。 |
| `POST` | `/api/account/e2ee/wrap` | Bearer + CSRF | 追加保存 Passkey PRF 封装的新私钥副本。 |
| `POST` | `/api/account/e2ee/wrap-recovery` | Bearer + CSRF | 保存由恢复密钥封装的私钥副本。 |
| `POST` | `/api/account/e2ee/enable` | Bearer + CSRF | 在账户上启用 E2EE 加密模式。 |
| `DELETE` | `/api/account/e2ee` | Bearer + CSRF | 停用账户 E2EE（传入 `?purge=true` 可彻底清理密钥记录；`/api/account/e2ee/keys` 为等价别名）。 |

---

## 配置文件（`/api/profiles/*`）

### 核心配置、参数与测试

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/profiles` | Bearer | 列出当前用户拥有的所有 DNS 配置文件。 |
| `POST` | `/api/profiles` | Bearer + CSRF | 创建新的 DNS 配置文件并生成默认 DoH 密钥。 |
| `GET` | `/api/profiles/:id` | Bearer | 获取指定配置文件的完整配置详情。 |
| `PATCH` | `/api/profiles/:id` | Bearer + CSRF | 更新配置文件基本信息（如重命名，带同用户重名校验）。 |
| `DELETE` | `/api/profiles/:id` | Bearer + CSRF | 删除配置文件及其规则、列表与日志；原绑定的接入点保留并解绑（`profile_id = NULL`，自动回退 Fail-Open）并清理缓存。 |
| `POST` | `/api/profiles/:id/rotate_key` | Bearer + CSRF | 轮换配置文件主 DoH 接入密钥（`/:key`）。 |
| `PATCH` | `/api/profiles/:id/settings` | Bearer + CSRF | 更新解析器高级设置（上游 DoH/DoT、ECS、ECH、日志隐私与缓存选项等）。 |
| `POST` | `/api/profiles/:id/test` | Bearer + CSRF | 模拟测试 `{ "domain": "...", "type": "A" }` 的规则与列表命中结果（`domain` 最长 253 字符，`type` 默认为 `A`）。 |

### 接入点（用户级解耦管理与动态绑定）

接入点（Access Points）直接归属于当前认证用户（`owner_id`），可随时绑定、切换或解绑目标 `profile_id`（`string | null`）：

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/access_points` | Bearer | 列出当前用户拥有的所有接入点及其当前绑定的 `profile_id`（未绑定为 `null`）。 |
| `POST` | `/api/access_points` | Bearer + CSRF | 创建新的用户级接入点（`{ "name": "...", "profile_id"?: string \| null, "device_type"?: string }`），可选初始绑定 Profile。 |
| `PATCH` | `/api/access_points/:apId` | Bearer + CSRF | 重命名接入点、修改 `device_type` 或动态切换/解绑 `profile_id`（`string \| null`），并立即清理 L1/L2、Cluster 与 DO 缓存。 |
| `POST` | `/api/access_points/:apId/rotate_token` | Bearer + CSRF | 轮换接入点 DoH Token 并吊销旧令牌缓存。 |
| `DELETE` | `/api/access_points/:apId` | Bearer + CSRF | 永久删除用户拥有的接入点并清理对应缓存。 |

同时保留 `/api/profiles/:id/access_points`（`GET`、`POST`、`PATCH /:apId`、`POST /:apId/rotate_token`、`DELETE /:apId`）作为按当前绑定 Profile 作用域筛选的兼容接口（供日志/统计筛选或按指定 Profile 创建场景使用）。

### 自定义规则

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/profiles/:id/rules` | Bearer | 列出配置文件的放行、拦截与重写规则。 |
| `POST` | `/api/profiles/:id/rules` | Bearer + CSRF | 新增单条规则或批量导入多条规则。 |
| `PUT` | `/api/profiles/:id/rules` | Bearer + CSRF | 覆盖或更新配置文件下的自定义规则。 |
| `PATCH` | `/api/profiles/:id/rules` | Bearer + CSRF | 单独（`{ id, enabled }`）或批量启停（`{ ids, enabled }`，单次最多 2,000 条）自定义规则。 |
| `DELETE` | `/api/profiles/:id/rules` | Bearer + CSRF | 删除一条或多条自定义规则。 |

### 过滤列表

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/profiles/:id/lists` | Bearer | 获取配置文件关联的过滤列表（含配置文件级、用户级 `User` 与系统级 `System` 标签）。 |
| `GET` | `/api/profiles/:id/lists/sync-status` | Bearer | 查询各过滤列表的最近同步时间、规则条目数及异常状态。 |
| `GET` | `/api/profiles/:id/lists/:listId/check?domain=...` | Bearer | 检查指定域名是否命中该过滤列表。 |
| `POST` | `/api/profiles/:id/lists` | Bearer + CSRF | 向配置文件添加单个或批量外部过滤列表 URL。 |
| `PATCH` | `/api/profiles/:id/lists/:listId` | Bearer + CSRF | 启用、停用或修改过滤列表挂载配置。 |
| `POST` | `/api/profiles/:id/lists/sync` | Bearer + CSRF | 立即同步该配置文件下的所有可用过滤列表。 |
| `POST` | `/api/profiles/:id/lists/:listId/sync` | Bearer + CSRF | 立即同步单个过滤列表。 |
| `DELETE` | `/api/profiles/:id/lists/:listId` | Bearer + CSRF | 从配置文件移除配置文件级过滤列表。 |

### 查询日志、实时推送与统计分析

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/profiles/:id/logs` | Bearer | 分页检索 DNS 查询日志（支持状态、域名、客户端、时间区间过滤）。 |
| `GET` | `/api/profiles/:id/logs/export` | Bearer | 导出配置文件的查询日志。 |
| `GET` | `/api/profiles/:id/logs/:logId` | Bearer | 查询单条日志记录详情。 |
| `DELETE` | `/api/profiles/:id/logs` | Bearer + CSRF | 清空该配置文件下存储的查询日志。 |
| `POST` | `/api/profiles/:id/logs/ws-ticket` | Bearer + CSRF | 签发一次性短期 Ticket，用于建立实时日志 WebSocket 连接。 |
| `GET` (WS) | `/api/profiles/:id/logs/ws` | Ticket | WebSocket 升级端点，用于实时接收 DNS 查询事件流。 |
| `GET` | `/api/profiles/:id/analytics` | Bearer | 获取配置文件综合统计分析概览（开启 `DEMO_MODE=true` 时，按任意预设或自定义时间区间及接入点筛选动态生成自洽演示分析数据）。 |
| `GET` | `/api/profiles/:id/analytics/summary` | Bearer | 获取请求总数、拦截量、缓存命中及响应延迟汇总。 |
| `GET` | `/api/profiles/:id/analytics/trend` | Bearer | 获取按时间分桶的查询趋势与拦截率数据。 |
| `GET` | `/api/profiles/:id/analytics/top_allowed` | Bearer | 获取最常放行的域名排行榜。 |
| `GET` | `/api/profiles/:id/analytics/top_blocked` | Bearer | 获取最常拦截的域名排行榜。 |
| `GET` | `/api/profiles/:id/analytics/clients` | Bearer | 按客户端 IP / 接入点统计查询分布。 |
| `GET` | `/api/profiles/:id/analytics/destinations` | Bearer | 按目标国家 / GeoIP 统计流量分布。 |
| `GET` | `/api/profiles/:id/analytics/isps` | Bearer | 按目标 ASN / ISP 运营商统计查询分布。 |

### 配置文件级 E2EE

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/profiles/:id/e2ee/status` | Bearer | 查询该配置文件是否已启用独立 E2EE。 |
| `GET` | `/api/profiles/:id/e2ee/wrapped-key` | Bearer | 获取该配置文件已封装的加密密钥。 |
| `POST` | `/api/profiles/:id/e2ee/init` | Bearer + CSRF | 初始化配置文件级 E2EE 密钥。 |
| `POST` | `/api/profiles/:id/e2ee/wrap` | Bearer + CSRF | 更新或追加配置文件密钥封装副本。 |
| `DELETE` | `/api/profiles/:id/e2ee` | Bearer + CSRF | 停用配置文件级 E2EE（`/api/profiles/:id/e2ee/keys` 为等价别名）。 |

---

## 系统管理（`/api/admin/*`）

所有 `/api/admin/*` 接口均要求当前已认证用户具备 `role === 'admin'` 权限，否则返回 `403 Forbidden`。

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/admin/users` | Admin | 列出所有已注册用户及其配额使用情况。 |
| `POST` | `/api/admin/users` | Admin + CSRF | 以管理员身份创建新用户账户。 |
| `DELETE` | `/api/admin/users/:id` | Admin + CSRF | 删除指定用户账户及其名下资源。 |
| `GET` | `/api/admin/invite-codes` | Admin | 列出注册邀请码、已用次数与过期时间。 |
| `POST` | `/api/admin/invite-codes` | Admin + CSRF | 创建支持设置 `max_uses` 与可选 `expires_at` 的注册邀请码。 |
| `DELETE` | `/api/admin/invite-codes/:id` | Admin + CSRF | 吊销并删除指定注册邀请码。 |
| `GET` | `/api/admin/settings` | Admin | 获取全局系统设置（Turnstile、注册开关、配额限制等）。 |
| `PATCH` | `/api/admin/settings` | Admin + CSRF | 更新全局系统设置。 |
| `GET` | `/api/admin/database` | Admin | 返回 `databaseService`、`isTurso`、`configured`、迁移状态统计与 Serverfull `snapshotOverview`。 |
| `POST` | `/api/admin/database/migrate` | Admin + CSRF | 执行待处理的数据库 Schema 迁移。 |
| `GET` | `/api/admin/database/snapshots` | Admin | 查询 Serverfull File SQLite 磁盘空间统计、快照列表、保留策略及当前捕获进度。 |
| `POST` | `/api/admin/database/snapshots` | Admin + CSRF | 异步触发一次 `VACUUM INTO` + Zstd 压缩快照捕获（`202 Accepted`）。 |
| `POST` | `/api/admin/database/snapshots/abort` | Admin + CSRF | 中止正在进行中的快照捕获任务。 |
| `POST` | `/api/admin/database/snapshots/:filename/ticket` | Admin + CSRF | 签发有效期 4 小时的签名下载票据 URL（`snapshot_download` JWT）。 |
| `GET` | `/api/admin/database/snapshots/:filename/download?ticket=...` | 签名票据 | 流式下载 `.zst` 快照文件，支持 HTTP `Range` 分片传输（`206` / `416`）。 |
| `DELETE` | `/api/admin/database/snapshots[/:filename]` | Admin + CSRF | 按路径文件名或请求体 `filenames` 数组删除数据库快照。 |
| `GET` | `/api/admin/runtime` | Admin | 获取 Serverfull 运行时信息、当前版本、发布通道（`latest` / `alpha` / `canary`）与更新可用状态。 |
| `POST` | `/api/admin/runtime/restart` | Admin + CSRF | 调度 Serverfull 守护进程优雅重启（`202 Accepted`；演示模式禁用）。 |
| `GET` | `/api/admin/distribute-filter` | Admin | 列出当前生效的系统级下发过滤列表。 |
| `POST` | `/api/admin/distribute-filter` | Admin + CSRF | 下发系统级过滤列表至全局配置（标记为 `System`）。 |
| `DELETE` | `/api/admin/distribute-filter` | Admin + CSRF | 撤销已下发的系统级过滤列表。 |
| `POST` | `/api/admin/distribute-filter/revoke` | Admin + CSRF | 撤销系统级过滤列表的备选 POST 接口。 |
