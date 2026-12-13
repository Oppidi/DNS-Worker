# Threat model: DNS Worker
<!-- threat-model-format: 1 -->

## System
DNS Worker is a multi-tenant protective DNS (DoH, DoH3, DoT, UDP/TCP DNS) and Web Dashboard service deployed on Cloudflare Workers (Edge/D1/DO) or standalone Serverfull runtimes (Bun/Node with local SQLite or Turso). Operators run it as a personal or team DNS gateway exposed to the public Internet `(assumed)`. Tests (`test/`), documentation (`docs/`), and setup helpers (`scripts/`) do not ship as runtime request handlers.

## Principals
- P1 Anonymous Internet Client: unauthenticated remote caller. Controls: HTTP requests, headers, query parameters, DoH/DNS packets, and login/recovery payloads. Trusted for: nothing.
- P2 Access Point DNS Client: client holding an Access Point token (`ACCESS_KEY_REGEX`) or querying DoT SNI (`<key>.domain`). Controls: DNS query packets, EDNS/ECS options, and HTTP DoH framing. Trusted for: DNS resolution under its bound profile only.
- P3 Authenticated Standard User: signed-in non-admin user (`role: 'user'`) with a valid active session JWT and CSRF cookie/header. Controls: owned profiles, access points, filtering rules, custom lists, E2EE public keys, and own MFA/passkey settings. Trusted for: own tenant resources (`profile.owner_id === user.id`).
- P4 Authenticated Admin User: signed-in administrator (`role: 'admin'`). Controls: invite codes, user lifecycle, global system settings, filter distribution, and Serverfull database snapshots. Trusted for: administrative control-plane operations (still excluded from reading other users' private profile configs/logs via `RBAC.canAccessProfile`).
- P5 Trusted Reverse Proxy / Cloudflare Edge: upstream HTTP forwarder connecting from loopback/RFC1918/Cloudflare IPs or `TRUSTED_PROXIES` (`isTrustedProxySocket`). Controls: `CF-Connecting-IP`, `X-Forwarded-For`, `X-Forwarded-Proto`. Trusted for: client IP and outer TLS protocol attribution only when the peer socket IP is trusted.
- P6 External DNS Upstream & Filter List Origin: third-party resolvers and HTTP filter list servers configured by users/operators. Controls: HTTP status/headers/redirects, list text payloads, and DNS wire answers. Trusted for: DNS answers for requested queries within size and SSRF bounds.

## Assets
- A1 Authentication Credentials & Signing Keys: `JWT_SECRET`, `KEK_v<N>`, session refresh tokens, password hashes, TOTP secrets/recovery keys, WebAuthn credentials, and active sessions. Breach grants account takeover or mass token forgery.
- A2 Tenant Profile Isolation & Filtering Integrity: per-user profiles, rules, access keys, and DNS resolution decisions. Breach permits cross-tenant data access, rule tampering, or unauthorized filter bypass.
- A3 DNS Query Privacy & Zero-Knowledge E2EE Logs: E2EE ML-KEM-1024 ciphertexts, KEM encapsulated keys, client IP metadata, and resolved domain histories. Breach leaks user browsing history.
- A4 Host Network Boundary & Serverfull Runtime Integrity: internal VPC/loopback services (SSRF protection), SQLite database snapshots, TLS private keys, and host process/filesystem in Serverfull mode.
- A5 Service Availability: DoH/UDP/DoT availability and failover (`FAIL_OPEN_UPSTREAM`) under untrusted packet floods or oversized list syncs.

## Wanted
- W1 Unauthenticated or cross-tenant access to profiles, logs, rules, access points, MFA settings, or admin endpoints. Where: S2, S3. Why: breaks tenant isolation or admin control plane `(assumed)`.
- W2 Authentication, session lock/PIN, MFA (TOTP/Passkey/Recovery), RTR refresh, or CSRF bypass leading to privilege escalation or session hijack. Where: S2, S3. Why: compromises A1 and enables account takeover `(assumed)`.
- W3 Server-Side Request Forgery (SSRF), DNS rebinding, path traversal, or command/SQL injection reachable by anonymous or tenant-level principals. Where: S3, S4, S5. Why: exposes A4 internal network services or host files `(assumed)`.
- W4 Plaintext leakage, key-binding bypass (AAD/HKDF), or downgrade in E2EE logs, KEK envelope encryption, or strict `FORCE_PQC` transport enforcement. Where: S1, S3, S4. Why: breaks A3 confidentiality and stated PQC guarantees `(assumed)`.
- W5 Unbounded resource consumption or crash triggered by a single unauthenticated DNS/DoH/HTTP request or malformed wire packet. Where: S1, S4. Why: disrupts DNS resolution availability `(assumed)`.

## Not wanted
- (Empty for initial draft; owners to populate with accepted risks or out-of-scope classes after reviewing findings.)

## Validation
- V1 Every candidate must trace concrete input from a named principal (`P1`–`P6`) through an actual entry point (`src/router/`, `src/api/`, `src/serverfull/`, `src/pipeline/`) to the missing/bypassed control and concrete security impact.
- V2 Findings affecting auth, SSRF, crypto, or transport invariants must be verifiable without weakening `isSafeUrlWithDnsCheck`, `RBAC`, or CSRF guards (e.g., via `npm run test`, `npx tsx test/test_http3_transport.ts`, `npx tsc --noEmit`).

## Surfaces
### S1 Public Web, DoH & Classic DNS Entry
- paths: `src/index.ts`, `src/app.ts`, `src/router/index.ts`, `src/router/assets.ts`, `src/router/runtimeConfig.ts`, `src/api/doh.ts`, `src/api/mapData.ts`, `src/serverfull/udp.ts`, `src/serverfull/tcp.ts`, `src/serverfull/dot.ts`, `src/serverfull/http.ts`, `src/serverfull/http/**`, `src/utils/linuxSetup.ts`
- reached by: P1, P2, P5
- input: HTTP requests, `Host`/proxy headers, DoH GET `?dns=` / POST wire packets, DoT/UDP/TCP DNS frames, and `/setup.sh?key=`.
- invariants:
  - I1 Only proxies passing socket validation may supply forwarded client IP/protocol. Enforced: `src/serverfull/http/clientIp.ts` `isTrustedProxySocket`, `src/serverfull/http/handler.ts` `createHttpRequestHandler`.
  - I2 Every HTTP response applies hardened CSP, `X-Frame-Options: DENY`, and security headers. Enforced: `src/lib/middleware.ts` `applySecurityHeaders`, `src/router/index.ts` `finalizeResponse`.
  - I3 Strict `FORCE_PQC=true` rejects plaintext HTTP/UDP/TCP/HTTP-1.x and non-MLKEM peers. Enforced: `src/serverfull/bootstrap/transports.ts` `startServerfullTransports`, `src/serverfull/http/handler.ts` `isForcePqcEnabled`.
- sinks: DoH/DoT/UDP parsing, `setup.sh` script interpolation (`ACCESS_KEY_REGEX`, origin regex), HTTP redirect construction, cache keys.

### S2 Authentication, Sessions, MFA & Account Recovery
- paths: `src/api/auth.ts`, `src/api/auth/**`, `src/lib/auth.ts`, `src/lib/jwt.ts`, `src/lib/preauth.ts`, `src/lib/session.ts`, `src/lib/totp.ts`, `src/lib/webauthn/**`, `src/lib/cookies.ts`, `src/lib/middleware.ts`, `src/api/account/security/**`, `src/api/account/sessions.ts`, `src/api/account/personal.ts`, `src/models/session.ts`, `src/models/passkey.ts`, `src/models/user/**`
- reached by: P1, P3, P4
- input: credentials, HMAC/PBKDF2 login challenges, TOTP codes, recovery mnemonics, WebAuthn assertions/attestations, refresh cookies, PIN unlock payloads, and Turnstile tokens.
- invariants:
  - I4 All non-public `/api/*` routes require verified non-paused active session JWT and CSRF double-submit token on state-changing methods. Enforced: `src/router/api.ts` `handleApiRouter`, `src/lib/middleware.ts` `getCurrentUser`, `validateCsrf`.
  - I5 WebSocket tickets (`ws_ticket:`) and snapshot download JWTs are short-lived, scope-bound, and single-use/role-checked. Enforced: `src/lib/middleware.ts` `getCurrentUser`, `src/api/profiles/logs.ts`.
  - I6 Recovery keys use 128-bit BIP39 entropy with checksum validation and salted hashing; preauth/refresh enforce atomic locks and rotation grace windows. Enforced: `src/lib/crypto/bip39.ts`, `src/lib/preauth.ts` `withTokenLock`.
- sinks: JWT minting/verification, session creation/rotation, `totp_secret`/`totp_recovery_keys` storage, WebAuthn verification.

### S3 Multi-Tenant Profiles, Logs, E2EE & Admin Control Plane
- paths: `src/router/api.ts`, `src/api/profiles.ts`, `src/api/profiles/**`, `src/api/accessPoints.ts`, `src/api/account.ts`, `src/api/account/admin.ts`, `src/api/account/admin/**`, `src/api/account/e2ee.ts`, `src/api/account/user_lists.ts`, `src/api/account/me.ts`, `src/api/system.ts`, `src/lib/rbac.ts`, `src/lib/crypto/**`, `src/utils/envelope.ts`, `src/models/**`, `src/do/**`
- reached by: P3, P4
- input: profile IDs, access point tokens, filter rules, custom subscription URLs, E2EE public keys, admin database/snapshot requests, and system settings.
- invariants:
  - I7 Profile endpoints enforce ownership (`profile.owner_id === user.id`) with uniform 404 on mismatch; `/api/admin/*` strictly enforces `RBAC.isAdmin(user)`. Enforced: `src/api/profiles.ts` `handleProfilesRequest`, `src/api/account.ts` `handleAccountRequest`, `src/lib/rbac.ts`.
  - I8 TOTP secrets/recovery keys use HKDF-SHA256 KEK + per-record AES-256-GCM DEK bound with `${userId}:...` AAD; log E2EE requires valid 1568-byte ML-KEM-1024 public keys and scrubs sensitive plaintext before batching. Enforced: `src/utils/envelope.ts`, `src/lib/crypto/e2ee.ts` `isValidE2eePublicKey`, `src/pipeline/logBatcher.ts`.
- sinks: parameterized SQL queries (`this.db.prepare`), E2EE key binding, admin snapshot download/restore, `list_url` storage.

### S4 DNS Resolution Pipeline, Upstream Transport & External List Sync
- paths: `src/pipeline/**`, `src/utils/http2Client.ts`, `src/utils/http3Client.ts`, `src/utils/validator.ts`, `src/utils/listFetcher.ts`, `src/utils/sync/**`, `src/utils/dns/**`, `src/utils/dnsStamp.ts`, `src/utils/ech/**`, `src/utils/tlsConfig.ts`, `src/utils/geo*.ts`, `src/utils/bloom.ts`, `src/utils/cache.ts`, `src/utils/parser.ts`, `src/utils/sockets.ts`, `src/utils/cidr.ts`, `src/cron.ts`
- reached by: P2, P3, P6
- input: DNS wire queries, configured upstream URLs/Stamps (`https://`, `tls://`, `sdns://`), HTTP redirects, and remote blocklist files.
- invariants:
  - I9 Outbound upstream connections and list sync fetches must validate public IP addresses live via DNS lookup (`safeNodeDnsLookup` / `isSafeUrlWithDnsCheck`) to prevent SSRF and DNS rebinding. Enforced: `src/utils/validator.ts`, `src/utils/http2Client.ts`, `src/utils/http3Client.ts`, `src/pipeline/resolver/transport.ts`, `src/utils/listFetcher.ts`.
  - I10 List syncing bounds total rules, bytes, and HTTP redirects (`MAX_REDIRECTS = 5`) and enforces HTTPS-only when `FORCE_PQC=true`. Enforced: `src/utils/listFetcher.ts`.
- sinks: `node:quic` (`Http3SessionPool`), `node:http2` (`Http2SessionPool`), TLS sockets, `fetch()`, Bloom filter compilation, DNS wire packet codec.

### S5 Serverfull Daemon, CLI, Snapshots & Host Services
- paths: `src/serverfull/**`, `src/lib/turso/**`, `src/constants/**`, `src/lib/accessKeyRegistry.ts`, `src/lib/activeDns.ts`, `src/lib/adguard/**`, `src/lib/demo*.ts`, `src/lib/filtering.ts`, `src/lib/httpVersion.ts`, `src/utils/memory.ts`, `src/utils/sql.ts`, `src/types.ts`
- reached by: P4 (plus local operator CLI)
- input: CLI arguments, `.env`/`.env.serverfull`, SQLite/Turso queries, systemd/Task Scheduler unit paths, snapshot filenames.
- invariants:
  - I11 Snapshot management and config commands sanitize filenames/paths against traversal and enforce admin JWT + session checks for remote downloads. Enforced: `src/serverfull/snapshot/**`, `src/lib/middleware.ts`, `src/api/account/admin/database.ts`.
- sinks: SQLite `WAL` snapshot subprocess (`spawn`), `systemd`/`schtasks` installation, `checkEnv` runtime handoff (`spawn`).

## Global invariants
- G1 Multi-tenant profile data isolation holds across users AND admins (`RBAC.canAccessProfile` checks `owner_id === user.id`). Enforced: `src/lib/rbac.ts`, `src/api/profiles.ts`.
- G2 No outbound HTTP/DoH/DoT/list-sync target may resolve to loopback, RFC1918, link-local, CGNAT, or ULA ranges in Serverfull runtimes. Enforced: `src/utils/validator.ts` `isSafeUrlWithDnsCheck`, `safeNodeDnsLookup`.
- G3 State-changing authenticated API requests require CSRF token verification alongside session JWT validation (`PAUSED_ALLOWED_ROUTES` strictly bounded when session is PIN-locked). Enforced: `src/router/api.ts` `handleApiRouter`.
