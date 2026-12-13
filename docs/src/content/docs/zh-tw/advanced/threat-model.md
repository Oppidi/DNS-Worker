---
title: 威脅模型與信任邊界
description: DNS Worker 系統級威脅模型文件，定義信任邊界、安全主體、核心資產、攻擊面與強制安全不變量。
sidebar:
  order: 6
---

import { Aside } from '@astrojs/starlight/components';

本章節闡述 **DNS Worker** 的系統級 **威脅模型（Threat Model）**（與倉庫根目錄結構化基線 [THREAT-MODEL.md](https://github.com/Oppidi/DNS-Worker/blob/main/THREAT-MODEL.md) 保持同步），明確界定互動主體、信任邊界劃分、受保護的核心資產以及後端強制執行的安全不變量。

<Aside type="note">
部分部署前提（例如實例是否經 Cloudflare Edge 代理暴露於公網、或置於自建反向代理之後）取決於實際維運拓撲，部署者應結合自身環境核對邊界假設。
</Aside>

---

## 1. 信任邊界架構

```mermaid
flowchart LR
    subgraph Untrusted ["非信任域"]
        P1["P1 匿名公網用戶端"]
        P2["P2 DNS 接入點用戶端 (DoH / DoH3 / DoT / UDP:53)"]
        P6["P6 外部上游 DNS 與過濾清單來源站"]
    end

    subgraph Proxy ["代理跳點（受條件約束信任）"]
        P5["P5 Cloudflare Edge / 受信任反向代理<br/>(isTrustedProxySocket + TRUSTED_PROXIES)"]
    end

    subgraph Core ["DNS Worker 後端可信計算基"]
        S1["S1 路由、DoH 與經典 DNS 入口"]
        S2["S2 身分驗證、RTR 工作階段、通行金鑰與 TOTP"]
        S3["S3 多租戶原則、RBAC 與端到端加密"]
        S4["S4 DNS 解析管線、QUIC/H2 連線池與 SSRF 防護"]
        S5["S5 Serverfull 常駐程式、CLI 與資料庫快照"]
    end

    subgraph Storage ["狀態與金鑰儲存"]
        DB["D1 / SQLite / Turso (日誌、規則、信封加密 MFA)"]
        SECRETS["環境變數 / Secrets (JWT_SECRET, KEK_vN, TLS 私鑰)"]
    end

    P1 --> P5
    P2 --> P5
    P5 --> S1
    P1 --> S1
    P2 --> S1
    S1 --> S2
    S1 --> S3
    S1 --> S4
    S4 -->|"SSRF 與 DNS 重繫結校驗"| P6
    S2 --> DB
    S3 --> DB
    S5 --> DB
    S2 --> SECRETS
    S3 --> SECRETS
```

---

## 2. 安全主體與權限邊界

| 編號 | 主體 | 可控輸入 | 信任範圍 |
| :--- | :--- | :--- | :--- |
| **P1** | **匿名公網用戶端** | HTTP 請求、標頭、查詢參數、DoH/DNS 封包、登入與復原酬載 | **完全不信任** |
| **P2** | **Access Point 用戶端** | DNS 查詢封包、EDNS/ECS 欄位、攜帶存取權杖的 DoH 請求或 DoT SNI | 僅限在其繫結設定檔（Profile）下執行 DNS 解析 |
| **P3** | **已驗證一般使用者** | 自有設定檔、接入點、過濾規則、自訂清單、E2EE 公鑰、個人 MFA 設定 | 僅限存取 `profile.owner_id === user.id` 歸屬資源 |
| **P4** | **已驗證管理員** | 使用者生命週期、邀請碼、全域設定、規則分發、SQLite 快照管理 | 系統控制面管理權限（仍受 `RBAC.canAccessProfile` 限制，不可越權檢視他人業務設定與日誌） |
| **P5** | **受信任反向代理 / CF Edge** | `CF-Connecting-IP`、`X-Forwarded-For`、`X-Forwarded-Proto` | 僅當底層 Socket 對端 IP 通過 `isTrustedProxySocket()` 校驗時，採信代理轉發來源與協定 |
| **P6** | **上游 DNS 與外部清單來源** | HTTP 狀態碼/標頭/重新導向（`MAX_REDIRECTS = 5`）、清單文字內容、DNS 回應封包 | **不信任**外部輸入，須受 SSRF 攔截、位元組上限及 TLS/PQC 原則約束 |

---

## 3. 核心保護資產

1. **A1 身分憑證與簽章金鑰**：`JWT_SECRET`、`KEK_v<N>` 信封主金鑰、工作階段與重新整理權杖、密碼摘要、TOTP 金鑰與復原助記詞、WebAuthn 憑證。
2. **A2 多租戶原則隔離與過濾完整性**：各使用者的 Profile 設定、過濾規則、Access Point 金鑰與解析攔截結果。
3. **A3 查詢日誌隱私與零知識 E2EE**：後量子 `ML-KEM-1024` 封裝密文、用戶端 IP 中繼資料與網域查詢歷史。
4. **A4 內網邊界與 Serverfull 主機安全**：防 SSRF 的 VPC/迴圈內網服務、本機 SQLite 快照檔案、TLS 私鑰及系統服務定義檔。
5. **A5 解析可用性**：在異常畸形 DNS 封包或超大訂閱清單情境下的持續可用性及 `FAIL_OPEN_UPSTREAM` 應急回退能力。

---

## 4. 攻擊面與強制安全不變量

| 攻擊面 | 涵蓋模組 | 核心安全不變量 |
| :--- | :--- | :--- |
| **S1 Web、DoH 與經典 DNS 入口** | `src/router/`、`src/api/doh.ts`、`src/serverfull/{udp,tcp,dot,http}.ts` | 僅受信任代理 Socket 可提供轉發 IP 與協定標頭（`isTrustedProxySocket`）；全部 HTTP 回應強制附加 CSP 與 `X-Frame-Options: DENY`（`applySecurityHeaders`）；啟用 `FORCE_PQC=true` 時拒絕明文監聽及非 ML-KEM 交握。 |
| **S2 驗證、工作階段、MFA 與復原** | `src/api/auth/`、`src/lib/{auth,jwt,preauth,session,totp,middleware}.ts`、`src/lib/webauthn/`、`src/api/account/security/` | 非公開 `/api/*` 介面強制校驗有效且未鎖定的 JWT 與 CSRF 雙重送出權杖（`handleApiRouter`）；WebSocket 票據與快照下載憑證具備短期、單次及身分繫結約束；復原助記詞採用 128-bit BIP39 熵加鹽摘要與校驗和，預驗證與權杖輪替具備原子鎖防護。 |
| **S3 多租戶原則、日誌、E2EE 與管理面** | `src/api/profiles/`、`src/api/accessPoints.ts`、`src/api/account/`、`src/lib/rbac.ts`、`src/utils/envelope.ts`、`src/lib/crypto/` | 嚴格校驗所有權（`RBAC.canAccessProfile` 要求 `owner_id === user.id`，越權統一回傳 404），`/api/admin/*` 強制校驗 `RBAC.isAdmin`；MFA 欄位採用 HKDF-SHA256 + AES-256-GCM 配合 `${userId}:...` AAD 繫結加密；日誌 E2EE 強制 1,568 位元組 `ML-KEM-1024` 公鑰並在入佇列前清除敏感明文（`logBatcher.ts`）。 |
| **S4 DNS 解析管線與清單同步** | `src/pipeline/`、`src/utils/{http2Client,http3Client,validator,listFetcher,tlsConfig}.ts`、`src/utils/sync/` | 所有出站上游連線與訂閱清單擷取必須經 `safeNodeDnsLookup` / `isSafeUrlWithDnsCheck` 即時解析並封鎖迴圈、私網、ULA、鏈路本機與 CGNAT 位址，防止 SSRF 與 DNS 重繫結；限制重新導向跳數（`MAX_REDIRECTS = 5`）與規則/位元組上限。 |
| **S5 Serverfull 常駐程式、CLI 與快照** | `src/serverfull/`、`src/lib/turso/` | 快照管理與下載嚴格校驗檔名防路徑穿越，並要求管理員 JWT 與活躍工作階段；子程序呼叫與服務組態產生嚴防路徑與指令注入。 |

---

## 5. 重點稽核關注目標

對核心後端（`src/`）開展程式碼安全稽核時，優先排查以下風險類別：

* **W1 租戶隔離與管理面越權**：跨租戶讀寫他人的 Profile、日誌、規則、Access Point 或繞過 `/api/admin/*` 管理員鑑權。
* **W2 驗證與工作階段狀態機缺陷**：預驗證鎖、TOTP/Passkey 二次驗證、Refresh Token Rotation（RTR）、PIN 逾時鎖定或 CSRF 校驗繞過。
* **W3 出站與主機邊界突破**：DoH/DoH3/DoT 上游或清單擷取中的 SSRF/DNS 重繫結、快照路徑穿越及 SQL/指令拼接風險。
* **W4 密碼學降級與明文外洩**：E2EE 敏感欄位清除遺漏、AAD/HKDF 繫結缺失，或違背 `FORCE_PQC=true` 原則的靜默明文回退。
* **W5 單一請求資源耗盡（DoS）**：畸形 DNS 封包或異常 HTTP 輸入觸發的單一請求崩潰與記憶體膨脹。
