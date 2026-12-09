---
title: 本地優先架構 (Local-First OPFS)
description: DNS Worker 瀏覽器端 WebAssembly SQLite 與 Origin Private File System (OPFS) 本地日誌儲存、增量同步及本地多維查詢機制說明。
---

**DNS Worker** 在 Web 控制台中採用基於 **WebAssembly SQLite（`sqlite.worker.ts`）+ Origin Private File System（OPFS）** 的本地優先（Local-First）查詢架構，將高頻日誌檢索與統計聚合從服務端資料庫遷移至瀏覽器本地 Worker 中執行，避免每次篩選與圖表切換都請求遠端 D1 / Turso。

## 傳統雲端查詢與本地優先對比

| 維度 | 傳統雲端 SQL 直查 | DNS Worker 本地優先架構 (WASM + OPFS) |
| :--- | :--- | :--- |
| **查詢執行位置** | 每次篩選/翻頁均向雲端發請求 | 瀏覽器專屬後臺 SQLite Web Worker 本地執行 |
| **持久儲存介質** | 僅遠端資料庫 | 瀏覽器私有高效能檔案系統 **OPFS** 本地副本 |
| **過濾響應延遲** | 依賴網路 RTT 與遠端行掃描 | **瀏覽器本地 SQL 查詢**（同步完成後無需網路往返） |
| **資料庫讀取消耗** | 每次互動均消耗 D1 / Turso 行讀取配額 | 僅增量拉取新增日誌，大幅降低服務端行讀取次數 |

## 核心工作機制

1. **Web Worker 執行緒隔離**：SQLite WASM（`sqlite.worker.ts`）執行在獨立後臺 Worker 執行緒中，掃描與聚合多維日誌資料不會阻塞主執行緒 UI 渲染。
2. **OPFS 持久化與 E2EE 零明文落盤模式**：未開啟 E2EE 時，同步拉取的記錄寫入瀏覽器的 Origin Private File System（OPFS），重新整理時可直接複用歷史資料集；當開啟後量子 E2EE 後，Worker 會清除已有 OPFS 資料庫檔案並強制切換為**純記憶體瞬態 SQLite（volatile in-memory）**，確保解密明文永不落盤，並在鎖定、閒置逾時或離開頁面（`pagehide`）時自動清空本地記憶體與快取。
3. **增量游標同步與獨立解密 Worker**：控制台通過 `syncLogFetcher.ts` 僅按游標增量拉取新增日誌；對於啟用了後量子 E2EE 的賬戶，密文會由獨立的密碼學 Web Worker（`e2eeCrypto.worker.ts`，經 `logDecryption.ts` 排程）在瀏覽器內解密，服務端全程不接觸私鑰與明文。

## 常見問題

### 清除瀏覽器快取是否會丟失 DNS 查詢日誌？
不會。服務端資料庫（Cloudflare D1、Turso 或 Serverfull SQLite）始終儲存保留期限內的持久化記錄；清理瀏覽器 OPFS 後，重新登入控制台即可按留存週期重新增量同步。
