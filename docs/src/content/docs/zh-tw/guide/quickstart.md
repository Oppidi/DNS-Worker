---
title: 快速上手
description: 部署並執行 DNS Worker 的兩種方式：透過 Wrangler CLI 初始化 Cloudflare Workers + D1 邊緣實例，或使用 npm/bun 安裝 dns-worker CLI 啟動本地獨立服務（UDP/TCP 埠 53 與 Web 管理埠 10080）。
---

**DNS Worker** 提供兩種部署路徑：**Cloudflare Workers 無伺服器邊緣模式**（面向免主機運維的 DoH 接入）以及 **Serverfull 獨立伺服器模式**（面向需要本地 UDP/TCP 53 埠或 Android 原生 DoT 853 的自建主機）。

| 部署方式 | 前置條件 | 核心命令 | 預設服務入口 |
| :--- | :--- | :--- | :--- |
| **Cloudflare Workers** | Cloudflare 帳號、Node.js、`wrangler` | `npm run db:setup && npx wrangler secret put JWT_SECRET && npm run deploy` | `https://<worker>.workers.dev` |
| **Serverfull (CLI)** | `Node.js >= 22.5` 或 `Bun >= 1.4` | `npm install -g dns-worker && sudo dns-worker config init && sudo dns-worker` | `http://localhost:10080` · `127.0.0.1:53` |

---

## 方案 1：部署至 Cloudflare Workers（Serverless 邊緣模式 / 推薦）

免去宿主機作業系統與守護程序維護，依託 Cloudflare 全球邊緣網路執行 DoH 與 Web 控制台。

### 1. 克隆倉庫並安裝依賴
```bash
git clone https://github.com/Oppidi/DNS-Worker.git
cd DNS-Worker
npm install
```

### 2. 建立 Cloudflare D1 資料庫並更新 `wrangler.toml`
```bash
# 登入 Cloudflare 帳號
npx wrangler login

# 建立 D1 資料庫
npm run db:setup
```
將控制台輸出的 `database_id` 替換填入專案根目錄 `wrangler.toml` 的 `[[d1_databases]]` 示例 ID 處：
```toml
[[d1_databases]]
binding = "DB"
database_name = "dns_worker_db"
database_id = "填寫您的_database_id"
```

### 3. 配置 `JWT_SECRET` 並部署
未配置 `JWT_SECRET` 時將無法註冊或登入控制台（建議至少 32 位隨機字元）：
```bash
# 1. 將 JWT 工作階段簽章金鑰寫入 Worker Secrets
npx wrangler secret put JWT_SECRET

# 2. 編譯 Web 控制台、執行雲端 D1 遷移並部署 Worker
npm run deploy
```

> **提示**：`npm run deploy` 依序執行 `npm run build && npm run db:migrate:prod && wrangler deploy`；若資料庫已遷移完成，可使用 `npm run deploy:skipdb` 跳過遷移步驟。

部署完成後，控制面板與 DoH 解析終端可透過 `https://<您的Worker名>.workers.dev`（或繫結的自訂域名）存取。

---

## 方案 2：獨立伺服器 / VPS 部署（Serverfull Node.js / Bun 模式）

若需要內網路由器透過 UDP/TCP 53 解析，或使用 Android 原生私密 DNS（DoT 853 埠；在 Linux/macOS 下寫入 `/etc/dns-worker/.env` 及繫結 `53`/`853` 特權埠需 `sudo`，Windows 請以管理員終端執行）：

```bash
# 1. 全域安裝 CLI（支援 npm 或 bun；系統目錄報 EACCES 時加 sudo）
npm install -g dns-worker
# 或使用 bun: bun install -g dns-worker

# 2. 初始化持久化資料目錄與預設環境變數
sudo dns-worker config init

# 3. 選填：使用系統預設編輯器修改目前生效的 .env 配置
sudo dns-worker config edit

# 4. 啟動 DNS Worker 守護服務（執行於 Node.js >= 22.5 或 Bun >= 1.4）
sudo dns-worker
```

啟動後可訪問本地管理面板 `http://localhost:10080` 及經典 UDP/TCP DNS `127.0.0.1:53`。

### 註冊為常駐背景服務（推薦）
如需開機自啟並在背景持續執行，可使用內建服務管理命令：

```bash
# 安裝並啟動背景服務（Linux systemd 自動啟用開機自啟並授予 53/853 埠 CAP_NET_BIND_SERVICE 權限；
# Windows 請在系統管理員終端執行 `dns-worker service install`，建立 SYSTEM /sc onstart 排程工作）
sudo dns-worker service install

# 常用管理命令
sudo dns-worker service enable | disable | start | stop | restart | status | logs | uninstall
```

詳見 [常駐背景服務管理](/DNS-Worker/zh-tw/deployment/service/) 與 [獨立伺服器 / VPS 部署指南](/DNS-Worker/zh-tw/deployment/serverfull/)。

---

## 下一步

- [瀏覽架構選型與雙引擎對比](/DNS-Worker/zh-tw/deployment/matrix/)
- [深入瞭解 Cloudflare Workers 邊緣模式](/DNS-Worker/zh-tw/deployment/cloudflare/)
- [管理接入點、繫結 Profile 與配置各平台客戶端](/DNS-Worker/zh-tw/networking/endpoints/)
- [獨立伺服器 TLS 證書申請與配置](/DNS-Worker/zh-tw/advanced/tls-certs/)
