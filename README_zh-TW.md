<div align="center">
  <img src="https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/web/src/assets/dns_worker_cat_eye_logo-256.webp" alt="DNS Worker Logo" width="128">
  <h1>DNS Worker</h1>
  <p>隱私優先 Protective DNS 解析器 & DoH / DoT 伺服端 & 廣告攔截器</p>
  <p>保護您的網際網路第一跳</p>
  <p align="center">
    <a href="README.md">English</a> | <a href="README_zh-CN.md">中文 (简体)</a> | 中文 (正體)
  </p>

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](LICENSE)
[![npm: dns-worker](https://img.shields.io/npm/v/dns-worker.svg?logo=npm&color=CB3837)](https://www.npmjs.com/dns-worker)
[![Docker: hugokoo/dns-worker](https://img.shields.io/badge/docker-hugokoo%2Fdns--worker-2496ED.svg?logo=docker)](https://hub.docker.com/r/hugokoo/dns-worker)
[![Platform: Cloudflare Workers](https://img.shields.io/badge/Platform-Cloudflare%20Workers-orange.svg)](https://workers.cloudflare.com/)
[![Runtime: Node.js / Bun](https://img.shields.io/badge/Runtime-Node.js%20%7C%20Bun-green.svg)](https://nodejs.org/)
[![Database: D1 | Turso | File](https://img.shields.io/badge/Database-D1%20%7C%20Turso%20%7C%20File-blue.svg)](https://oppidi.github.io/DNS-Worker/deployment/database/)
[![Security: NIST FIPS 203 PQC](https://img.shields.io/badge/Security-NIST%20FIPS%20203%20PQC-purple.svg)](https://csrc.nist.gov/pubs/fips/203/final)
[![Docs: Astro Starlight](https://img.shields.io/badge/Docs-Astro%20Starlight-blueviolet.svg)](https://oppidi.github.io/DNS-Worker/)
[![Protocols: UDP 53 · DoT / DoQ · DoH (H2/H3)](https://img.shields.io/badge/Protocols-UDP%2053%20%7C%20DoT%20%2F%20DoQ%20%7C%20DoH%20(H2%2FH3)-brightgreen.svg)](https://oppidi.github.io/DNS-Worker/deployment/matrix/)

</div>

---

## 📖 序

**DNS Worker** 是一套專為隱私、安全與效能而生的 Protective DNS 解析系統，原生支援廣告與惡意網域名稱攔截，支援**雙引擎架構**：

- **☁️ 邊緣模式 (Serverless)**：運作在 Cloudflare 全球 300+ 城市邊緣節點，配合 D1 資料庫享受零維護的高可用 DoH 服務（全面相容 HTTP/2 與 HTTP/3）。
- **🖥️ 獨立伺服器模式 (Serverfull)**：脫離 Cloudflare，運作在自有 VPS 或家用伺服器（Linux/Windows/macOS），原生支援經典 **UDP 53**、**DoT 853**（相容 DoQ 並支援 TLS SNI 路由，原生適配 Android 私有 DNS）與本地 SQLite；

> 📚 **使用者文件**  
> 👉 [**https://oppidi.github.io/DNS-Worker/**](https://oppidi.github.io/DNS-Worker/)

### 快速上手

#### Cloudflare Workers 一鍵部署
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Oppidi/DNS-Worker)

#### 獨立主機極速運行 (npm)
```bash
# 1. 全域安裝（系統目錄報 EACCES 時加 sudo）
npm install -g dns-worker

# 2. 初始化系統配置（/etc/dns-worker/.env）並啟動
#    Linux/macOS：使用 sudo 以寫入 /etc/dns-worker 並繫結 53/853 特權埠
#    Windows：使用管理員終端執行（無需 sudo）
sudo dns-worker config init
sudo dns-worker
# 存取主控台: http://localhost:10080

# 註冊背景系統服務並啟用開機自啟：
#   Linux (systemd)：sudo dns-worker service install   （自動啟用開機自啟，並授予 53/853 埠 CAP_NET_BIND_SERVICE 權限）
#   Windows（系統管理員終端）：dns-worker service install  （建立 SYSTEM /sc onstart 開機排程工作並立即啟動）
# 開機自啟開關與日常管理：
#   sudo dns-worker service enable | disable | start | stop | restart | status | logs | uninstall
```

> **執行環境需求與 Bun 自動啟用條件：** 需 **Node.js `>= 22.5.0`** 或 **Bun `>= 1.4.0`**（依賴內建 `node:sqlite`）。預設模式（`--runtime auto`）下，若 `PATH` 中存在 `bun` 指令且版本 `>= 1.4.0`，且未明確開啟多程序叢集（`-w`/`--workers > 1`），Serverfull 會自動以 `bun` 指令切換執行；若 `PATH` 中未找到 `bun`、版本 `< 1.4.0` 或啟動失敗，將自動無縫回退至 `node`。亦可透過 `--runtime node|bun|auto` 或環境變數 `DNS_WORKER_RUNTIME` 手動指定。

#### 容器化一鍵部署 (Docker，Beta)
```bash
# 背景啟動並直接對應 443 埠與 TLS 憑證（建議透過 443 存取；滿足憑證時 80 埠自動重新導向至 HTTPS）
docker run -d \
  --name dns-worker \
  --restart unless-stopped \
  -p 53:53/udp \
  -p 853:853/tcp \
  -p 80:80/tcp \
  -p 443:443/tcp \
  -v dns_worker_data:/var/lib/dns-worker \
  -v dns_worker_config:/etc/dns-worker \
  -v /etc/letsencrypt:/etc/ssl/dns-worker:ro \
  hugokoo/dns-worker:latest

# 存取主控台: https://your-domain-or-ip (設定憑證後，80 埠自動跳轉 HTTPS)
```

### 核心功能
- 🛡️ **分層混合防護與廣告攔截**：原生相容 AdGuard Home 語法（`@@` 白名單例外雜湊表、`$dnsrewrite` 重寫、正規表示式池）、雙態前綴布隆過濾器毫秒級精準命中、百萬級外部規則庫、自定義規則可選子域名匹配、單清單獨立同步與平滑防併發時延。
- ⚡ **全棧協定**：UDP 53、DoT 853 (相容 DoQ RFC 9250)、DoH (相容 HTTP/2 與 HTTP/3)、ECH 與 DDR (RFC 9460)。
- 🔀 **策略設定與接入點（Access Point）解耦設計**：支援按場景建立獨立 DNS 策略設定與使用者級裝置端點憑證（**Access Points**），無需修改客戶端設定即可隨時動態切換或解綁接入點所綁定的策略設定（未綁定策略設定的接入點自動回退至 `FAIL_OPEN` 上游直連，保障不斷網），兼顧策略複用、裝置級識別與獨立統計。
- 🗄️ **多資料庫自由切換**：支援 `D1`、`Turso`、`File` 多種資料庫後端（透過 `DATABASE_SERVICE` 一鍵無縫切換），破解原生 D1 免費層用量限制。
- 🔧 **ECS / TTL / ECH 覆寫**：支援依策略設定覆寫 EDNS Client Subnet（`ECS`）、回應 `TTL`（放行、攔截與重新導向記錄）以及 `HTTPS`（`SVCB`）記錄的 Best-Effort `ECH` 注入與覆寫。
- 🛡️ **後量子零知識 E2EE**：CNSA 2.0 / NIST FIPS 203 **ML-KEM-1024** 格密碼學 + 硬體通行金鑰（Passkey / WebAuthn）。
- 🔐 **符合 NIST SP 800-63B-4 (AAL2)**：Web 主控台身分認證與會話管理符合 [NIST SP 800-63B-4 (AAL2)](https://oppidi.github.io/DNS-Worker/zh-tw/advanced/compliance/) 標準，支援抗釣魚 **Passkey（WebAuthn/FIDO2）** 身分認證、防重放 TOTP、一次性恢復金鑰、RTR 權杖輪換及會話絕對上限。
- 🚀 **本地優先 (Local-First)**：瀏覽器端 WebAssembly SQLite + OPFS，0ms 瞬間日誌查詢與統計分析。

---

## 🔎 預覽

| 分析統計 | 解析目的地 |
|:---:|:---:|
| ![統計分析](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-stats.webp) | ![解析目的地](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-stats_dest.webp) |

| 多接入點與端點設定 | 多平台接入引導 |
|:---:|:---:|
| ![多接入點](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-endpoints.webp) | ![接入引導](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-setup.webp) |

| 規則設定 | 外部攔截列表 |
|:---:|:---:|
| ![規則設定](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-rules.webp) | ![過濾列表](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-filter.webp) |

| 解析日誌 | 日誌詳情檢視 |
|:---:|:---:|
| ![解析日誌](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-log.webp) | ![日誌詳情](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-log_detail.webp) |

| 行動端統計 | 行動端日誌 |
|:---:|:---:|
| ![行動端統計](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-mobile_stats.webp) | ![行動端日誌](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-mobile_log.webp) |

> 💡 更多功能展示與端點設定，請部署後存取 Web 主控台或參閱 [官方文件](https://oppidi.github.io/DNS-Worker/)。

---

## 💪 動力

DNS Worker 的誕生與演進得益於現代開源生態的卓越基礎設施與密碼學成果：

- **運算與執行環境**：[Node.js](https://nodejs.org/)（原生內建 `node:sqlite`）/ [Bun](https://bun.sh/) (>= 1.4.0) 與 [Cloudflare Workers](https://workers.cloudflare.com/) + [D1 Database](https://developers.cloudflare.com/d1/) / [Turso](https://turso.tech/) (libSQL)
- **使用者介面**：[React](https://github.com/facebook/react)、[Blueprint](https://github.com/palantir/blueprint) 與 [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss)
- **文件體系**：[Astro](https://astro.build/) & [Starlight](https://starlight.astro.build/)（極速靜態文件驅動）
- **密碼學與資料儲存**：[NIST FIPS 203](https://csrc.nist.gov/pubs/fips/203/final) (ML-KEM-1024) 與 [wa-sqlite](https://github.com/rhashimoto/wa-sqlite) (WASM + OPFS 本地優先驅動)

---

## 📄 開源授權

本專案採用 [AGPL-3.0](LICENSE) 開源授權。

<div align="center">
  <br>
  <b>如果 DNS Worker 對您有所幫助，請考慮給它一個 ⭐</b>
</div>
