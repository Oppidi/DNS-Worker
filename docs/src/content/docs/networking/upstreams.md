---
title: Upstreams & Network Architecture
description: Upstream DNS resolution engines, ECH privacy fronting, GeoIP split-routing, and complete network environment variables reference.
sidebar:
  order: 2
---

DNS Worker acts as an intelligent intermediary and privacy shield between client devices and recursive root nameservers. This document details the upstream resolution pipeline, Encrypted Client Hello (ECH) protection, GeoIP intelligence, and network-related configuration variables.

---

## 1. Upstream Resolution Engine

DNS Worker supports high-concurrency recursive query forwarding over multiple modern transport protocols:

```mermaid
flowchart TD
    CLIENT["Client Device"]
    
    subgraph Engine["DNS Worker Engine"]
        direction TB
        E1["Policy & Blocklist Evaluation"]
        E2["Cache & ECS Injection"]
        E3["Upstream Transport Dispatcher"]
        E1 --- E2 --- E3
    end

    U_TCP["TCP DNS Upstream<br/>(RFC 1035 - tcp:// / bare host)"]
    U_DOH["DoH / HTTP Upstream<br/>(RFC 8484 - https:// / http://)"]
    U_DOT["DoT / TLS Upstream<br/>(RFC 7858 - tls:// / dot://)"]

    CLIENT -->|"DoH / DoT / UDP / TCP"| Engine
    Engine --> U_TCP
    Engine --> U_DOH
    Engine --> U_DOT
```

### Supported Upstream URI Schemes
When configuring custom upstreams via the Profile API or Web UI (`src/api/profiles/core.ts`), the following URI schemes are accepted:

- **DoH / HTTP**: `https://cloudflare-dns.com/dns-query` or `http://...`
- **DNS over TLS (DoT)**: `tls://dns.quad9.net` or `dot://dns.quad9.net` (or `tls://1.0.0.1:853`)
- **Classic TCP / Bare Host**: `tcp://1.1.1.1:53`, bare host/IP `1.1.1.1` / `8.8.8.8:53`, or `udp://1.1.1.1:53` (routed over `queryTcp` TCP framing so Workers edge runtimes without outbound raw UDP sockets behave consistently)
- **DNS Stamps**: `sdns://...`

*(Internal resolver transport helpers map legacy `quic://` / `doq://` prefixes to `tls://` DoT, while Profile validation rejects unaccepted schemes.)*

---

## 2. Encrypted Client Hello (ECH) Support

For client devices querying **HTTPS (Type 65)** or **SVCB (Type 64)** records on Cloudflare-fronted domains, DNS Worker implements **Best-Effort ECH injection (`src/pipeline/resolver/ech.ts`)**:
- When a target domain resolves to Cloudflare IP ranges and lacks a native ECHConfig in its upstream `HTTPS`/`SVCB` response, DNS Worker synthesizes an `ECHConfig` parameter pointing to the configured fronting domain (default `cloudflare-ech.com`) so compatible clients (such as Chromium/Firefox) can encrypt their TLS ClientHello SNI toward those target sites.
- In Serverfull mode, before injecting `ech=` into a domain whose upstream `HTTPS`/`SVCB` record omits `ech=`, DNS Worker performs a cached lightweight TLS 1.3 ECH handshake verification (`src/utils/ech/probe.ts`) against Cloudflare's edge IP. If the domain's Cloudflare zone has explicitly disabled ECH (which would reject ECH without `retry_configs` and cause `ERR_ECH_NOT_NEGOTIATED` in browsers), DNS Worker automatically skips ECH injection and returns the clean upstream response.
- In Serverfull mode, DNS Worker also responds to Discovery of Designated Resolvers (`_dns.resolver.arpa` SVCB) queries with ALPN hints (`h2`, `doq`, `dot`) and ECH parameters when enabled.

*(Note: Outbound upstream DoH connections from DNS Worker itself use standard TLS over `fetch` or HTTP/2 sessions, rather than ECH-tunneled upstream lookups.)*

---

## 3. GeoIP & EDNS Client Subnet (ECS)

To prevent Content Delivery Networks (CDNs) from routing users to distant edge nodes, DNS Worker supports intelligent EDNS Client Subnet (ECS) forwarding:
- **Subnet Precision**: Forwards truncated `/24` (IPv4) or `/48` (IPv6) client subnets to authoritative nameservers, preserving geographical routing accuracy without exposing user IP addresses.

---

---

## 4. Network Configuration: Serverless vs Serverfull

Because Cloudflare Workers runs on an edge serverless runtime while Serverfull mode runs directly on a host operating system, network parameters differ significantly between `wrangler.toml` and `.env.serverfull`.

| Network Parameter | Serverless (`wrangler.toml`) | Serverfull (`.env.serverfull`) | Architectural Difference |
| :--- | :--- | :--- | :--- |
| **Listener Binding** | N/A (Managed by Cloudflare Anycast) | `SERVERFULL_HOST=0.0.0.0` | Serverfull listens on local host network interfaces. |
| **UDP & TCP DNS Port** | Not supported directly on Edge | `SERVERFULL_UDP_PORT=53` | Serverfull binds native UDP and TCP port 53. |
| **DoT Port** | Not supported directly on Edge | `SERVERFULL_DOT_PORT=853` | Serverfull binds native TLS port 853 for DoT. |
| **Web UI & DoH (HTTP)** | N/A | `SERVERFULL_HTTP_PORT=10080` | Local HTTP reverse proxy / dashboard port. |
| **Web UI & DoH (HTTPS)** | N/A (Managed by Cloudflare CDN 443) | `SERVERFULL_HTTPS_PORT=10443` | Direct HTTPS port when TLS certificates are mounted. |
| **DoT Base Domain** | N/A | `SERVERFULL_DOT_DOMAIN` (empty by default; e.g. `dns.example.com`) | Required in Serverfull for Android Private DNS and SNI matching. |
| **ECH Mode** | `PRESET_ECH_FRONTING_DOMAINS` (JSON array) | `SERVERFULL_ECH_ENABLED=true` & `PRESET_ECH_FRONTING_DOMAINS` | Synthesizes RFC 9460 HTTPS/SVCB ECH responses dynamically for Cloudflare-proxied targets. |
| **Emergency Fail-Open** | `FAIL_OPEN_UPSTREAM` | `FAIL_OPEN_UPSTREAM` | Identical default (`tls://no-ads-malware-typo.freedns.controld.com`). |

---

## 5. Network Environment Variables Reference

### Upstream DNS Variables

#### `FAIL_OPEN_UPSTREAM`
- **Supported in**: Serverless & Serverfull
- **Default (`wrangler.toml`)**: `tls://no-ads-malware-typo.freedns.controld.com`
- **Default (`.env.serverfull`)**: `tls://no-ads-malware-typo.freedns.controld.com`
- **Description**: Emergency upstream resolver invoked when all upstream pools timeout, encounter fatal transport failures, or when an Access Point is unbound (`profile_id = null`). Supports HTTPS/HTTP (DoH), DoT (`tls://`, `dot://`), TCP (`tcp://`), and DNS Stamps (`sdns://`).

#### `PRESET_UPSTREAMS`
- **Supported in**: Serverless & Serverfull
- **Format (`wrangler.toml`)**: Multi-line TOML string containing JSON array of objects with `label` and `url`.
- **Format (`.env.serverfull`)**: Single-line or `"""..."""` multi-line JSON string.
- **Default**: Curated pool containing Cloudflare (Security, Families, Standard), Quad9 / Quad9 ECS, ControlD (Free & Uncensored), AdGuard (Default & Family), and Google DNS.

---

### ECH (Encrypted Client Hello) Variables

#### `PRESET_ECH_FRONTING_DOMAINS` *(Serverless & Serverfull)*
- **Type**: JSON string array
- **Default**: `["cloudflare-ech.com", "crypto.cloudflare.com", "one.one.one.one", "www.cloudflare.com", "encryptedsni.com", "cdnjs.com"]`
- **Description**: Candidate fronting domains populated in the Web Dashboard Best-Effort ECH selector (`BestEffortEchCard`) when rewriting client `HTTPS`/`SVCB` answers for Cloudflare-proxied domains.

#### `SERVERFULL_ECH_ENABLED` & `SERVERFULL_ECH_FRONTING_DOMAIN` *(Serverfull)*
- **Type**: `boolean` & `string`
- **Default**: `SERVERFULL_ECH_ENABLED=true`, `SERVERFULL_ECH_FRONTING_DOMAIN=cloudflare-ech.com`
- **Description**: Controls whether the Serverfull daemon synthesizes ECHConfig parameters in DNS HTTPS/SVCB and DDR responses, and defines the default fronting domain fallback.

---

### Serverfull Port & Daemon Binding Variables *(Serverfull Only)*

#### `SERVERFULL_HOST`
- **Default**: `0.0.0.0`
- **Description**: Local interface to bind. Use `127.0.0.1` if reverse-proxying behind Caddy or Nginx.

#### `SERVERFULL_UDP_PORT` (or `DNS_PORT`)
- **Default**: `53`
- **Description**: RFC 1035 classic DNS port (shared by both UDP and TCP DNS listeners). Binding privileged port 53 on Linux requires root or `CAP_NET_BIND_SERVICE`.

#### `SERVERFULL_DOT_PORT`
- **Default**: `853`
- **Description**: RFC 7858 DNS over TLS port.

#### `SERVERFULL_HTTP_PORT` & `SERVERFULL_HTTPS_PORT`
- **Default**: `10080` (HTTP) & `10443` (HTTPS)
- **Description**: Web Dashboard and DoH query ports. HTTPS is automatically enabled when valid TLS certificates are mounted via `SERVERFULL_TLS_CERT_PATH` and `SERVERFULL_TLS_KEY_PATH`.

#### `SERVERFULL_DOT_DOMAIN`
- **Default**: Empty string `""` (commented out in `.env.serverfull`; set e.g. `dns.example.com` when enabling DoT)
- **Description**: Base domain for DoT and Android Private DNS routing. Requires a wildcard DNS record (`*.your.domain`) and valid wildcard TLS certificate.
