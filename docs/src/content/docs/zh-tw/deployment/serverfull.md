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

通過 npm 部署 DNS Worker 直接執行在宿主機作業系統上，記憶體佔用低並支援原生網路 I/O；內建的跨平台服務管理器提供守護程序註冊、開機自啟與配置管理功能。

### 1. 全域安裝與快速啟動

通過 npm 進行全域安裝並啟動：

```bash
# 全域安裝 CLI（系統目錄報 EACCES 時加 sudo）
npm install -g dns-worker

# 產生標準預設 .env 設定檔範本（Linux 下寫入 /etc/dns-worker/.env）
sudo dns-worker config init

# 啟動服務（Linux/macOS 需 sudo 繫結 53/853 特權埠；Windows 使用管理員終端）
sudo dns-worker
```

或者無需全域安裝，直接通過 `npx` 試用執行：

```bash
npx dns-worker
```

啟動成功後，通過瀏覽器訪問 `http://localhost:10080`（或伺服器 IP:10080）即可進入 Web 控制台進行初始化配置。

### 2. 常用管理命令

DNS Worker CLI 內建了常用運維管理指令：

```bash
# 檢視服務執行時狀態與資料庫健康度
dns-worker status

# 檢視、初始化、編輯器開啟或補全同步設定檔
dns-worker config show
dns-worker config init
dns-worker config edit
dns-worker config sync

# 檢視目前活躍的 ECH 金鑰配置與外層 SNI 網域
dns-worker ech

# 選擇執行時引擎或多 Worker 併發程序數
dns-worker --runtime auto --workers 2

# 恢復預設 .env 配置並清空資料庫（出廠重置）
dns-worker reset
```

### 3. 註冊為常駐後臺服務

為保證開機自啟並在崩潰後自動重啟，可將其註冊為系統後臺服務：

- **Linux (systemd)**：
  ```bash
  # 安裝為 systemd 守護程序
  sudo dns-worker service install

  # 啟動並檢視狀態
  sudo dns-worker service start
  sudo dns-worker service status
  ```
- **Windows (計劃任務)**：
  ```powershell
  # 以系統管理員身分安裝排程工作服務
  dns-worker service install
  dns-worker service status
  ```

更多服務管理命令詳見 [常駐後臺服務管理](/DNS-Worker/zh-tw/deployment/service/)。

---

## 配置檔案路徑規範

DNS Worker 在獨立執行時自動維護標準持久化儲存目錄：

- **Linux**：
  - 配置目錄：`/etc/dns-worker/.env`（非 root 使用者無寫入權限時自動回退至 `~/.config/dns-worker/.env`）
  - 資料目錄：`/var/lib/dns-worker/dns_worker.sqlite`（非 root 使用者無寫入權限時自動回退至 `~/.local/share/dns-worker/dns_worker.sqlite`）
- **macOS**：
  - 配置與資料目錄：`~/Library/Application Support/DNS-Worker/`（`.env` 與 `dns_worker.sqlite`）
- **Windows**：
  - 配置與資料目錄：`%ProgramData%\DNS-Worker\`（如 `C:\ProgramData\DNS-Worker\.env`）

啟動時，DNS Worker 僅載入**唯一一個最高優先順序生效的 `.env` 檔案**（按 `--db` 同級 `.env` -> 當前工作目錄 `./.env` -> 平台預設路徑順序匹配），並在版本升級後自動按配置塊補全缺失的新範本欄位，不會覆蓋現有配置值。您可以通過 CLI 管理配置：
```bash
# 檢視目前生效的配置路徑與 Loaded Config Files 摘要
dns-worker config show

# 使用系統預設編輯器（$VISUAL / $EDITOR / nano / vi / notepad）開啟生效設定檔
dns-worker config edit

# 手動補全缺失配置區塊，或使用 --dry-run 預覽待追加項
dns-worker config sync --dry-run

# 產生標準預設 .env 範本
dns-worker config init
```

---

## 容器化部署 (Docker，Beta)

DNS Worker 提供基於 **Bun LTS** (`oven/bun:1-slim`) 基礎映像的官方容器建置流程。

### Docker 執行示例

以後臺分離模式執行容器，映射埠並掛載持久化資料、配置與 TLS 證書卷：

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

### 埠與資料卷映射規範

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

在 `.env` 中指定監聽埠與綁定地址：

```ini
# 綁定主機位址（預設 0.0.0.0 監聽所有介面，或設為 127.0.0.1 僅限本地存取）
SERVERFULL_HOST=0.0.0.0

# 連接埠配置
SERVERFULL_UDP_PORT=53
SERVERFULL_DOT_PORT=853
SERVERFULL_HTTP_PORT=10080
SERVERFULL_HTTPS_PORT=10443

# 是否停用特定服務
SERVERFULL_DISABLE_HTTPS=false
```

---

## 常用環境變數

除監聽埠與 TLS 證書路徑外，`.env` 還支援解析兜底、配額保留及可選演示開關等配置：

```ini
# 未綁定接入點（profile_id = null）或緊急降級時使用的兜底上游解析器
FAIL_OPEN_UPSTREAM=tls://no-ads-malware-typo.freedns.controld.com

# 配額、保留策略與記憶體 DNS 快取上限
MAX_PROFILES_PER_USER=10
MAX_ACCESS_POINTS_PER_PROFILE=100
MAX_LOG_RETENTION_DAYS=360
DNS_CACHE_SIZE=20000

# 演示模式開關（環境變數名須保持全大寫）
# 開啟後頁首切換為演示狀態標籤、遮蔽真實網路遙測、統一替換網域為 DEMO_DOMAIN，
# 並自動填充多裝置接入點、規則、外部列表、示例日誌以及全時間視窗統計資料。
DEMO_MODE=false
DEMO_DOMAIN=dns.worker.domain
```

---

## 使用 Caddy 或 Nginx 反向代理 HTTP（10080 埠）

在生產部署中，相比直接暴露 `10080` 埠或在 DNS Worker 內部監聽 `10443`（HTTPS），**建議在 DNS Worker 前端部署 Caddy 或 Nginx 等反向代理**，由反向代理統一監聽 `443` 埠並自動處理 TLS 證書簽發與續期，再將流量轉發至 `http://127.0.0.1:10080`。

> [!TIP]
> 啟用反向代理後，可在 `.env` 中設定 `SERVERFULL_DISABLE_HTTPS=true` 停用內建的 10443 HTTPS 監聽器，亦可設定 `SERVERFULL_HOST=127.0.0.1` 將 10080 埠限制為本地回環存取。

### 方案 1：Caddy 反向代理配置 (推薦)

Caddy 自動申請和續期 Let's Encrypt / ZeroSSL 證書，並在 UDP 443 埠啟用 HTTP/3 (QUIC)，同時相容 HTTP/2。以下配置**同時支援直連與 Cloudflare Proxy + Caddy 多級代理**，無需硬編碼 CDN IP 段。編輯 `/etc/caddy/Caddyfile`：

```caddy
dns.example.com {
    reverse_proxy 127.0.0.1:10080 {
        header_up X-Real-IP {remote_host}
        header_up X-Http-Version {http.request.proto}
    }
}
```

> [!WARNING]
> **切勿使用 `{remote_host}` 覆寫 `CF-Connecting-IP` 或 `X-Forwarded-For`**：當 Cloudflare 代理位於 Caddy 前端時，Caddy 看到的 `{remote_host}` 是 Cloudflare 邊緣節點 IP（如 `104.22.x.x`、`172.70.x.x`）。保持不覆寫 `CF-Connecting-IP` 時，Caddy 會原樣透傳 Cloudflare 傳入的真實用戶端 IP；而用戶端直連時，DNS Worker 會自動回退讀取 `X-Real-IP` / `X-Forwarded-For`。

> [!NOTE]
> - **防標頭偽造建議**：若前端啟用了 Cloudflare 代理，建議透過源站防火牆僅放行 Cloudflare 回源 / Cloudflare Tunnel / Authenticated Origin Pulls（或在 443 必須全網暴露且無源站防火牆時按需使用 `caddy-cloudflare-ip` 動態外掛或 `trusted_proxies`）；若確定**純直連、無任何 CDN 前置**，可在 `reverse_proxy` 內加入 `header_up -CF-Connecting-IP` 與 `header_up -True-Client-IP` 剝離用戶端偽造標頭。
> - `header_up X-Http-Version {http.request.proto}` 會把用戶端與 Caddy 之間真實的 HTTP/2 或 HTTP/3 協議版本透傳給 DNS Worker，避免經過本地 `127.0.0.1:10080` 的 HTTP/1.1 回源跳時觸發 RFC 8484 §5.2 的 `505 HTTP Version Not Supported`。DNS Worker 已自動信任本地回環與 RFC 1918 內網位址段（含 Docker 網橋），僅當 Caddy 位於其他公網 IP 主機時才需將該 IP 加入 `.env` 的 `TRUSTED_PROXIES`。
> - Caddy 預設會自動維護 `Host`、`X-Forwarded-Proto` 與 `X-Forwarded-For`，無需額外手動覆寫。

重載 Caddy 即可生效：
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

    # DoH 與 Web 控制面板反向代理
    location / {
        proxy_pass http://127.0.0.1:10080;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Http-Version $server_protocol;

        # WebSocket 支援（管理面板即時通訊）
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
> **透傳客戶端真實 IP**：在反向代理中正確傳遞 `X-Real-IP` 和 `X-Forwarded-For` 請求頭，確保 DNS Worker 在查詢日誌審計、地理位置解析與速率限制中準確識別客戶端真實 IP，而非反向代理的 `127.0.0.1`。

---

## 系統維護與出廠重置

如需將系統重置為預設狀態，可執行 `reset` 命令：

```bash
# 互動式重置（需要終端再次輸入 yes 確認）
dns-worker reset

# 自動化/腳本強制重置（跳過確認）
dns-worker reset --force
```

該操作將會：
1. 將 `/etc/dns-worker/.env`（若當前工作目錄存在 `./.env` 亦會一併處理）恢復為內建預設模板。
2. 清空 SQLite 資料庫，並從第 1 項遷移起重新初始化所有空資料表。

---

## 後續步驟

- [配置 Linux systemd 後臺常駐服務](/DNS-Worker/zh-tw/deployment/service/)
- [配置 Let's Encrypt TLS 證書以開啟 HTTPS 與 DoT](/DNS-Worker/zh-tw/advanced/tls-certs/)
