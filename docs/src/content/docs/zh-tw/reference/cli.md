---
title: CLI 命令手冊
description: dns-worker 命令列參考手冊，涵蓋前臺守護程序引數（UDP 53、DoT 853、HTTP 10080、HTTPS 10443）、status 診斷、config 配置管理、reset 出廠重置與 service 後臺服務管理。
---

**DNS Worker CLI（`dns-worker`）** 用於獨立部署模式下啟動解析服務、管理 `/etc/dns-worker/.env` 配置、執行執行狀態診斷與註冊系統級後臺服務。通過 `npm install -g dns-worker`（或 `bun install -g dns-worker`）安裝後即可使用；配置優先順序遵循 **命令列引數 > 環境變數 / `.env` > 內建預設值**。

| 命令 | 用途 | 常用場景 |
| :--- | :--- | :--- |
| `dns-worker [options]` | 在前臺啟動 DNS / HTTP / DoT 服務 | 除錯驗證或容器前臺入口 |
| `dns-worker status` | 檢查埠監聽、證書與 SQLite 連通性 | 排查 UDP/TCP 53 / DoT 853 啟動異常 |
| `dns-worker ech [options]` | 檢視 ECH 配置、外層 SNI 與 DNS RR 記錄 | 驗證 ECH / DDR 通告引數 |
| `dns-worker config <subcommand>` | 檢視、編輯、同步、初始化或匯出 `.env` | 管理 Serverfull 配置檔案 |
| `dns-worker reset [--force\|-y]` | 恢復預設配置並重建空資料庫 | 重置環境或指令碼化測試初始化 |
| `sudo dns-worker service <action>` | 管理 Linux `systemd` / Windows 計劃任務 | 生產環境守護程序與開機自啟 |
| `dns-worker help` | 輸出完整命令列引數與環境變數幫助選單 | 速查 CLI 選項與說明 |

## 主守護程序

```bash
dns-worker [options]
```

在前臺直接啟動服務。命令列引數擁有最高優先順序，可覆蓋 `.env` 配置：

### 網路監聽與協議引數
- `-h, --host <address>`：監聽繫結地址（預設：`0.0.0.0`）
- `-p, --port, --http-port <number>`：HTTP 控制面板與 DoH 埠（預設：`10080`）
- `--https-port <number>`：HTTPS 控制面板與 DoH 埠（預設：`10443`）
- `--disable-https`：停用內建 HTTPS 服務
- `--dns-port <number>`：傳統 UDP 與 TCP DNS 埠（預設：`53`）
- `--dot-port <number>`：加密 DoT 埠（預設：`853`）
- `--dot-domain <domain>`：DoT 與 HTTPS 對外基準域名（如 `dns.example.com`）
- `--disable-udp`：停用傳統 UDP DNS 服務
- `--disable-tcp`：停用傳統 TCP DNS 服務
- `--disable-dot`：停用 DoT 服務
- `--ech-enabled <boolean>`：啟用或停用 ECH 通告（`true`/`false`，預設：`true`）
- `--ech-config <base64>`：自定義 Base64 編碼的 `ECHConfigList`
- `--ech-fronting-domain <domain>`：ECH 外層 SNI 掩護域名（預設：`cloudflare-ech.com`）
- `--min-http-version <ver>`：DoH 最低允許 HTTP 版本（`1.0`、`1.1`、`2`、`3`，預設：`1.1`）

### 資料庫、快取與執行時引數
- `--database-service, --db-service <D1|Turso|File>`：指定資料庫引擎（Serverfull 預設：`File`，Serverless 預設：`D1`）
- `--db <path>`：自定義 SQLite 資料庫檔案路徑
- `--turso-url <url>`：Turso / libSQL 連線 URL（如 `libsql://your-db.turso.io`）
- `--turso-token <token>`：Turso 訪問認證 Token
- `--default-profile <key>`：傳統 UDP/TCP 查詢的預設 Profile Key 或接入點 Token
- `-w, --workers <count|auto>`：多程序併發數（預設：`1`，`auto` 按 CPU 核心數啟動）
- `--dns-cache-size <number>`：記憶體 DNS 快取容量（預設：`20000`）
- `--runtime <auto|node|bun>`：指定執行引擎（預設：`auto`，單 Worker 下優先選用 Bun >= `1.4.0` 並自動回退 Node.js）

### 工具、重置與服務管理引數
- `-s, --status`：輸出執行狀態與資料庫健康度檢查
- `-f, --force, -y, --yes`：覆蓋 `config init` 現有檔案或跳過 `reset` 互動式確認
- `--dry-run`：搭配 `config sync` 預覽待補全欄位而不寫入磁碟
- `-u, --user <username>`：服務執行系統使用者
- `-v, --version`：輸出當前版本號
- `--help`：顯示幫助選單

*（另通過 npm 全域性安裝時，包安裝鉤子會內部呼叫 `dns-worker postinstall`。）*

---

## 狀態與 ECH 診斷：`status` / `ech`

```bash
dns-worker status
dns-worker ech [--ech-fronting-domain <domain>]
```

檢查網路埠監聽情況、TLS 證書有效性、SQLite 資料庫連通性以及當前合成的 RFC 9460 ECH 配置。

---

## 配置管理：`config`

```bash
# 檢視當前啟用的配置路徑與 Loaded Config Files 摘要
dns-worker config show

# 使用系統預設編輯器（$VISUAL / $EDITOR / nano / vi / notepad）開啟當前生效的 .env
dns-worker config edit [path]

# 升級版本後按配置塊補全 .env 中缺失的環境變數（支援 --dry-run 預覽）
dns-worker config sync [path] [--dry-run]

# 輸出當前生效的 .env 檔案絕對路徑
dns-worker config path

# 在標準目錄（或指定 [path]）生成預設 .env 模板（加 --force 覆蓋現有檔案）
dns-worker config init [path] [--force]

# 輸出內建配置模板原始內容
dns-worker config template
```

---

## 恢復出廠重置：`reset`

```bash
# 互動式重置（包含二次確認提示）
dns-worker reset

# 自動化/指令碼強制重置（跳過確認提示）
dns-worker reset --force
# 或
dns-worker reset -y
```

將系統恢復至初始安裝狀態：
- **恢復預設配置**：將標準路徑下的 `.env` 配置檔案覆蓋為內建預設模板。
- **清空資料庫**：刪除 SQLite 資料庫檔案（`*.sqlite`、`*-wal`、`*-shm`）。
- **重新執行遷移**：從第 1 項遷移起重新執行全部資料庫 Schema 遷移，生成空資料庫。
- **二次確認**：互動模式下要求輸入 `yes`（或 `y`）確認，防止生產環境誤操作導致資料丟失。

---

## 後臺服務管理：`service`

```bash
# 安裝系統服務 (可選 --user <username>)
sudo dns-worker service install [--user <username>]

# 控制服務啟停與重啟
sudo dns-worker service start
sudo dns-worker service stop
sudo dns-worker service restart

# 開啟 / 關閉開機自啟
sudo dns-worker service enable
sudo dns-worker service disable

# 即時狀態與日誌監控
sudo dns-worker service status
sudo dns-worker service logs

# 解除安裝系統服務
sudo dns-worker service uninstall
```
