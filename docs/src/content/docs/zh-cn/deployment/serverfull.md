---
title: 独立服务器 / VPS 部署指南
description: 在 Linux / macOS / Windows 物理机或 VPS 上使用 Node.js / Bun 独立部署 DNS Worker，原生监听 UDP 53、DoT 853、HTTP 10080 与 HTTPS 10443。
---

**DNS Worker** 可脱离 Cloudflare Workers，在 Linux、Windows 或 macOS 主机上作为 Serverfull 独立守护进程运行，提供经典 UDP/TCP `53`、DoT `853` 与 DoH / Web 控制台（`10080` / `10443`）。

## 系统要求
- **运行时 (Node.js / Bun)**：
  - **Node.js**：`>= 22.5.0`（推荐首选，活跃 LTS 版本原生内建 `node:sqlite`）
  - **Bun**：`>= 1.4.0`（原生支持，单 Worker 默认 `--runtime auto --workers 1` 下优先选用，内置 `node:sqlite` 兼容层）
- **内存**：最低 256MB，推荐 512MB 以上
- **端口要求**：
  - UDP/TCP 53（传统 DNS，可选）
  - TCP 853（DoT RFC 7858，可选，需通配符证书；DDR 同时通告 DoQ 兼容参数）
  - TCP 10080（HTTP Web 面板 & DoH）
  - TCP 10443（HTTPS Web 面板 & DoH，可选，需证书）

---

## CLI 模式 (npm，推荐)

通过 npm 部署 DNS Worker 直接运行在宿主机操作系统上，内存占用低并支持原生网络 I/O；内置的跨平台服务管理器提供守护进程注册、开机自启与配置管理功能。

### 1. 全局安装与快速启动

通过 npm 进行全局安装并启动：

```bash
# 全局安装 CLI（系统目录报 EACCES 时加 sudo）
npm install -g dns-worker

# 生成标准默认 .env 配置文件模板（Linux 下写入 /etc/dns-worker/.env）
sudo dns-worker config init

# 启动服务（Linux/macOS 需 sudo 绑定 53/853 特权端口；Windows 使用管理员终端）
sudo dns-worker
```

或者无需全局安装，直接通过 `npx` 试用运行：

```bash
npx dns-worker
```

启动成功后，通过浏览器访问 `http://localhost:10080`（或服务器 IP:10080）即可进入 Web 控制台进行初始化配置。

### 2. 常用管理命令

DNS Worker CLI 内置了常用运维管理指令：

```bash
# 查看服务运行时状态与数据库健康度
dns-worker status

# 查看、初始化、编辑器打开或补全同步配置文件
dns-worker config show
dns-worker config init
dns-worker config edit
dns-worker config sync

# 查看当前活跃的 ECH 密钥配置与外层 SNI 域名
dns-worker ech

# 选择运行时引擎或多 Worker 并发进程数
dns-worker --runtime auto --workers 2

# 恢复默认 .env 配置并清空数据库（出厂重置）
dns-worker reset
```

### 3. 注册为常驻后台服务

为保证开机自启并在崩溃后自动重启，可将其注册为系统后台服务：

- **Linux (systemd)**：
  ```bash
  # 安装为 systemd 守护进程
  sudo dns-worker service install

  # 启动并查看状态
  sudo dns-worker service start
  sudo dns-worker service status
  ```
- **Windows (计划任务)**：
  ```powershell
  # 以管理员身份安装计划任务服务
  dns-worker service install
  dns-worker service status
  ```

更多服务管理命令详见 [常驻后台服务管理](/DNS-Worker/zh-cn/deployment/service/)。

---

## 配置文件路径规范

DNS Worker 在独立运行时自动维护标准持久化存储目录：

- **Linux**：
  - 配置目录：`/etc/dns-worker/.env`（非 root 用户无写权限时自动回退至 `~/.config/dns-worker/.env`）
  - 数据目录：`/var/lib/dns-worker/dns_worker.sqlite`（非 root 用户无写权限时自动回退至 `~/.local/share/dns-worker/dns_worker.sqlite`）
- **macOS**：
  - 配置与数据目录：`~/Library/Application Support/DNS-Worker/`（`.env` 与 `dns_worker.sqlite`）
- **Windows**：
  - 配置与数据目录：`%ProgramData%\DNS-Worker\`（如 `C:\ProgramData\DNS-Worker\.env`）

启动时，DNS Worker 仅加载**唯一一个最高优先级生效的 `.env` 文件**（按 `--db` 同级 `.env` -> 当前工作目录 `./.env` -> 平台默认路径顺序匹配），并在版本升级后自动按配置块补全缺失的新模板字段，不会覆盖现有配置值。您可以通过 CLI 管理配置：
```bash
# 查看当前生效的配置路径与 Loaded Config Files 摘要
dns-worker config show

# 使用系统默认编辑器（$VISUAL / $EDITOR / nano / vi / notepad）打开生效配置文件
dns-worker config edit

# 手动补全缺失配置块，或使用 --dry-run 预览待追加项
dns-worker config sync --dry-run

# 生成标准默认 .env 模板
dns-worker config init
```

---

## 容器化部署 (Docker，Beta)

DNS Worker 提供基于 **Bun LTS** (`oven/bun:1-slim`) 基础镜像的官方容器构建流程。

### Docker 运行示例

以后台分离模式运行容器，映射端口并挂载持久化数据、配置与 TLS 证书卷：

```bash
docker run -d \
  --name dns-worker \
  --restart unless-stopped \
  -p 53:53/udp \
  -p 53:53/tcp \
  -p 853:853/tcp \
  -p 80:80/tcp \
  -p 443:443/tcp \
  -v dns_worker_data:/var/lib/dns-worker \
  -v dns_worker_config:/etc/dns-worker \
  -v /etc/letsencrypt/live/dns.example.com:/etc/ssl/dns-worker:ro \
  hugokoo/dns-worker:latest
```

> [!TIP]
> **HTTPS 自动重定向与证书目录提示**：生产环境中不建议直接通过纯 HTTP 端口访问。当将 `fullchain.pem` 与 `privkey.pem` 直接挂载到 `/etc/ssl/dns-worker`（或若挂载整个 `/etc/letsencrypt` 目录时，通过 `SERVERFULL_TLS_CERT_PATH` 与 `SERVERFULL_TLS_KEY_PATH` 显式指向 `live/<domain>/` 下的文件）后，DNS Worker 将自动启用 443 端口的 HTTPS 服务，并将 80 端口 HTTP 请求重定向至 HTTPS（`301`/`307`）。由于 Certbot 的 `live/<domain>/privkey.pem` 通常是指向 `archive/` 的符号链接，若挂载整棵目录请改为 `-v /etc/letsencrypt:/etc/letsencrypt:ro` 并显式配置 `SERVERFULL_TLS_*_PATH`。

### 端口与数据卷映射规范

- **网络端口**：
  - `53:53/udp` 与 `53:53/tcp`：经典 DNS（RFC 1035）
  - `853:853/tcp`：加密 DoT（RFC 7858；DDR 同时通告 DoQ/DoT 兼容参数）
  - `80:80/tcp`：HTTP Web 控制台（配置证书后自动跳转至 HTTPS 443）
  - `443:443/tcp`：HTTPS Web 控制台与 DoH 解析接口
- **持久化数据卷**：
  - `/var/lib/dns-worker`：存储 SQLite 数据库文件（`dns_worker.sqlite`）与自动持久化的 JWT 密钥
  - `/etc/dns-worker`：挂载宿主机目录以提供自定义 `.env` 配置文件
  - `/etc/ssl/dns-worker`：挂载 TLS 证书链与私钥（`fullchain.pem` 与 `privkey.pem`），系统启动时自动识别并激活 HTTPS / DoT

---

## 端口与网络配置

在 `.env` 中指定监听端口和绑定地址：

```ini
# 绑定主机地址（默认 0.0.0.0 监听所有接口，或设为 127.0.0.1 仅限本地访问）
SERVERFULL_HOST=0.0.0.0

# 端口配置
SERVERFULL_UDP_PORT=53
SERVERFULL_DOT_PORT=853
SERVERFULL_HTTP_PORT=10080
SERVERFULL_HTTPS_PORT=10443

# 是否禁用特定服务
SERVERFULL_DISABLE_HTTPS=false
```

---

## 常用环境变量

除监听端口与 TLS 证书路径外，`.env` 还支持解析兜底、配额保留及可选演示开关等配置：

```ini
# 未绑定接入点（profile_id = null）或紧急降级时使用的兜底上游解析器
FAIL_OPEN_UPSTREAM=tls://no-ads-malware-typo.freedns.controld.com

# 配额、保留策略与内存 DNS 缓存上限
MAX_PROFILES_PER_USER=10
MAX_ACCESS_POINTS_PER_PROFILE=100
MAX_LOG_RETENTION_DAYS=360
DNS_CACHE_SIZE=20000

# 演示模式开关（环境变量名须保持全大写）
# 开启后页眉切换为演示状态标签、屏蔽真实网络遥测、统一替换域名为 DEMO_DOMAIN，
# 并自动填充多设备接入点、规则、外部列表、示例日志以及全时间窗口统计数据。
DEMO_MODE=false
DEMO_DOMAIN=dns.worker.domain
```

---

## 使用 Caddy 或 Nginx 反向代理 HTTP（10080 端口）

在生产部署中，相比直接暴露 `10080` 端口或在 DNS Worker 内部监听 `10443`（HTTPS），**建议在 DNS Worker 前端部署 Caddy 或 Nginx 等反向代理**，由反向代理统一监听 `443` 端口并自动处理 TLS 证书签发与续期，再将流量转发至 `http://127.0.0.1:10080`。

> [!TIP]
> 启用反向代理后，可在 `.env` 中设置 `SERVERFULL_DISABLE_HTTPS=true` 停用内置的 10443 HTTPS 监听器，也可设置 `SERVERFULL_HOST=127.0.0.1` 将 10080 端口限制为本地回环访问。

### 方案 1：Caddy 反向代理配置 (推荐)

Caddy 自动申请和续期 Let's Encrypt / ZeroSSL 证书，并在 UDP 443 端口启用 HTTP/3 (QUIC)，同时兼容 HTTP/2。以下配置**同时支持直连与 Cloudflare Proxy + Caddy 多级代理**，无需硬编码 CDN IP 段。编辑 `/etc/caddy/Caddyfile`：

```caddy
dns.example.com {
    reverse_proxy 127.0.0.1:10080 {
        header_up X-Real-IP {remote_host}
        header_up X-Http-Version {http.request.proto}
    }
}
```

> [!WARNING]
> **切勿使用 `{remote_host}` 覆盖 `CF-Connecting-IP` 或 `X-Forwarded-For`**：当 Cloudflare 代理位于 Caddy 前端时，Caddy 看到的 `{remote_host}` 是 Cloudflare 边缘节点 IP（如 `104.22.x.x`、`172.70.x.x`）。保持不覆盖 `CF-Connecting-IP` 时，Caddy 会原样透传 Cloudflare 传入的真实客户端 IP；而客户端直连时，DNS Worker 会自动回退读取 `X-Real-IP` / `X-Forwarded-For`。

> [!NOTE]
> - **防请求头伪造建议**：若前端启用了 Cloudflare 代理，建议通过源站防火墙仅放行 Cloudflare 回源 / Cloudflare Tunnel / Authenticated Origin Pulls（或在 443 必须全网暴露且无源站防火墙时按需使用 `caddy-cloudflare-ip` 动态插件或 `trusted_proxies`）；若确定**纯直连、无任何 CDN 前置**，可在 `reverse_proxy` 内加入 `header_up -CF-Connecting-IP` 与 `header_up -True-Client-IP` 剥离客户端伪造头。
> - `header_up X-Http-Version {http.request.proto}` 会把客户端与 Caddy 之间真实的 HTTP/2 或 HTTP/3 协议版本透传给 DNS Worker，避免经过本地 `127.0.0.1:10080` 的 HTTP/1.1 回源跳时触发 RFC 8484 §5.2 的 `505 HTTP Version Not Supported`。DNS Worker 已自动信任本地回环与 RFC 1918 内网地址段（含 Docker 网桥），仅当 Caddy 位于其他公网 IP 主机时才需将该 IP 加入 `.env` 的 `TRUSTED_PROXIES`。
> - Caddy 默认会自动维护 `Host`、`X-Forwarded-Proto` 与 `X-Forwarded-For`，无需额外手动覆写。

重载 Caddy 即可生效：
```bash
sudo systemctl reload caddy
```

### 方案 2：Nginx 反向代理配置

若您使用 Nginx，可在站点配置文件（如 `/etc/nginx/sites-available/dns-worker`）中添加以下配置：

```nginx
server {
    listen 80;
    server_name dns.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name dns.example.com;

    ssl_certificate /etc/letsencrypt/live/dns.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/dns.example.com/privkey.pem;

    # DoH 与 Web 控制面板反向代理
    location / {
        proxy_pass http://127.0.0.1:10080;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Http-Version $server_protocol;

        # WebSocket 支持（管理面板实时通信）
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
```

测试并重载 Nginx：
```bash
sudo nginx -t && sudo systemctl reload nginx
```

> [!NOTE]
> **透传客户端真实 IP**：在反向代理中正确传递 `X-Real-IP` 和 `X-Forwarded-For` 请求头，确保 DNS Worker 在查询日志审计、地理位置解析与速率限制中准确识别客户端真实 IP，而非反向代理的 `127.0.0.1`。

---

## 系统维护与出厂重置

如需将系统重置为默认状态，可执行 `reset` 命令：

```bash
# 交互式重置（需要终端二次输入 yes 确认）
dns-worker reset

# 自动化/脚本强制重置（跳过确认）
dns-worker reset --force
```

该操作将会：
1. 将 `/etc/dns-worker/.env`（若当前工作目录存在 `./.env` 亦会一并处理）恢复为内置默认模板。
2. 清空 SQLite 数据库，并从第 1 项迁移起重新初始化所有空数据表。

---

## 后续步骤

- [配置 Linux systemd 后台常驻服务](/DNS-Worker/zh-cn/deployment/service/)
- [配置 Let's Encrypt TLS 证书以开启 HTTPS 与 DoT](/DNS-Worker/zh-cn/advanced/tls-certs/)
