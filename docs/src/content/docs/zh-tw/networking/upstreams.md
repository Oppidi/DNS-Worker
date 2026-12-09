---
title: 上游解析與網路架構
description: 遞迴上游解析引擎、ECH 隱私混淆、GeoIP 分流機制與完整網路環境變數配置參考。
sidebar:
  order: 2
---

DNS Worker 作為客戶端與根遞迴解析器之間的智慧防護樞紐。本文件詳細剖析上游轉發流程、加密客戶端 Hello (ECH) 隱私加固、GeoIP 智慧路由以及相關網路環境變數。

---

## 1. 上游解析引擎與協議支援

DNS Worker 支援高併發的多協議遞迴查詢轉發：

```mermaid
flowchart TD
    CLIENT["客户端设备"]
    
    subgraph Engine["DNS Worker 解析引擎"]
        direction TB
        E1["域名规则评估与本地黑白名单匹配"]
        E2["缓存与 ECS 客户端子网注入"]
        E3["上游传输协议分发器"]
        E1 --- E2 --- E3
    end

    U_TCP["TCP DNS 上游<br/>(RFC 1035 - tcp:// / 裸 IP:端口)"]
    U_DOH["DoH / HTTP 上游<br/>(RFC 8484 - https:// / http://)"]
    U_DOT["DoT / TLS 上游<br/>(RFC 7858 - tls:// / dot://)"]

    CLIENT -->|"DoH / DoT / UDP / TCP"| Engine
    Engine --> U_TCP
    Engine --> U_DOH
    Engine --> U_DOT
```

### 支援的上游 URI 協議格式
在 Web 控制台或 Profile 配置介面（`src/api/profiles/core.ts`）中配置自定義上游時，允許以下協議格式：

- **DNS over HTTPS (DoH / HTTP)**：`https://cloudflare-dns.com/dns-query` 或 `http://...`
- **DNS over TLS (DoT)**：`tls://dns.quad9.net`、`dot://dns.quad9.net` 或 `tls://1.0.0.1:853`
- **經典 TCP / 裸 IP**：`tcp://1.1.1.1:53`、裸主機/IP `1.1.1.1` / `8.8.8.8:53` 或 `udp://1.1.1.1:53`（底層統一通過 `queryTcp` TCP 幀傳輸，以確保 Workers 無原生出站 UDP 套接字環境下的行為一致）
- **DNS Stamps**：`sdns://...`

*（注：內部傳輸層會將歷史遺留的 `quic://` / `doq://` 字首對映為 `tls://` DoT 處理，但 Profile 儲存校驗介面僅接受上述白名單字首。）*

---

## 2. ECH（Encrypted Client Hello）客戶端響應注入

當客戶端查詢 Cloudflare 代理域名對應的 **HTTPS（Type 65）** 或 **SVCB（Type 64）** 記錄時，DNS Worker 可執行 **Best-Effort ECH 響應注入（`src/pipeline/resolver/ech.ts`）**：
- 若目標域名解析結果命中 Cloudflare IP 段且上游返回的 HTTPS/SVCB 記錄未攜帶 ECHConfig，DNS Worker 會為其合成包含指定前置掩護域名（預設 `cloudflare-ech.com`）的 `ECHConfig` 引數，使支援 ECH 的瀏覽器客戶端在與目標站點握手時能夠加密外層 SNI。
- 在 Serverfull 模式下，當上游未自帶 `ech=` 時，DNS Worker 會在注入前對目標 Cloudflare 邊緣節點執行一次帶快取的輕量級 TLS 1.3 ECH 握手校驗（`src/utils/ech/probe.ts`）：若目標域名的 Cloudflare Zone 明確停用了 ECH（會導致無 `retry_configs` 拒絕並在瀏覽器觸發 `ERR_ECH_NOT_NEGOTIATED`），將自動跳過注入並原樣放行上游響應。
- 在 Serverfull 模式下，當客戶端請求 DDR（`_dns.resolver.arpa` SVCB）記錄時，也會動態返回服務端協議 ALPN（`h2`、`doq`、`dot`）及 ECH 配置。

*（注：DNS Worker 本身向外發起上游 DoH 遞迴查詢時使用標準 `fetch` 或 HTTP/2 TLS 會話，不走上游 ECH 封裝。）*

---

## 3. GeoIP 與 ECS 客戶端子網智慧分流

為防止 CDN 因遞迴代理而將國內或特定地區使用者引導至異地邊緣節點，DNS Worker 支援智慧 EDNS Client Subnet (ECS) 轉發：
- **子網精度裁剪**：僅向上遊傳遞經過脫敏截斷的 `/24` (IPv4) 或 `/48` (IPv6) 網段資訊，在保留 CDN 就近排程能力的同時保護使用者完整 IP 隱私。

---

---

## 4. 網路配置差異對比：Serverless 與 Serverfull

由於 Cloudflare Workers 執行在邊緣無伺服器環境，而 Serverfull 模式直接監聽宿主機作業系統網路堆疊，兩者的配置引數存在顯著架構差異：

| 網路引數 | Serverless (`wrangler.toml`) | Serverfull (`.env.serverfull`) | 架構差異與設計邏輯 |
| :--- | :--- | :--- | :--- |
| **監聽網絡卡繫結** | 不適用（Cloudflare Anycast 託管） | `SERVERFULL_HOST=0.0.0.0` | Serverfull 需直接監聽物理主機網絡卡介面。 |
| **UDP 與 TCP DNS 埠** | 邊緣環境原生不支援直接監聽 | `SERVERFULL_UDP_PORT=53` | Serverfull 繫結系統原生 UDP 與 TCP 53 埠。 |
| **DoT 監聽埠** | 邊緣環境原生不支援直接監聽 | `SERVERFULL_DOT_PORT=853` | Serverfull 繫結系統原生 TLS 853 埠。 |
| **Web 儀表盤 / DoH (HTTP)** | 不適用 | `SERVERFULL_HTTP_PORT=10080` | 本地內網反向代理 / 面板 HTTP 埠。 |
| **Web 儀表盤 / DoH (HTTPS)** | 不適用（由 Cloudflare CDN 443 託管） | `SERVERFULL_HTTPS_PORT=10443` | 載入 TLS 證書後直連暴露的加密 HTTPS 埠。 |
| **DoT 對外基準域名** | 不適用 | `SERVERFULL_DOT_DOMAIN`（預設留空，示例 `dns.example.com`） | Serverfull 用於 Android 私密 DNS 與 SNI 路由匹配。 |
| **ECH 模式** | `PRESET_ECH_FRONTING_DOMAINS`（JSON 陣列） | `SERVERFULL_ECH_ENABLED=true` 與 `PRESET_ECH_FRONTING_DOMAINS` | 為 Cloudflare 代理域名動態合成 RFC 9460 HTTPS/SVCB ECH 響應。 |
| **緊急兜底上游** | `FAIL_OPEN_UPSTREAM` | `FAIL_OPEN_UPSTREAM` | 兩者一致（`tls://no-ads-malware-typo.freedns.controld.com`）。 |

---

## 5. 網路環境變數參考手冊

### 上游 DNS 變數

#### `FAIL_OPEN_UPSTREAM`
- **支援模式**：Serverless 與 Serverfull
- **預設值 (`wrangler.toml`)**：`tls://no-ads-malware-typo.freedns.controld.com`
- **預設值 (`.env.serverfull`)**：`tls://no-ads-malware-typo.freedns.controld.com`
- **說明**：當上遊超時、發生連線故障或接入點未繫結配置（`profile_id = null`）時的緊急回退解析器。支援 HTTPS/HTTP (DoH)、DoT (`tls://`、`dot://`)、TCP (`tcp://`) 及 DNS Stamps (`sdns://`)。

#### `PRESET_UPSTREAMS`
- **支援模式**：Serverless 與 Serverfull
- **格式 (`wrangler.toml`)**：包含 `label` 與 `url` 物件的 JSON 陣列 TOML 多行文本。
- **格式 (`.env.serverfull`)**：單行或 `"""..."""` 多行 JSON 字串。
- **預設值**：包含 Cloudflare（Security / Families / 標準）、Quad9 與 Quad9 ECS、ControlD（Free & Uncensored）、AdGuard（預設與家庭版）以及 Google DNS。

---

### ECH (Encrypted Client Hello) 變數

#### `PRESET_ECH_FRONTING_DOMAINS` *(Serverless 與 Serverfull 均支援)*
- **型別**：JSON 字串陣列
- **預設值**：`["cloudflare-ech.com", "crypto.cloudflare.com", "one.one.one.one", "www.cloudflare.com", "encryptedsni.com", "cdnjs.com"]`
- **說明**：為 Web 控制台 `BestEffortEchCard` 提供可選的前置掩護域名列表，用於為 Cloudflare 代理的目標域名合成客戶端 HTTPS/SVCB ECHConfig 引數。

#### `SERVERFULL_ECH_ENABLED` 與 `SERVERFULL_ECH_FRONTING_DOMAIN` *(僅 Serverfull)*
- **型別**：`boolean` 與 `string`
- **預設值**：`SERVERFULL_ECH_ENABLED=true`，`SERVERFULL_ECH_FRONTING_DOMAIN=cloudflare-ech.com`
- **說明**：控制 Serverfull 守護程序是否在客戶端查詢 HTTPS/SVCB 及 DDR 時動態注入 ECHConfig 引數，並定義預設的掩護前置域名回退值。

---

### 服務監聽與埠繫結變數 *(僅 Serverfull)*

#### `SERVERFULL_HOST`
- **預設值**：`0.0.0.0`
- **說明**：監聽的本地 IP 介面。若配置 Nginx/Caddy 反向代理可設為 `127.0.0.1`。

#### `SERVERFULL_UDP_PORT`（或 `DNS_PORT`）
- **預設值**：`53`
- **說明**：RFC 1035 經典 DNS 埠（UDP 與 TCP 共用此埠）。Linux 下監聽 53 埠需 root 或 `CAP_NET_BIND_SERVICE` 許可權。

#### `SERVERFULL_DOT_PORT`
- **預設值**：`853`
- **說明**：RFC 7858 DNS over TLS 監聽埠。

#### `SERVERFULL_HTTP_PORT` 與 `SERVERFULL_HTTPS_PORT`
- **預設值**：`10080` (HTTP) 與 `10443` (HTTPS)
- **說明**：Web 控制台及 DoH 解析埠。當通過 `SERVERFULL_TLS_CERT_PATH` 與 `SERVERFULL_TLS_KEY_PATH` 載入證書後，HTTPS 埠自動啟用。

#### `SERVERFULL_DOT_DOMAIN`
- **預設值**：空字串 `""`（`.env.serverfull` 中預設註釋，示例值為 `dns.example.com`）
- **說明**：DoT 及安卓私密 DNS 基準域名。啟用時需配置萬用字元解析記錄（`*.your.domain`）及對應的有效萬用字元 TLS 證書。
