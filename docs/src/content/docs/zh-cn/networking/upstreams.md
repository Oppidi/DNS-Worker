---
title: 上游解析与网络架构
description: 递归上游解析引擎、ECH 隐私混淆、GeoIP 分流机制与完整网络环境变量配置参考。
sidebar:
  order: 2
---

DNS Worker 作为客户端与根递归解析器之间的智能防护枢纽。本文档详细剖析上游转发流程、加密客户端 Hello (ECH) 隐私加固、GeoIP 智能路由以及相关网络环境变量。

---

## 1. 上游解析引擎与协议支持

DNS Worker 支持高并发的多协议递归查询转发：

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

### 支持的上游 URI 协议格式
在 Web 控制台或 Profile 配置接口（`src/api/profiles/core.ts`）中配置自定义上游时，允许以下协议格式：

- **DNS over HTTPS (DoH / HTTP)**：`https://cloudflare-dns.com/dns-query` 或 `http://...`
- **DNS over TLS (DoT)**：`tls://dns.quad9.net`、`dot://dns.quad9.net` 或 `tls://1.0.0.1:853`
- **经典 TCP / 裸 IP**：`tcp://1.1.1.1:53`、裸主机/IP `1.1.1.1` / `8.8.8.8:53` 或 `udp://1.1.1.1:53`（底层统一通过 `queryTcp` TCP 帧传输，以确保 Workers 无原生出站 UDP 套接字环境下的行为一致）
- **DNS Stamps**：`sdns://...`

*（注：内部传输层会将历史遗留的 `quic://` / `doq://` 前缀映射为 `tls://` DoT 处理，但 Profile 保存校验接口仅接受上述白名单前缀。）*

---

## 2. ECH（Encrypted Client Hello）客户端响应注入

当客户端查询 Cloudflare 代理域名对应的 **HTTPS（Type 65）** 或 **SVCB（Type 64）** 记录时，DNS Worker 可执行 **Best-Effort ECH 响应注入（`src/pipeline/resolver/ech.ts`）**：
- 若目标域名解析结果命中 Cloudflare IP 段且上游返回的 HTTPS/SVCB 记录未携带 ECHConfig，DNS Worker 会为其合成包含指定前置掩护域名（默认 `cloudflare-ech.com`）的 `ECHConfig` 参数，使支持 ECH 的浏览器客户端在与目标站点握手时能够加密外层 SNI。
- 在 Serverfull 模式下，当上游未自带 `ech=` 时，DNS Worker 会在注入前对目标 Cloudflare 边缘节点执行一次带缓存的轻量级 TLS 1.3 ECH 握手校验（`src/utils/ech/probe.ts`）：若目标域名的 Cloudflare Zone 明确禁用了 ECH（会导致无 `retry_configs` 拒绝并在浏览器触发 `ERR_ECH_NOT_NEGOTIATED`），将自动跳过注入并原样放行上游响应。
- 在 Serverfull 模式下，当客户端请求 DDR（`_dns.resolver.arpa` SVCB）记录时，也会动态返回服务端协议 ALPN（`h2`、`doq`、`dot`）及 ECH 配置。

*（注：DNS Worker 本身向外发起上游 DoH 递归查询时使用标准 `fetch` 或 HTTP/2 TLS 会话，不走上游 ECH 封装。）*

---

## 3. GeoIP 与 ECS 客户端子网智能分流

为防止 CDN 因递归代理而将国内或特定地区用户引导至异地边缘节点，DNS Worker 支持智能 EDNS Client Subnet (ECS) 转发：
- **子网精度裁剪**：仅向上游传递经过脱敏截断的 `/24` (IPv4) 或 `/48` (IPv6) 网段信息，在保留 CDN 就近调度能力的同时保护用户完整 IP 隐私。

---

---

## 4. 网络配置差异对比：Serverless 与 Serverfull

由于 Cloudflare Workers 运行在边缘无服务器环境，而 Serverfull 模式直接监听宿主机操作系统网络堆栈，两者的配置参数存在显著架构差异：

| 网络参数 | Serverless (`wrangler.toml`) | Serverfull (`.env.serverfull`) | 架构差异与设计逻辑 |
| :--- | :--- | :--- | :--- |
| **监听网卡绑定** | 不适用（Cloudflare Anycast 托管） | `SERVERFULL_HOST=0.0.0.0` | Serverfull 需直接监听物理主机网卡接口。 |
| **UDP 与 TCP DNS 端口** | 边缘环境原生不支持直接监听 | `SERVERFULL_UDP_PORT=53` | Serverfull 绑定系统原生 UDP 与 TCP 53 端口。 |
| **DoT 监听端口** | 边缘环境原生不支持直接监听 | `SERVERFULL_DOT_PORT=853` | Serverfull 绑定系统原生 TLS 853 端口。 |
| **Web 仪表盘 / DoH (HTTP)** | 不适用 | `SERVERFULL_HTTP_PORT=10080` | 本地内网反向代理 / 面板 HTTP 端口。 |
| **Web 仪表盘 / DoH (HTTPS)** | 不适用（由 Cloudflare CDN 443 托管） | `SERVERFULL_HTTPS_PORT=10443` | 载入 TLS 证书后直连暴露的加密 HTTPS 端口。 |
| **DoT 对外基准域名** | 不适用 | `SERVERFULL_DOT_DOMAIN`（默认留空，示例 `dns.example.com`） | Serverfull 用于 Android 私密 DNS 与 SNI 路由匹配。 |
| **ECH 模式** | `PRESET_ECH_FRONTING_DOMAINS`（JSON 数组） | `SERVERFULL_ECH_ENABLED=true` 与 `PRESET_ECH_FRONTING_DOMAINS` | 为 Cloudflare 代理域名动态合成 RFC 9460 HTTPS/SVCB ECH 响应。 |
| **紧急兜底上游** | `FAIL_OPEN_UPSTREAM` | `FAIL_OPEN_UPSTREAM` | 两者一致（`tls://no-ads-malware-typo.freedns.controld.com`）。 |

---

## 5. 网络环境变量参考手册

### 上游 DNS 变量

#### `FAIL_OPEN_UPSTREAM`
- **支持模式**：Serverless 与 Serverfull
- **默认值 (`wrangler.toml`)**：`tls://no-ads-malware-typo.freedns.controld.com`
- **默认值 (`.env.serverfull`)**：`tls://no-ads-malware-typo.freedns.controld.com`
- **说明**：当上游超时、发生连接故障或接入点未绑定配置（`profile_id = null`）时的紧急回退解析器。支持 HTTPS/HTTP (DoH)、DoT (`tls://`、`dot://`)、TCP (`tcp://`) 及 DNS Stamps (`sdns://`)。

#### `PRESET_UPSTREAMS`
- **支持模式**：Serverless 与 Serverfull
- **格式 (`wrangler.toml`)**：包含 `label` 与 `url` 对象的 JSON 数组 TOML 多行文本。
- **格式 (`.env.serverfull`)**：单行或 `"""..."""` 多行 JSON 字符串。
- **默认值**：包含 Cloudflare（Security / Families / 标准）、Quad9 与 Quad9 ECS、ControlD（Free & Uncensored）、AdGuard（默认与家庭版）以及 Google DNS。

---

### ECH (Encrypted Client Hello) 变量

#### `PRESET_ECH_FRONTING_DOMAINS` *(Serverless 与 Serverfull 均支持)*
- **类型**：JSON 字符串数组
- **默认值**：`["cloudflare-ech.com", "crypto.cloudflare.com", "one.one.one.one", "www.cloudflare.com", "encryptedsni.com", "cdnjs.com"]`
- **说明**：为 Web 控制台 `BestEffortEchCard` 提供可选的前置掩护域名列表，用于为 Cloudflare 代理的目标域名合成客户端 HTTPS/SVCB ECHConfig 参数。

#### `SERVERFULL_ECH_ENABLED` 与 `SERVERFULL_ECH_FRONTING_DOMAIN` *(仅 Serverfull)*
- **类型**：`boolean` 与 `string`
- **默认值**：`SERVERFULL_ECH_ENABLED=true`，`SERVERFULL_ECH_FRONTING_DOMAIN=cloudflare-ech.com`
- **说明**：控制 Serverfull 守护进程是否在客户端查询 HTTPS/SVCB 及 DDR 时动态注入 ECHConfig 参数，并定义默认的掩护前置域名回退值。

---

### 服务监听与端口绑定变量 *(仅 Serverfull)*

#### `SERVERFULL_HOST`
- **默认值**：`0.0.0.0`
- **说明**：监听的本地 IP 接口。若配置 Nginx/Caddy 反向代理可设为 `127.0.0.1`。

#### `SERVERFULL_UDP_PORT`（或 `DNS_PORT`）
- **默认值**：`53`
- **说明**：RFC 1035 经典 DNS 端口（UDP 与 TCP 共用此端口）。Linux 下监听 53 端口需 root 或 `CAP_NET_BIND_SERVICE` 权限。

#### `SERVERFULL_DOT_PORT`
- **默认值**：`853`
- **说明**：RFC 7858 DNS over TLS 监听端口。

#### `SERVERFULL_HTTP_PORT` 与 `SERVERFULL_HTTPS_PORT`
- **默认值**：`10080` (HTTP) 与 `10443` (HTTPS)
- **说明**：Web 控制台及 DoH 解析端口。当通过 `SERVERFULL_TLS_CERT_PATH` 与 `SERVERFULL_TLS_KEY_PATH` 载入证书后，HTTPS 端口自动启用。

#### `SERVERFULL_DOT_DOMAIN`
- **默认值**：空字符串 `""`（`.env.serverfull` 中默认注释，示例值为 `dns.example.com`）
- **说明**：DoT 及安卓私密 DNS 基准域名。启用时需配置通配符解析记录（`*.your.domain`）及对应的有效通配符 TLS 证书。
