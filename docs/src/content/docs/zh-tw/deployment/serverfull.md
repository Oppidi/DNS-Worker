---
title: 獨立伺服器 / VPS 部署指南
description: 在 Linux / macOS / Windows 物理機或 VPS 上使用 Node.js / Bun 獨立部署 DNS Worker，原生監聽 UDP 53、DoT 853、HTTP 10080 與 HTTPS 10443。
---

**DNS Worker** 可脫離 Cloudflare Workers，在 Linux、Windows 或 macOS 主機上作為 Serverfull 獨立守護程序執行，提供經典 UDP/TCP `53`、DoT `853` 與 DoH / Web 控制台（`10080` / `10443`）。

## 系統要求
- **執行時 (Node.js / Bun)**：
  - **Node.js**：`>= 22.5.0`（推薦首選，活躍 LTS 版本原生內建 `node:sqlite`）
  - **Bun**：`>= 1.4.0`（原生支援，單 Worker 預設 `--runtime auto --workers 1` 下優先選用，內建 `node:sqlite` 相容層）
- **記憶體**：最低 256MB，推薦 512MB 以上
- **埠要求**：
  - UDP/TCP 53（傳統 DNS，可選）
  - TCP 853（DoT RFC 7858，可選，需萬用字元證書；DDR 同時通告 DoQ 相容引數）
  - TCP 10080（HTTP Web 面板 & DoH）
  - TCP 10443（HTTPS Web 面板 & DoH，可選，需證書）

---

## CLI 模式 (npm，推薦)

通過 npm 獨立執行 DNS Worker 直接執行在宿主機作業系統上，具備低記憶體佔用與原生網路 I/O 能力，並自帶跨平臺系統服務管理器，可便捷完成守護程序註冊、開機自啟與配置管理。

### 1. 全域性安裝與快速啟動

通過 npm 進行全域性安裝並啟動：

```bash
# 全局安装 CLI
npm install -g dns-worker

# 生成标准默认 .env 配置文件模板
dns-worker config init

# 启动服务
dns-worker
```

或者無需全域性安裝，直接通過 `npx` 試用執行：

```bash
npx dns-worker
```

啟動成功後，通過瀏覽器訪問 `http://localhost:10080`（或伺服器 IP:10080）即可進入 Web 控制台進行初始化配置。

### 2. 常用管理命令

DNS Worker CLI 內建了常用運維管理指令：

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

### 3. 一鍵註冊為常駐後臺服務

為保證伺服器開機自啟並在崩潰時自動拉起重啟，可一鍵註冊為系統後臺常駐服務：

- **Linux (systemd)**：
  ```bash
  # 一键安装为 systemd 守护进程
  sudo dns-worker service install

  # 启动并查看状态
  sudo dns-worker service start
  sudo dns-worker service status
  ```
- **Windows (計劃任務)**：
  ```powershell
  # 以管理员身份安装计划任务服务
  dns-worker service install
  dns-worker service status
  ```

更多服務管理命令詳見 [常駐後臺服務管理](/DNS-Worker/zh-tw/deployment/service/)。

---

## 配置檔案路徑規範

DNS Worker 在獨立執行時自動維護標準持久化儲存目錄：

- **Linux**：
  - 配置目錄：`/etc/dns-worker/.env`（非 root 使用者無寫許可權時自動回退至 `~/.config/dns-worker/.env`）
  - 資料目錄：`/var/lib/dns-worker/dns_worker.sqlite`（非 root 使用者無寫許可權時自動回退至 `~/.local/share/dns-worker/dns_worker.sqlite`）
- **macOS**：
  - 配置與資料目錄：`~/Library/Application Support/DNS-Worker/`（`.env` 與 `dns_worker.sqlite`）
- **Windows**：
  - 配置與資料目錄：`%ProgramData%\DNS-Worker\`（如 `C:\ProgramData\DNS-Worker\.env`）

啟動時，DNS Worker 僅載入**唯一一個最高優先順序生效的 `.env` 檔案**（按 `--db` 同級 `.env` -> 當前工作目錄 `./.env` -> 平臺預設路徑順序匹配），並在版本升級後自動按配置塊補全缺失的新模板欄位，不會覆蓋現有配置值。您可以通過 CLI 管理配置：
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

DNS Worker 提供官方容器映象構建流程，基於 **Bun LTS** (`oven/bun:1-slim`) 輕量基底映象構建，映象體積精簡。

### Docker 執行示例

以後臺分離模式執行容器，對映埠並掛載持久化資料、配置與 TLS 證書卷：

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
> **HTTPS 自動重定向與證書目錄提示**：生產環境中不建議直接通過純 HTTP 埠訪問。當將 `fullchain.pem` 與 `privkey.pem` 直接掛載到 `/etc/ssl/dns-worker`（或若掛載整個 `/etc/letsencrypt` 目錄時，通過 `SERVERFULL_TLS_CERT_PATH` 與 `SERVERFULL_TLS_KEY_PATH` 顯式指向 `live/<domain>/` 下的檔案）後，DNS Worker 將自動啟用 443 埠的 HTTPS 服務，並將 80 埠 HTTP 請求重定向至 HTTPS（`301`/`307`）。由於 Certbot 的 `live/<domain>/privkey.pem` 通常是指向 `archive/` 的符號連結，若掛載整棵目錄請改為 `-v /etc/letsencrypt:/etc/letsencrypt:ro` 並顯式配置 `SERVERFULL_TLS_*_PATH`。

### 埠與資料卷對映規範

- **網路埠**：
  - `53:53/udp` 與 `53:53/tcp`：經典 DNS（RFC 1035）
  - `853:853/tcp`：加密 DoT（RFC 7858；DDR 同時通告 DoQ/DoT 相容引數）
  - `80:80/tcp`：HTTP Web 控制台（配置證書後自動跳轉至 HTTPS 443）
  - `443:443/tcp`：HTTPS Web 控制台與 DoH 解析介面
- **持久化資料卷**：
  - `/var/lib/dns-worker`：儲存 SQLite 資料庫檔案（`dns_worker.sqlite`）與自動持久化的 JWT 金鑰
  - `/etc/dns-worker`：掛載宿主機目錄以提供自定義 `.env` 配置檔案
  - `/etc/ssl/dns-worker`：掛載 TLS 證書鏈與私鑰（`fullchain.pem` 與 `privkey.pem`），系統啟動時自動識別並激活 HTTPS / DoT

---

## 埠與網路配置

在 `.env` 中可自由指定監聽的埠和繫結地址：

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

## 常用環境變數

除監聽埠與 TLS 證書路徑外，`.env` 還支援解析兜底、配額保留及可選演示開關等配置：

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

## 使用 Caddy 或 Nginx 反向代理 HTTP（10080 埠）

在實際生產部署中，除了直接暴露 `10080` 埠或在 DNS Worker 內部配置證書監聽 `10443`（HTTPS）外，**強烈推薦使用 Caddy 或 Nginx 等成熟的反向代理服務**置於 DNS Worker 前端。由反向代理統一監聽標準 `443` 埠並處理自動化 SSL 證書申請與續期，隨後將流量轉發至內網 `http://127.0.0.1:10080`。

> [!TIP]
> 啟用反向代理後，可在 `.env` 中設定 `SERVERFULL_DISABLE_HTTPS=true` 停用內建的 10443 HTTPS 監聽器以節省資源，亦可設定 `SERVERFULL_HOST=127.0.0.1` 僅允許本地內網訪問 10080 埠以提升安全性。

### 方案 1：Caddy 反向代理配置 (推薦首選)

Caddy 原生支援自動申請和續期 Let's Encrypt / ZeroSSL 證書，並在 UDP 443 埠開啟 HTTP/3 (QUIC) 支援，同時相容 HTTP/2。編輯 `/etc/caddy/Caddyfile`：

**場景 A：用戶端直連 Caddy（前端無 Cloudflare 等 CDN 代理）**

```caddy
dns.example.com {
    reverse_proxy 127.0.0.1:10080 {
        header_up X-Real-IP {remote_host}
        header_up -CF-Connecting-IP
        header_up -True-Client-IP
        header_up X-Http-Version {http.request.proto}
    }
}
```

**場景 B：Cloudflare Proxy（小黃雲）+ Caddy 多級代理**

```caddy
{
    servers {
        trusted_proxies static 173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22 2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32
        client_ip_headers CF-Connecting-IP X-Forwarded-For
    }
}

dns.example.com {
    reverse_proxy 127.0.0.1:10080 {
        header_up X-Real-IP {client_ip}
        header_up CF-Connecting-IP {client_ip}
        header_up X-Http-Version {http.request.proto}
    }
}
```

> [!WARNING]
> **開啟 Cloudflare 代理時切勿用 `{remote_host}` 覆寫標頭**：當 Cloudflare 位於 Caddy 前端時，Caddy 看到的 `{remote_host}` 是 Cloudflare 邊緣節點 IP（如 `104.22.x.x`、`172.70.x.x`、`162.158.x.x`），而非真實用戶端。切勿在 Caddyfile 中設定 `header_up CF-Connecting-IP {remote_host}` 或 `header_up X-Forwarded-For {remote_host}`，否則會覆寫 Cloudflare 傳入的真實 `CF-Connecting-IP`，導致日誌與統計全部記錄成 Cloudflare 節點 IP。Caddy 預設即會自動維護 `Host`、`X-Forwarded-Proto` 與 `X-Forwarded-For`。

> [!NOTE]
> - `header_up X-Http-Version {http.request.proto}` 會把用戶端與 Caddy 之間真實的 HTTP/2 或 HTTP/3 協議版本透傳給 DNS Worker，避免經過本地 `127.0.0.1:10080` 的 HTTP/1.1 回源跳時觸發 RFC 8484 §5.2 的 `505 HTTP Version Not Supported`。DNS Worker 已自動信任本地回環與 RFC 1918 內網位址段（含 Docker 網橋），僅當 Caddy 位於其他公網 IP 主機時才需將該 IP 加入 `.env` 的 `TRUSTED_PROXIES`。
> - 場景 A 透過 `header_up -CF-Connecting-IP` 與 `-True-Client-IP` 剝離用戶端偽造標頭；場景 B 透過 Caddy 的 `trusted_proxies` 校驗僅信任來自 Cloudflare 節點 IP 的 `CF-Connecting-IP` 解析出 `{client_ip}`（直連存取時自動回退為 `{remote_host}`），兼顧多級透傳與防偽造。

過載 Caddy 即可生效：
```bash
sudo systemctl reload caddy
```

### 方案 2：Nginx 反向代理配置

若您使用 Nginx，可在站點配置檔案（如 `/etc/nginx/sites-available/dns-worker`）中新增以下配置：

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

測試並重載 Nginx：
```bash
sudo nginx -t && sudo systemctl reload nginx
```

> [!NOTE]
> **透傳客戶端真實 IP**：務必在反向代理中正確傳遞 `X-Real-IP` 和 `X-Forwarded-For` 請求頭，確保 DNS Worker 在查詢日誌審計、地理位置解析及速率限制中能夠精準識別客戶端真實 IP，而非反向代理的 `127.0.0.1`。

---

## 系統維護與出廠重置

若需要將系統完全重置為初始狀態，可使用 `reset` 命令：

```bash
# 交互式重置（需要终端二次输入 yes 确认）
dns-worker reset

# 自动化/脚本强制重置（跳过确认）
dns-worker reset --force
```

該操作將會：
1. 將 `/etc/dns-worker/.env`（若當前工作目錄存在 `./.env` 亦會一併處理）恢復為內建預設模板。
2. 清空 SQLite 資料庫，並從第 1 項遷移起重新初始化所有空資料表。

---

## 後續步驟

- [配置 Linux systemd 後臺常駐服務](/DNS-Worker/zh-tw/deployment/service/)
- [配置 Let's Encrypt TLS 證書以開啟 HTTPS 與 DoT](/DNS-Worker/zh-tw/advanced/tls-certs/)
