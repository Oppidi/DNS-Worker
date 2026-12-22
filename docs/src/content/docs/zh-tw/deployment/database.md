---
title: 資料庫部署指南與引擎選型
description: 說明 DNS Worker 支援的三種資料庫儲存模式（Cloudflare D1、Turso / libSQL、本地檔案 SQLite）的架構特性、配置方法與適用場景。
---

DNS Worker 採用統一的資料抽象層設計，支援 **三種資料庫儲存引擎**，覆蓋 Cloudflare 邊緣節點、自建 VPS 及混合多節點部署場景。

```mermaid
flowchart TD
    DAL["DNS Worker 資料存取層 (DAL)"]
    D1["Cloudflare D1<br/>(Serverless 預設)"]
    TURSO["Turso / libSQL<br/>(全平台多端共享)"]
    SQLITE["本地檔案 SQLite<br/>(Serverfull 預設)"]

    DAL --> D1
    DAL --> TURSO
    DAL --> SQLITE
```

---

## 1. 三種儲存模式特性對比

| 維度 / 模式 | 模式一：Cloudflare D1 | 模式二：Turso / libSQL | 模式三：本地檔案 SQLite |
|---|---|---|---|
| **環境變數標識** | `DATABASE_SERVICE="D1"` | `DATABASE_SERVICE="Turso"` | `DATABASE_SERVICE="File"` |
| **首選執行環境** | Cloudflare Workers 邊緣 | **全平台通用**（Workers + VPS） | Linux / VPS / Docker / Windows |
| **儲存介質** | 全球邊緣託管分散式 SQLite | libSQL 雲原生叢集 / 自建 sqld | 本地物理 NVMe / SSD 磁碟 |
| **網路協議** | Cloudflare 內部上下文繫結 | HTTPS / WebSocket (Hrana 協議) | 本地 VFS 檔案 I/O (`node:sqlite`) |
| **多節點資料同步** | Cloudflare 託管內部複製 | **強即時一致**（所有 Worker 與 VPS 共享同一庫） | 獨立單機（單節點獨佔） |
| **外部網路請求** | 無（記憶體級繫結） | 有（發起 outbound HTTPS 查詢） | 無（零網路請求） |
| **結構自動遷移** | 需執行 `wrangler d1 migrations` | **啟動/請求時自動冪等應用** | **啟動時自動冪等建表升級** |
| **運維複雜度** | 低（託管服務） | 低（託管雲資料庫） | 低（無外部服務依賴） |

---

## 2. 模式一：Cloudflare D1 分散式資料庫

Cloudflare D1 是 Cloudflare Workers 原生整合的無伺服器分散式 SQL 資料庫，基於 SQLite 引擎構建，具有與 Worker 同機房就近讀取的特性。

### 適用場景
* 完全基於 Cloudflare 基礎設施部署 Serverless DoH 服務；
* 無需基礎設施維護的託管部署；
* 單一 Cloudflare 帳號下的標準化部署。

### 部署與配置步驟

#### 1. 建立 D1 資料庫
在終端執行 Wrangler CLI（或登入 Cloudflare 網頁控制台建立）：
```bash
# 建立生產資料庫
npx wrangler d1 create dns_worker_db
```
命令執行完畢後，控制台將輸出資料庫名稱與唯一的 `database_id`（UUID 格式）。

#### 2. 配置 `wrangler.toml`
在專案根目錄的 `wrangler.toml` 中配置 D1 繫結：
```toml
[[d1_databases]]
binding = "DB"
database_name = "dns_worker_db"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
migrations_dir = "migrations"
```

#### 3. 執行資料庫遷移

:::note[執行遷移要求]
首次部署時必須執行資料遷移以初始化使用者、配置、規則與日誌資料表。
:::

```bash
# 本地開發測試環境初始化
npm run db:migrate:dev

# 生產遠端 Cloudflare D1 初始化
npm run db:migrate:prod
```

#### 4. 環境變數設定（可選）
在 Cloudflare Workers 中，若未配置 `DATABASE_SERVICE`，系統預設回退為 `D1`。您亦可顯式在 `wrangler.toml` 中指定：
```toml
[vars]
DATABASE_SERVICE = "D1"
```

---

## 3. 模式二：Turso / libSQL 雲原生資料庫

Turso 是基於開源 **libSQL**（SQLite 分支）構建的分散式資料庫，透過 Hrana 協議提供 HTTP/WebSocket 查詢介面。

### 跨節點混合多活統一儲存
同時部署 **Cloudflare Workers 邊緣節點** 與 **自建 VPS (Serverfull) 節點** 時：
* D1 僅能被 Cloudflare Worker 存取，無法直接接入物理 VPS；
* 本地 SQLite 檔案侷限於單個 VPS 磁碟，無法跨伺服器或邊緣節點共享；
* **Turso 可統一跨執行時資料層**：歐洲 VPS、亞太 VPS 與 Cloudflare Workers 均指向同一 Turso 資料庫，實現**統一帳號、同步自定義攔截規則、統一接入點配額與集中化查詢日誌**。

### 部署與配置步驟

#### 1. 註冊並建立 Turso 資料庫
1. 安裝 Turso CLI：
   ```bash
   curl -sSfL https://get.tur.so/install.sh | bash
   ```
2. 登入並建立資料庫實例：
   ```bash
   turso auth login
   turso db create dns-worker-db
   ```
3. 檢視資料庫訪問 URL：
   ```bash
   turso db show dns-worker-db --url
   # 輸出格式類似: libsql://dns-worker-db-yourorg.turso.io
   ```
4. 建立長久訪問憑據 Token：
   ```bash
   turso db tokens create dns-worker-db
   # 輸出一串長 JWT 格式字串
   ```

#### 2. 在 Cloudflare Workers 中接入 Turso
在 `wrangler.toml` 中配置資料庫型別與連線地址：
```toml
[vars]
DATABASE_SERVICE = "Turso"
TURSO_DATABASE_URL = "https://dns-worker-db-yourorg.turso.io"
```

:::note[無需關聯 D1 資料庫]
當 `DATABASE_SERVICE = "Turso"` 時，`wrangler.toml` 中的 `[[d1_databases]]` 配置塊**非必需**，可註解或刪除，避免未開通 D1 的 Cloudflare 帳號在部署時出現靜態資料庫校驗失敗。本地與生產遷移腳本（`npm run db:migrate:dev` / `npm run db:migrate:prod`）會自動檢測並跳過 D1 流程。
:::

將 Auth Token 注入為加密金鑰：
```bash
npx wrangler secret put TURSO_AUTH_TOKEN
# 貼上剛剛產生的 Token
```

#### 3. 在獨立伺服器 / VPS (Serverfull) 中接入 Turso
在配置檔案 `/etc/dns-worker/.env` 或啟動目錄 `.env` 中加入：
```ini
DATABASE_SERVICE=Turso
TURSO_DATABASE_URL=libsql://dns-worker-db-yourorg.turso.io
TURSO_AUTH_TOKEN=eyJhbGciOiJFZERTQTEw...your_token
```

通過 CLI 或系統服務啟停即可生效：
```bash
sudo systemctl restart dns-worker
# 或前景直接執行
dns-worker
```

:::tip[自動資料遷移與單一事實來源 (SSOT)]
專案以 `migrations/*.sql` 作為唯一的資料庫表結構事實來源（SSOT）。在獨立主機（Node.js / VPS）環境下，遷移引擎動態讀取磁碟上的 SQL 遷移腳本；在 Cloudflare Workers 邊緣環境下，建置與開發腳本將 SQL 編譯為內嵌遷移模組。VPS 啟動或邊緣節點首次處理請求時，系統均自動檢測並冪等應用最新表結構升級。
:::

#### 4. 私有化部署自建 sqld 方案
若不希望使用 Turso 官方雲服務，您可以在內網或自備伺服器直接執行官方開源映像 `tursodatabase/sqld`：
```bash
docker run -d \
  --name sqld \
  -p 8080:8080 \
  -v /data/sqld:/var/lib/sqld \
  -e SQLD_AUTH_JWT_KEY="your_public_key" \
  tursodatabase/sqld:latest
```
此時將 `TURSO_DATABASE_URL` 設為 `http://your-sqld-host:8080` 即可在私有網路內獨立執行。

---

## 4. 模式三：本地物理檔案 SQLite 資料庫

面向需要本地資料自主、不依賴雲端外部 API 的單機部署場景，DNS Worker 提供基於宿主環境的本地 SQLite 儲存引擎。

### 架構特性
* **本地 SQLite 引擎**：呼叫 Node.js 標準庫模組 `node:sqlite`（Node.js >= 22.5 或 Bun >= 1.4 內建支援）；
* **WAL 磁碟 I/O**：預設配置 `PRAGMA journal_mode = WAL;` 與 `PRAGMA synchronous = NORMAL;`，支援併發讀寫與崩潰恢復；
* **本地隔離**：DNS 查詢日誌與帳戶憑據儲存在本地單個 `.sqlite` 檔案中，離線環境仍可執行。

### 預設持久化路徑
* **Linux / systemd**：`/var/lib/dns-worker/dns_worker.sqlite`
* **Windows**：`C:\ProgramData\DNS-Worker\dns_worker.sqlite`

### 部署與配置步驟

#### 1. 標準環境配置（`.env`）
在 `/etc/dns-worker/.env` 中配置：
```ini
DATABASE_SERVICE=File

# 可選：自訂資料檔案路徑（預設為 /var/lib/dns-worker/dns_worker.sqlite）
SERVERFULL_DB_PATH=/var/lib/dns-worker/dns_worker.sqlite
```

#### 2. Docker 容器持久化掛載
使用 Docker 執行獨立節點時，務必將資料庫持久化目錄掛載至宿主機（容器映像預設通過 `SERVERFULL_HTTP_PORT=80` 與 `SERVERFULL_HTTPS_PORT=443` 監聽 80 / 443，如需改用 10080 / 10443 可通過 `-e` 覆蓋）：
```bash
docker run -d \
  --name dns-worker \
  --restart unless-stopped \
  -p 53:53/udp \
  -p 53:53/tcp \
  -p 853:853/tcp \
  -p 80:80/tcp \
  -p 443:443/tcp \
  -v /var/lib/dns-worker:/var/lib/dns-worker \
  -v /etc/dns-worker:/etc/dns-worker \
  hugokoo/dns-worker:latest
```

#### 3. 資料備份與災難恢復
可透過線上熱備份或停機複製備份本地 SQLite 檔案：
```bash
# 線上安全熱備份（使用 sqlite3 命令列）
sqlite3 /var/lib/dns-worker/dns_worker.sqlite ".backup /backup/dns_worker_$(date +%Y%m%d).sqlite"

# 或在停機維護時複製檔案（需同時包含 -wal 與 -shm 檔案，或執行 checkpoint）
cp /var/lib/dns-worker/dns_worker.sqlite /backup/
```

---

## 5. 引擎解析優先順序與智慧推斷機制

DNS Worker 在啟動時通過 `getDatabaseService(env, isServerfull)` 函式解析當前生效的資料庫引擎：

1. **顯式優先順序最高**：若環境變數或命令列引數指定了 `DATABASE_SERVICE`（如 `D1`、`Turso`、`File`，大小寫不敏感），系統將強制採用指定引擎；
2. **憑據智慧推斷**：若未顯式指定 `DATABASE_SERVICE`，但檢測到同時配置了非空的 `TURSO_DATABASE_URL` 與 `TURSO_AUTH_TOKEN`，系統將**自動啟用 Turso 模式**；
3. **平台預設保底**：
   * Cloudflare Workers 環境預設回退為 `D1`；
   * 獨立伺服器 Serverfull (Node.js/Bun/Docker) 環境預設回退為 `File`。

---

## 6. 常見問題排查與注意事項

:::caution[平台相容性限制]
* **`DATABASE_SERVICE="File"` 無法在 Cloudflare Workers 下使用**：Cloudflare Workers 是無物理持久磁碟的無伺服器邊緣沙箱，若在 Workers 下誤設為 `File`，系統將拋出明確的錯誤提示；
* **`DATABASE_SERVICE="D1"` 無法在獨立 VPS (Serverfull) 下使用**：D1 為 Cloudflare 專屬託管服務，VPS 獨立模式請選用 `File` 或 `Turso`。
:::

### 1. Turso 連線超時或協議報錯
* **URL 協議字首**：DNS Worker 會自動規範化 `libsql://` 與 `https://` 協議頭。如果您在 Workers 模式下遇到網路握手異常，請優先將 URL 字首寫為標準的 `https://...`。
* **Auth Token 過期**：使用 `turso db tokens create` 時可指定有效時長，若遇到 `401 Unauthorized` 錯誤，請重新生成 Token 並更新環境配置。

### 2. Linux 本地檔案權限錯誤 (EACCES / Permission Denied)
* 服務預設執行在標準非 root 使用者環境。請確保資料目錄權限正確：
  ```bash
  sudo mkdir -p /var/lib/dns-worker
  sudo chown -R $USER:$USER /var/lib/dns-worker
  sudo chmod 755 /var/lib/dns-worker
  ```

### 3. 檢視當前服務啟用的資料庫狀態
在 VPS 終端執行以下命令查看當前資料庫狀態與檔案大小：
```bash
dns-worker status
```
控制台將輸出當前連線的資料庫服務型別（`File`、`Turso`）、連線路徑或已連線記錄條數。
