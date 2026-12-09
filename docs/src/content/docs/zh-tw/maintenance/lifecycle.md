---
title: 資料留存、維護任務與生命週期
description: 查詢日誌保留上限、30 天不活躍賬號自動清理機制、批次寫入最佳化與維護環境變數手冊。
sidebar:
  order: 1
---

為了在可追溯審計、使用者隱私保護與長期儲存效能之間取得最佳平衡，DNS Worker 內建了全自動的生命週期管理引擎。本文件闡述日誌保留上限策略、後臺整理維護與相關環境變數。

---

## 1. 查詢日誌保留策略與隱私合規

### 最大保留硬性上限 (`MAX_LOG_RETENTION_DAYS`)
查詢日誌的保留天數受管理員設定的 `MAX_LOG_RETENTION_DAYS` 上限約束（Serverless D1 預設 **30 天**，Serverfull 模式預設 **360 天**）。
- **隱私最小化原則**：DNS 解析記錄涉及高度敏感的個人行為軌跡，通過靈活可控的留存上限平衡審計合規與個人隱私。
- **資料庫效能保障**：將日誌控制在合理體量，可確保 SQLite 索引常駐記憶體，防止隨著使用時間推移導致解析延遲劣變或空間耗盡。

### 30 天無解析活動自動清理
為了避免長期閒置的廢棄接入點持續佔用寶貴的磁碟與資料庫空間：
- 若某個賬號在 **連續 30 天** 內未產生任何 DNS 解析流量，其歷史查詢日誌將被自動清空。
- **配置完整保留**：賬號主體資訊、自定義黑白名單、接入點金鑰及各類個性化設定完全保留，僅清理歷史日誌流水。

---

## 2. 後臺自動化維護任務

DNS Worker 定期執行週期性資料庫整理：

```mermaid
flowchart TD
    subgraph Maintenance["周期性定时运维阶段"]
        direction TB
        M1["1. 清理超出设定保留天数的历史日志"]
        M2["2. 检索并清理连续 30 天不活跃账号的历史日志"]
        M3["3. 作废并清理过期的 Web 登录 Session 与 Refresh 凭据"]
        M4["4. 定期执行 WAL 检查点 (PASSIVE, 10 分钟) 与 PRAGMA optimize (6 小时)"]
        M1 --> M2 --> M3 --> M4
    end
```

- **Cloudflare Workers 模式**：通過 Cloudflare Cron Triggers（`scheduled(event, env, ctx)` 入口）定時觸發。
- **獨立伺服器模式 (Serverfull Node.js / Bun)**：由程序內建的 60 秒非重疊定時排程器常駐觸發（`VACUUM INTO` 僅在捕獲資料庫快照時執行）。

---

## 3. 日誌批處理緩衝器

若每產生一次 DNS 解析就同步執行一次資料庫 `INSERT`，在併發場景下會顯著增加事務鎖競爭。DNS Worker 採用了記憶體佇列批次提交機制：

- 解析完成的日誌先推入記憶體緩衝佇列。
- 由內部常量控制批次刷盤時機：積壓條數達到 `MAX_BATCH_SIZE = 40` 行或距離上次重新整理超過 `FLUSH_INTERVAL_MS = 10` 秒時，單次事務批次寫入資料庫。
- 記憶體佇列設有容量上限，防止流量突增導致記憶體持續增長。

---

---

## 4. 維護與配額差異對比：Serverless 與 Serverfull

由於 Cloudflare D1 資料庫具有嚴格的儲存容量（免費版 500 MB）與每日寫入額度限制（100,000 次），而 Serverfull 模式基於本地物理硬碟/SSD 執行，兩者的日誌保留上限與刪除配額經過了針對性的差異化調優：

| 維護引數 | Serverless (`wrangler.toml`) | Serverfull (`.env.serverfull`) | 差異原因與配額考量 |
| :--- | :--- | :--- | :--- |
| **管理員最長保留** (`MAX_LOG_RETENTION_DAYS`) | **30 天** | **360 天** | 保護邊緣 D1 免受儲存耗盡；在 Serverfull 模式下支援完整年度審計。 |
| **管理員預設保留** (`DEFAULT_LOG_RETENTION_DAYS`) | **7 天** | **180 天** | 物理磁碟擁有充裕儲存，預設提供更長審計週期。 |
| **普通使用者最長保留** (`NORMAL_USER_MAX_LOG_RETENTION_DAYS`) | **7 天** | **30 天** | 限制多租戶場景下普通成員日誌對總容量的消耗。 |
| **普通使用者預設保留** (`NORMAL_USER_DEFAULT_LOG_RETENTION_DAYS`) | **1 天** | **7 天** | 最小化多使用者共享環境的初始資料沉澱。 |
| **單配置日誌行配額** (`MAX_LOGS_PER_PROFILE`) | **500,000 行** | **5,000,000 行** | 環境與配額架構中的預留上限引數（寫入路徑暫未啟用硬攔截熔斷）。 |
| **單次批次清理上限** (`LOG_CLEANUP_BATCH_LIMIT`) | `1000` 行/輪 | `1000` 行/輪 | 避免 Cron 定時清理單次耗時過長觸發執行超時。 |
| **每日清理最大刪除配額** (`LOG_CLEANUP_DAILY_BUDGET`) | `20,000` 行/天 | `20,000` 行/天 | 預留 80% 寫入預算給正常業務，不耗盡 D1 免費額度。 |
| **賬號閒置廢棄閾值** (`INACTIVITY_THRESHOLD_DAYS`) | `180` 天 | `180` 天 | 判定長期廢棄休眠賬號的期限（基於連續無解析活動時間判定）。 |
| **閒置日誌自動清空** (`INACTIVE_LOG_PURGE_DAYS`) | **30 天** | **30 天** | 連續 30 天無解析流量即清空歷史日誌釋放資源，配置完整保留。 |

---

## 5. 維護環境變數參考手冊

### 留存與儲存配額變數

#### `MAX_LOG_RETENTION_DAYS` 與 `DEFAULT_LOG_RETENTION_DAYS`
- **支援模式**：Serverless 與 Serverfull
- **預設配置**：
  - `wrangler.toml`：上限 `30` 天，預設 `7` 天
  - `.env.serverfull`：上限 `360` 天，預設 `180` 天
- **說明**：超級管理員配置方案的日誌最長留存天數與預設配置週期。

#### `NORMAL_USER_MAX_LOG_RETENTION_DAYS` 與 `NORMAL_USER_DEFAULT_LOG_RETENTION_DAYS`
- **支援模式**：Serverless 與 Serverfull
- **預設配置**：
  - `wrangler.toml`：上限 `7` 天，預設 `1` 天
  - `.env.serverfull`：上限 `30` 天，預設 `7` 天
- **說明**：針對受限普通使用者的日誌留存週期與配額。

#### `MAX_LOGS_PER_PROFILE`
- **支援模式**：Serverless 與 Serverfull
- **預設值**：Serverless 為 `500000`（50 萬行），Serverfull 為 `5000000`（500 萬行）。
- **說明**：配置與模式定義中的單配置日誌行預算引數；當前版本日誌寫入鏈路尚未將其作為即時丟棄熔斷條件。

---

### 定時任務與會話生命週期變數

#### `LOG_CLEANUP_BATCH_LIMIT` 與 `LOG_CLEANUP_DAILY_BUDGET`
- **預設值**：單批次 `1000` 行，每日上限 `20000` 行
- **說明**：精確調控定時維護任務的刪除吞吐量，確保平穩執行在底層資料庫事務配額安全線內。

#### `INACTIVITY_THRESHOLD_DAYS`
- **支援模式**：Serverless 與 Serverfull
- **預設配置**：`180` 天
- **說明**：普通使用者賬號長期廢棄休眠判定閾值。系統定時任務根據**解析活動記錄**（`last_active_at`，若無解析流量則參考賬號建立時間 `created_at`）進行評估，連續超出該期限無任何 DNS 解析流量的非管理員賬號將被判定為廢棄並自動級聯清理。

#### `INACTIVE_LOG_PURGE_DAYS`
- **支援模式**：Serverless 與 Serverfull
- **預設配置**：`30` 天
- **說明**：閒置賬號歷史日誌自動清空閾值。連續超過該期限無任何 DNS 解析流量的普通使用者，其名下配置的歷史查詢日誌和小時預聚合資料將被自動清空以釋放儲存資源；**接入點配置、自定義黑白名單、接入點金鑰及各類設定完整保留**。

#### `DEFAULT_SESSION_EXPIRATION_MINUTES` 與 `OPTIONAL_SESSION_EXPIRATION_DAYS`
- **預設值**：預設登入態 `1440` 分鐘（24 小時），勾選“保持登入”為 `7` 天
- **說明**：Web 儀表盤操作會話有效期。

#### `ACCESS_TOKEN_EXPIRATION_MINUTES`
- **預設值**：`wrangler.toml` 與 `.env.serverfull` 中配置為 `1` 分鐘（未配置時程式碼內回退值為 `10` 分鐘）；Refresh Token Rotation（RTR）在 `src/api/auth/session.ts` 內建固定 `15` 秒併發容錯視窗。
- **說明**：用於控制短期 Access Token 生命週期，配合內建 RTR 容錯視窗避免瀏覽器多標籤頁併發重新整理時誤登出。

#### SQLite 引擎固定引數 *(Serverfull 內建)*
- **固定配置**：`PRAGMA journal_mode = WAL;` 與 `PRAGMA synchronous = NORMAL;`（直接固化在 `src/serverfull/db.ts`，非環境變數控制）。
- **說明**：Serverfull 本地 SQLite 引擎的預設併發讀寫與持久化設定。

---

## 6. 每千次 DNS 請求資料庫讀寫行數預估對照表

下表預估了在常見配置與執行場景下，**每處理 1,000 次 DNS 請求**（含後臺每小時聚合與隔離快取效應）所產生的資料庫**讀取行數**與**寫入行數**（基於 `logs` 無二級索引、聚簇主鍵及每小時 Cron 統一聚合架構）。

> **不同資料庫引擎的計費差異說明：**
> - **Cloudflare D1 / Serverfull SQLite** 原生支援 `WITHOUT ROWID`，因此 `logs` 表僅寫 1 棵聚簇 B-Tree（**每條日誌計 1 行寫入**），`kem_keys` 計 **3 行/個金鑰**（聚簇主鍵 + 2 個索引）。
> - **TursoDB (Limbo)** 目前在遷移時會降級為標準 rowid 表（自動剝離 `WITHOUT ROWID`），每行會同時寫入 rowid 表與主鍵索引（**每條 `logs` 計 2 行寫入**，**每個 `kem_keys` 計 4 行寫入**）。

| 使用場景（以每 1,000 次 DNS 請求計） | 讀取行數（L1/L2 快取熱命中） | 讀取行數（冷啟動 / 含小時 Cron 聚合） | 寫入行數（D1 / Serverfull SQLite） | 寫入行數（TursoDB / Limbo） | 主要開銷構成說明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **未啟用 E2EE（明文全量記錄）** | **~0 – 50** | **~1,200 – 6,000** | **~1,020 – 1,150** | **~2,020 – 2,150** | 每條請求寫 1 條 `logs`，每小時 Cron 掃描當小時日誌統一寫入 `hourly_rollups`（`action`/`client`/`dest`/`domain`/`isp`）。 |
| **啟用 E2EE（`ML-KEM-1024`，全量記錄）** | **~0 – 60** | **~1,050 – 3,000** | **~1,005 – 1,090** | **~2,005 – 2,090** | `logs` 載荷端到端加密；Cron 僅彙總明文 `action` 桶，跳過冗餘加密 rollup。額外僅在**每個活躍隔離 / `E2EE_DEK_TTL_SEC`（預設 4 小時）寫入 1 次二進位 `BLOB` `kem_keys`**（約 3–4 行/個）。 |
| **開啟跳過放行日誌（`skip_log_on_pass`，按 ~35–40% 攔截率）** | **~0 – 50** | **~450 – 2,200** | **~350 – 450** | **~700 – 850** | 常規 `PASS` 查詢直接跳過 `logs` 與 `hourly_rollups`；可與明文或 E2EE 組合使用（若啟用 E2EE 另計少量 `kem_keys`）。 |
| **零日誌模式（`log_retention_days = 0`）** | **~0 – 50** | **~0 – 500** | **~1 – 3** | **~2 – 5** | 完全跳過 `logs`、`hourly_rollups` 與 `kem_keys` 寫入，僅保留每小時節流 1 次的 `users.last_active_at` 活躍度更新。 |

### 計費與容量評估要點

- **Serverless E2EE 隔離複用度**：為保證零知識前向安全，服務端 DEK 僅儲存在 Isolate 記憶體中（由環境變數 `E2EE_DEK_TTL_SEC` 控制，預設 4 小時）。在流量連續、Isolate 複用率高或 Serverfull 模式下，每個視窗往往僅生成 **1 個二進位 `BLOB` `kem_key`（3–4 行）**；若請求分散在多個邊緣節點冷啟動中，會按冷啟動次數生成對應數量的 `kem_keys`。
- **日誌過期刪除的延遲寫入**：當歷史日誌超過 `log_retention_days` 時，定時任務 `LogRetentionModel.cleanupGlobal()` 會按 `LOG_CLEANUP_DAILY_BUDGET`（預設每日上限 `20,000` 行）分批清理，每條到期日誌最終還會產生 **1–2 行刪除寫入**。
- **月度額度快速估算**：以 Turso Free 每月 `10M` 寫入配額為例，若每天約 `100,000` 次 DNS 請求且全量開啟日誌與 E2EE，日均寫入約 `~205K 行/天`（月計 `~6.15M`），可穩定支撐完整一個月；若同時啟用 `skip_log_on_pass`，日均寫入可進一步降至約 `~75K 行/天`（月計 `~2.25M`）。
