---
title: 威胁模型与信任边界
description: DNS Worker 系统级威胁模型文档，定义信任边界、安全主体、核心资产、攻击面及强制安全不变量。
sidebar:
  order: 6
---

import { Aside } from '@astrojs/starlight/components';

本章节阐述 **DNS Worker** 的系统级 **威胁模型（Threat Model）**（与仓库根目录结构化基线 [THREAT-MODEL.md](https://github.com/Oppidi/DNS-Worker/blob/main/THREAT-MODEL.md) 保持同步），明确界定交互主体、信任边界划分、受保护的核心资产以及后端强制执行的安全不变量。

<Aside type="note">
部分部署前提（例如实例是否经 Cloudflare Edge 代理暴露于公网、或置于自建反向代理之后）取决于实际运维拓扑，部署者应结合自身环境核对边界假设。
</Aside>

---

## 1. 信任边界架构

```mermaid
flowchart LR
    subgraph Untrusted ["非信任域"]
        P1["P1 匿名公网客户端"]
        P2["P2 DNS 接入点客户端 (DoH / DoH3 / DoT / UDP:53)"]
        P6["P6 外部上游 DNS 与过滤列表源站"]
    end

    subgraph Proxy ["代理跳点（受条件约束信任）"]
        P5["P5 Cloudflare Edge / 受信任反向代理<br/>(isTrustedProxySocket + TRUSTED_PROXIES)"]
    end

    subgraph Core ["DNS Worker 后端可信计算基"]
        S1["S1 路由、DoH 与经典 DNS 入口"]
        S2["S2 身份鉴权、RTR 会话、通行密钥与 TOTP"]
        S3["S3 多租户策略、RBAC 与端到端加密"]
        S4["S4 DNS 解析管道、QUIC/H2 连接池与 SSRF 防护"]
        S5["S5 Serverfull 守护进程、CLI 与数据库快照"]
    end

    subgraph Storage ["状态与密钥存储"]
        DB["D1 / SQLite / Turso (日志、规则、信封加密 MFA)"]
        SECRETS["环境变量 / Secrets (JWT_SECRET, KEK_vN, TLS 私钥)"]
    end

    P1 --> P5
    P2 --> P5
    P5 --> S1
    P1 --> S1
    P2 --> S1
    S1 --> S2
    S1 --> S3
    S1 --> S4
    S4 -->|"SSRF 与 DNS 重绑定校验"| P6
    S2 --> DB
    S3 --> DB
    S5 --> DB
    S2 --> SECRETS
    S3 --> SECRETS
```

---

## 2. 安全主体与权限边界

| 编号 | 主体 | 可控输入 | 信任范围 |
| :--- | :--- | :--- | :--- |
| **P1** | **匿名公网客户端** | HTTP 请求、请求头、查询参数、DoH/DNS 报文、登录与找回载荷 | **完全不信任** |
| **P2** | **Access Point 客户端** | DNS 查询报文、EDNS/ECS 字段、携带访问令牌的 DoH 请求或 DoT SNI | 仅限在其绑定配置集（Profile）下执行 DNS 解析 |
| **P3** | **已认证普通用户** | 自有配置集、接入点、过滤规则、自定义列表、E2EE 公钥、个人 MFA 配置 | 仅限访问 `profile.owner_id === user.id` 归属资源 |
| **P4** | **已认证管理员** | 用户生命周期、邀请码、全局设置、规则分发、SQLite 快照管理 | 系统控制面管理权限（仍受 `RBAC.canAccessProfile` 限制，不可越权读取他人业务配置与日志） |
| **P5** | **受信任反向代理 / CF Edge** | `CF-Connecting-IP`、`X-Forwarded-For`、`X-Forwarded-Proto` | 仅当底层 Socket 对端 IP 通过 `isTrustedProxySocket()` 校验时，采信代理透传来源与协议 |
| **P6** | **上游 DNS 与外部列表源站** | HTTP 状态码/响应头/重定向（`MAX_REDIRECTS = 5`）、列表文本内容、DNS 响应报文 | **不信任**外部输入，须受 SSRF 拦截、字节数上限及 TLS/PQC 策略约束 |

---

## 3. 核心保护资产

1. **A1 身份凭据与签名密钥**：`JWT_SECRET`、`KEK_v<N>` 信封主密钥、会话与刷新令牌、密码摘要、TOTP 密钥与恢复助记词、WebAuthn 凭证。
2. **A2 多租户策略隔离与过滤完整性**：各用户的 Profile 配置、过滤规则、Access Point 密钥与解析拦截结果。
3. **A3 查询日志隐私与零知识 E2EE**：后量子 `ML-KEM-1024` 封装密文、客户端 IP 元数据与域名查询历史。
4. **A4 内网边界与 Serverfull 宿主机安全**：防 SSRF 的 VPC/回环内网服务、本地 SQLite 快照文件、TLS 私钥及系统服务定义文件。
5. **A5 解析可用性**：在异常畸形 DNS 报文或超大订阅列表场景下的持续可用性及 `FAIL_OPEN_UPSTREAM` 应急回退能力。

---

## 4. 攻击面与强制安全不变量

| 攻击面 | 涵盖模块 | 核心安全不变量 |
| :--- | :--- | :--- |
| **S1 Web、DoH 与经典 DNS 入口** | `src/router/`、`src/api/doh.ts`、`src/serverfull/{udp,tcp,dot,http}.ts` | 仅受信任代理 Socket 可提供转发 IP 与协议头（`isTrustedProxySocket`）；全部 HTTP 响应强制附加 CSP 与 `X-Frame-Options: DENY`（`applySecurityHeaders`）；启用 `FORCE_PQC=true` 时拒绝明文监听及非 ML-KEM 握手。 |
| **S2 认证、会话、MFA 与恢复** | `src/api/auth/`、`src/lib/{auth,jwt,preauth,session,totp,middleware}.ts`、`src/lib/webauthn/`、`src/api/account/security/` | 非公开 `/api/*` 接口强制校验证书有效且未锁定的 JWT 与 CSRF 双重提交令牌（`handleApiRouter`）；WebSocket 票据与快照下载凭据具备短期、单次及身份绑定约束；恢复助记词采用 128-bit BIP39 熵加盐摘要与校验和，预认证与令牌轮换具备原子锁防护。 |
| **S3 多租户策略、日志、E2EE 与管理面** | `src/api/profiles/`、`src/api/accessPoints.ts`、`src/api/account/`、`src/lib/rbac.ts`、`src/utils/envelope.ts`、`src/lib/crypto/` | 严格校验所有权（`RBAC.canAccessProfile` 要求 `owner_id === user.id`，越权统一返回 404），`/api/admin/*` 强制校验 `RBAC.isAdmin`；MFA 字段采用 HKDF-SHA256 + AES-256-GCM 配合 `${userId}:...` AAD 绑定加密；日志 E2EE 强制 1,568 字节 `ML-KEM-1024` 公钥并在入队前擦除敏感明文（`logBatcher.ts`）。 |
| **S4 DNS 解析管道与列表同步** | `src/pipeline/`、`src/utils/{http2Client,http3Client,validator,listFetcher,tlsConfig}.ts`、`src/utils/sync/` | 所有出站上游连接与订阅列表拉取必须经 `safeNodeDnsLookup` / `isSafeUrlWithDnsCheck` 实时解析并屏蔽回环、私网、ULA、链路本地与 CGNAT 地址，防止 SSRF 与 DNS 重绑定；限制重定向跳数（`MAX_REDIRECTS = 5`）与规则/字节上限。 |
| **S5 Serverfull 守护进程、CLI 与快照** | `src/serverfull/`、`src/lib/turso/` | 快照管理与下载严格校验文件名防路径穿越，并要求管理员 JWT 与活跃会话；子进程调用与服务配置生成严防路径与命令注入。 |

---

## 5. 重点审计关注目标

对核心后端（`src/`）开展代码安全审计时，优先排查以下风险类别：

* **W1 租户隔离与管理面越权**：跨租户读写他人的 Profile、日志、规则、Access Point 或绕过 `/api/admin/*` 管理员鉴权。
* **W2 认证与会话状态机缺陷**：预认证锁、TOTP/Passkey 二次验证、Refresh Token Rotation（RTR）、PIN 超时锁定或 CSRF 校验绕过。
* **W3 出站与宿主机边界突破**：DoH/DoH3/DoT 上游或列表抓取中的 SSRF/DNS 重绑定、快照路径穿越及 SQL/命令拼接风险。
* **W4 密码学降级与明文泄露**：E2EE 敏感字段擦除遗漏、AAD/HKDF 绑定缺失，或违背 `FORCE_PQC=true` 策略的静默明文回退。
* **W5 单请求资源耗尽（DoS）**：畸形 DNS 报文或异常 HTTP 输入触发的单请求崩溃与内存膨胀。
