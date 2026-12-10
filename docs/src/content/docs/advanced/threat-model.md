---
title: Threat Model & Trust Boundaries
description: Architectural threat model defining DNS Worker's trust boundaries, security principals, protected assets, attack surfaces, and enforced invariants.
sidebar:
  order: 6
---

import { Aside } from '@astrojs/starlight/components';

This chapter documents the **Threat Model** for **DNS Worker** (aligned with the machine-readable repository baseline [THREAT-MODEL.md](https://github.com/Oppidi/DNS-Worker/blob/main/THREAT-MODEL.md)). It defines who interacts with the system, what trust boundaries separate components, what assets are protected, and which security invariants the backend enforces.

<Aside type="note">
Deployment topology assumptions (for example, whether an instance is exposed directly to the public Internet behind Cloudflare Edge or behind a self-hosted reverse proxy) depend on your operational setup and should be reviewed by instance owners.
</Aside>

---

## 1. Trust Boundary Architecture

```mermaid
flowchart LR
    subgraph Untrusted ["Untrusted Zone"]
        P1["P1 Anonymous Internet Client"]
        P2["P2 DNS Client (DoH / DoH3 / DoT / UDP:53)"]
        P6["P6 Upstream DNS & Filter List Origins"]
    end

    subgraph Proxy ["Proxy Hop (Conditionally Trusted)"]
        P5["P5 Cloudflare Edge / Trusted Reverse Proxy<br/>(isTrustedProxySocket + TRUSTED_PROXIES)"]
    end

    subgraph Core ["DNS Worker Backend (Trusted Computing Base)"]
        S1["S1 Router, DoH & Classic DNS Entry"]
        S2["S2 Auth, Session RTR, Passkey & TOTP"]
        S3["S3 Multi-Tenant Profiles, RBAC & E2EE"]
        S4["S4 DNS Pipeline, QUIC/H2 Pool & SSRF Guard"]
        S5["S5 Serverfull CLI, Daemons & Snapshots"]
    end

    subgraph Storage ["State & Key Stores"]
        DB["D1 / SQLite / Turso (Logs, Rules, Wrapped MFA)"]
        SECRETS["Secrets (JWT_SECRET, KEK_vN, TLS Keys)"]
    end

    P1 --> P5
    P2 --> P5
    P5 --> S1
    P1 --> S1
    P2 --> S1
    S1 --> S2
    S1 --> S3
    S1 --> S4
    S4 -->|"SSRF & Rebinding Guard"| P6
    S2 --> DB
    S3 --> DB
    S5 --> DB
    S2 --> SECRETS
    S3 --> SECRETS
```

---

## 2. Security Principals & Trust Levels

| ID | Principal | Controlled Inputs | Trust Scope |
| :--- | :--- | :--- | :--- |
| **P1** | **Anonymous Internet Client** | HTTP headers, query parameters, DoH/DNS packets, auth/recovery payloads | **Untrusted** |
| **P2** | **Access Point DNS Client** | DNS wire queries, EDNS/ECS fields, HTTP framing under a scoped access key or DoT SNI | DNS resolution scoped strictly to its bound profile |
| **P3** | **Authenticated Standard User** | Owned profiles, access points, custom filtering rules, list subscriptions, E2EE public keys, personal MFA settings | Tenant resources matching `profile.owner_id === user.id` |
| **P4** | **Authenticated Admin User** | User lifecycle, invite codes, global settings, filter distribution, SQLite snapshots | Control-plane administration (cannot access other users' profiles/logs) |
| **P5** | **Trusted Proxy / Cloudflare Edge** | `CF-Connecting-IP`, `X-Forwarded-For`, `X-Forwarded-Proto` | Client IP & outer TLS attribution only when socket peer IP passes `isTrustedProxySocket()` |
| **P6** | **Upstream DNS & List Servers** | HTTP responses, redirects (`MAX_REDIRECTS = 5`), filter list bodies, DNS wire answers | **Untrusted** external data bounded by SSRF checks, byte caps, and TLS/PQC policy |

---

## 3. Protected Assets

1. **A1 Authentication & Signing Secrets**: `JWT_SECRET`, `KEK_v<N>` envelope master keys, active session/refresh tokens, password digests, TOTP secrets/recovery mnemonics, and WebAuthn credentials.
2. **A2 Multi-Tenant Profile & Filtering Integrity**: Per-user DNS rules, profile configurations, Access Point tokens, and resolution behavior.
3. **A3 Query Log Confidentiality**: End-to-end encrypted (`ML-KEM-1024`) DNS query logs, client IP attributes, and resolved domain histories.
4. **A4 Internal Network & Serverfull Host Integrity**: Internal VPC/loopback addresses protected against SSRF, local SQLite snapshots, TLS private keys, and host systemd/Task Scheduler definitions.
5. **A5 Resolution Availability**: Continuity of DNS forwarding and `FAIL_OPEN_UPSTREAM` fallback under malformed packets or oversized filter lists.

---

## 4. Attack Surfaces & Enforced Invariants

| Surface | Modules | Core Security Invariants |
| :--- | :--- | :--- |
| **S1 Web, DoH & Classic DNS Entry** | `src/router/`, `src/api/doh.ts`, `src/serverfull/{udp,tcp,dot,http}.ts` | Forwarded headers accepted only from verified proxy sockets (`isTrustedProxySocket`); hardened CSP + `X-Frame-Options: DENY` (`applySecurityHeaders`); plaintext listeners & non-MLKEM peers rejected when `FORCE_PQC=true`. |
| **S2 Auth, Sessions, MFA & Recovery** | `src/api/auth/`, `src/lib/{auth,jwt,preauth,session,totp,middleware}.ts`, `src/lib/webauthn/`, `src/api/account/security/` | Non-public `/api/*` endpoints require active non-paused JWT + CSRF double-submit verification (`handleApiRouter`); single-use WebSocket/snapshot tickets (`getCurrentUser`); 128-bit BIP39 entropy with checksum validation and atomic preauth/RTR locking (`withTokenLock`). |
| **S3 Profiles, Logs, E2EE & Admin** | `src/api/profiles/`, `src/api/accessPoints.ts`, `src/api/account/`, `src/lib/rbac.ts`, `src/utils/envelope.ts`, `src/lib/crypto/` | Strict tenant ownership (`RBAC.canAccessProfile` -> `owner_id === user.id`) and admin gating (`RBAC.isAdmin`); HKDF-SHA256 + AES-256-GCM AAD-bound envelope encryption for MFA secrets (`${userId}:...`); ML-KEM-1024 (1,568-byte) log E2EE with server-side plaintext scrubbing (`logBatcher.ts`). |
| **S4 Resolution Pipeline & List Sync** | `src/pipeline/`, `src/utils/{http2Client,http3Client,validator,listFetcher,tlsConfig}.ts`, `src/utils/sync/` | Live DNS SSRF & rebinding validation (`safeNodeDnsLookup`, `isSafeUrlWithDnsCheck`) rejecting loopback/RFC1918/ULA/link-local/CGNAT targets before outbound dials; bounded redirects (`MAX_REDIRECTS = 5`) and list byte/rule caps. |
| **S5 Serverfull CLI, Daemons & Snapshots** | `src/serverfull/`, `src/lib/turso/` | Snapshot filenames validated against path traversal; remote downloads require admin JWT + active session check; subprocess execution & service descriptors avoid unsafe shell interpolation. |

---

## 5. Priority Security Objectives (Audit Scope)

When conducting security audits against the backend (`src/`), priority focuses on preventing:

* **Tenant & Control-Plane Bypasses (W1)**: Cross-tenant reads/writes across profiles, logs, rules, or access points, and unauthorized access to `/api/admin/*`.
* **Authentication & Token Lifecycle Flaws (W2)**: Weaknesses in preauth locking, TOTP/Passkey step-up, Refresh Token Rotation (RTR), PIN inactivity locking, or CSRF validation.
* **Boundary Violations on Outbound / Host Sinks (W3)**: SSRF or DNS rebinding in DoH/DoH3/DoT upstreams or filter list fetchers, path traversal in snapshots, or injection in CLI/database layers.
* **Cryptographic Downgrades & Leakage (W4)**: Ciphertext/plaintext mixing, AAD omissions, weak randomness, or silent fallback violating `FORCE_PQC=true`.
* **Single-Request Resource Exhaustion (W5)**: Crash or unbounded allocation from malformed DNS wire frames or HTTP inputs.
