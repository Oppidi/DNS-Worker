---
title: Standalone Server / VPS Guide
description: Deploy and operate DNS Worker independently on Linux, macOS, or Windows hosts via Node.js/Bun with native UDP 53, DoT 853, HTTP 10080, and HTTPS 10443 listeners.
---

**DNS Worker** runs independently of Cloudflare Workers on Linux, Windows, or macOS hosts in Serverfull mode, serving classic UDP/TCP `53`, DoT `853`, and DoH / Web Dashboard (`10080` / `10443`).

## System Requirements
- **Runtime (Node.js / Bun)**:
  - **Node.js**: `>= 22.5.0` (Recommended LTS with built-in `node:sqlite`)
  - **Bun**: `>= 1.4.0` (Supported; auto-selected when `--runtime auto` and `--workers 1`, with built-in `node:sqlite` compatibility layer)
- **Memory**: Minimum 256MB RAM (512MB+ recommended)
- **Network Ports**:
  - UDP/TCP 53 (Classic DNS, optional)
  - TCP 853 (DoT RFC 7858, optional, requires wildcard certificate; DDR also advertises DoQ compatibility)
  - TCP 10080 (HTTP Web Dashboard & DoH)
  - TCP 10443 (HTTPS Web Dashboard & DoH, optional, requires certificate)

---

## Quick Start via CLI (npm, Recommended)

Running DNS Worker via npm on physical servers, VPS instances, and local workstations executes directly on the host OS for minimal memory footprint and native network I/O, and includes a cross-platform background service manager.

### 1. Global Installation & Launch

Install globally via npm and start immediately:

```bash
# Install CLI globally
npm install -g dns-worker

# Initialize standard default .env configuration file
dns-worker config init

# Start the resolver daemon
dns-worker
```

Or run on-demand with zero permanent installation via `npx`:

```bash
npx dns-worker
```

Once running, navigate to `http://localhost:10080` (or `http://<your-server-ip>:10080`) in your web browser to access the Web Dashboard and complete initial setup.

### 2. Common CLI Commands

The DNS Worker CLI includes integrated tools for configuration, health inspection, and maintenance:

```bash
# View active service and database runtime status
dns-worker status

# Inspect, initialize, edit, or sync active .env configuration
dns-worker config show
dns-worker config init
dns-worker config edit
dns-worker config sync

# Inspect active ECH cryptographic configuration and outer SNI
dns-worker ech

# Select runtime engine or multi-worker concurrency
dns-worker --runtime auto --workers 2

# Restore default .env configuration and wipe database (factory reset)
dns-worker reset
```

### 3. One-Click Background Service Setup

To keep DNS Worker running in the background across system reboots with automatic crash recovery, register it as a system daemon:

- **Linux (systemd)**:
  ```bash
  # Install as a systemd service
  sudo dns-worker service install

  # Start and check service status
  sudo dns-worker service start
  sudo dns-worker service status
  ```
- **Windows (Scheduled Task)**:
  ```powershell
  # Install as an Administrator scheduled task service
  dns-worker service install
  dns-worker service status
  ```

For more service management options, see [Background Service Management](/DNS-Worker/deployment/service/).

---

## Directory Standards

DNS Worker automatically manages standard persistent directories:

- **Linux**:
  - Configuration: `/etc/dns-worker/.env` (unprivileged user fallback when `/etc/dns-worker` is not writable: `~/.config/dns-worker/.env`)
  - Database: `/var/lib/dns-worker/dns_worker.sqlite` (unprivileged user fallback when `/var/lib/dns-worker` is not writable: `~/.local/share/dns-worker/dns_worker.sqlite`)
- **macOS**:
  - Configuration & Data: `~/Library/Application Support/DNS-Worker/` (`.env` and `dns_worker.sqlite`)
- **Windows**:
  - Configuration & Data: `%ProgramData%\DNS-Worker\` (e.g. `C:\ProgramData\DNS-Worker\.env`)

On startup, DNS Worker loads **only the single highest-priority active `.env` file** (`--db` parent `.env` -> CWD `./.env` -> platform default) and automatically appends any new template blocks added in updates without overwriting your existing values. Manage configuration with the CLI:
```bash
# View active configuration path and Loaded Config Files summary
dns-worker config show

# Open the active Loaded Config File in your default editor ($VISUAL / $EDITOR / nano / vi / notepad)
dns-worker config edit

# Append missing template blocks manually or preview changes with --dry-run
dns-worker config sync --dry-run

# Initialize a clean standard .env file
dns-worker config init
```

---

## Docker Deployment (Beta)

DNS Worker provides an official containerized workflow powered by **Bun LTS** (`oven/bun:1-slim`) for a compact container image.

### Quick Run with Docker

Run the container in detached mode with persistent volumes for database, configuration, and TLS certificates:

```bash
docker run -d \
  --name dns-worker \
  --restart unless-stopped \
  -p 53:53/udp \
  -p 53:53/tcp \
  -p 853:853/tcp \
  -p 80:80/tcp \
  -p 443:443/tcp \
  -v dns_worker_data:/var/lib/dns-worker \
  -v dns_worker_config:/etc/dns-worker \
  -v /etc/letsencrypt/live/dns.example.com:/etc/ssl/dns-worker:ro \
  hugokoo/dns-worker:latest
```

> [!TIP]
> **HTTPS Auto-Redirection & Cert Paths**: Direct use of plain HTTP is not recommended in production. When `fullchain.pem` and `privkey.pem` are mounted directly inside `/etc/ssl/dns-worker` (or referenced via `SERVERFULL_TLS_CERT_PATH` and `SERVERFULL_TLS_KEY_PATH` if you mount all of `/etc/letsencrypt` where certs sit under `live/<domain>/`), DNS Worker activates HTTPS on port 443 and redirects port 80 HTTP traffic to HTTPS (`301`/`307`). Note that Certbot `live/<domain>/privkey.pem` is typically a symlink into `/etc/letsencrypt/archive/`; if binding `/etc/letsencrypt`, pass `-v /etc/letsencrypt:/etc/letsencrypt:ro` and set `SERVERFULL_TLS_*_PATH` explicitly.

### Docker Volume & Port Reference

- **Ports**:
  - `53:53/udp` & `53:53/tcp`: Classic DNS (RFC 1035)
  - `853:853/tcp`: DNS over TLS (DoT, RFC 7858; DDR advertises DoQ/DoT compatibility)
  - `80:80/tcp`: HTTP Web Dashboard (auto-redirects to HTTPS 443 when TLS certs are configured)
  - `443:443/tcp`: HTTPS Web Dashboard & DoH
- **Volumes**:
  - `/var/lib/dns-worker`: Holds persistent SQLite database (`dns_worker.sqlite`) and auto-generated JWT secrets.
  - `/etc/dns-worker`: Mount host directory to provide custom `.env` configuration file.
  - `/etc/ssl/dns-worker`: Mount directory containing `fullchain.pem` and `privkey.pem` directly for automatic discovery and HTTPS/DoT activation.

---

## Ports & Network Configuration

Customize listening ports in `/etc/dns-worker/.env`:

```ini
# Bind host address (0.0.0.0 for all interfaces, 127.0.0.1 for local loopback only)
SERVERFULL_HOST=0.0.0.0

# Port configuration
SERVERFULL_UDP_PORT=53
SERVERFULL_DOT_PORT=853
SERVERFULL_HTTP_PORT=10080
SERVERFULL_HTTPS_PORT=10443

# Disable specific services if desired
SERVERFULL_DISABLE_HTTPS=false
```

---

## Common `.env` Variables

In addition to listening ports and TLS paths, `.env` supports shared resolver fallback, quotas, retention, and optional demo flags:

```ini
# Fail-open upstream used for unbound Access Points (profile_id = null) or fallback
FAIL_OPEN_UPSTREAM=tls://no-ads-malware-typo.freedns.controld.com

# Quotas & retention limits
MAX_PROFILES_PER_USER=10
MAX_ACCESS_POINTS_PER_PROFILE=100
MAX_LOG_RETENTION_DAYS=360
DNS_CACHE_SIZE=20000

# Demo Mode (uppercase keys required)
# Enables Demo Mode badge, masks client telemetry, normalizes URLs to DEMO_DOMAIN,
# and populates multi-device APs, rules, external lists, logs, and all-range /stats analytics.
DEMO_MODE=false
DEMO_DOMAIN=dns.worker.domain
```

---

## Reverse Proxy with Caddy or Nginx (Port 10080)

In production setups, in addition to binding port `10080` directly or using built-in HTTPS on port `10443`, **we strongly recommend placing a modern reverse proxy like Caddy or Nginx in front of DNS Worker**. The reverse proxy handles automated SSL certificate issuance and renewal on standard port `443` while forwarding requests to `http://127.0.0.1:10080`.

> [!TIP]
> When using a reverse proxy, set `SERVERFULL_DISABLE_HTTPS=true` to save resources, and optionally set `SERVERFULL_HOST=127.0.0.1` to restrict access strictly to the local loopback.

### Option 1: Caddy Reverse Proxy (Recommended)

Caddy natively provisions and renews Let's Encrypt / ZeroSSL certificates automatically, enabling preferred HTTP/3 (QUIC) on UDP port 443 by default while maintaining seamless HTTP/2 compatibility. Edit `/etc/caddy/Caddyfile`:

**Standard Setup (Direct client access to Caddy, no CDN proxy in front):**

```caddy
dns.example.com {
    reverse_proxy 127.0.0.1:10080 {
        header_up X-Real-IP {remote_host}
        header_up -CF-Connecting-IP
        header_up -True-Client-IP
        header_up X-Http-Version {http.request.proto}
    }
}
```

**Cloudflare Proxy + Caddy Setup (Cloudflare orange-cloud CDN in front of Caddy):**

```caddy
{
    servers {
        trusted_proxies static 173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22 2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32
        client_ip_headers CF-Connecting-IP X-Forwarded-For
    }
}

dns.example.com {
    reverse_proxy 127.0.0.1:10080 {
        header_up X-Real-IP {client_ip}
        header_up CF-Connecting-IP {client_ip}
        header_up X-Http-Version {http.request.proto}
    }
}
```

> [!WARNING]
> **Avoid `{remote_host}` overrides behind Cloudflare**: When Cloudflare Proxy is enabled in front of Caddy, Caddy's `{remote_host}` is Cloudflare's edge IP (e.g. `104.22.x.x`, `172.70.x.x`, `162.158.x.x`), NOT the end client. Never set `header_up CF-Connecting-IP {remote_host}` or `header_up X-Forwarded-For {remote_host}` behind Cloudflare—doing so overwrites Cloudflare's genuine `CF-Connecting-IP` header and causes DNS Worker to log Cloudflare proxy IPs instead of real client IPs. Caddy automatically sets `Host`, `X-Forwarded-Proto`, and `X-Forwarded-For` without manual `header_up` overrides.

> [!NOTE]
> - `header_up X-Http-Version {http.request.proto}` forwards the client's actual HTTP/2 or HTTP/3 protocol to DNS Worker so RFC 8484 §5.2 checks succeed over the local `127.0.0.1:10080` HTTP/1.1 proxy hop instead of returning `505 HTTP Version Not Supported`. DNS Worker automatically trusts loopback and RFC 1918 private networks (such as Docker bridge IPs); only add a proxy IP to `TRUSTED_PROXIES` in `.env` if Caddy runs on an external public IP.
> - In the Standard Setup above, `header_up -CF-Connecting-IP` and `header_up -True-Client-IP` strip client-supplied headers so direct visitors cannot spoof their IP. In the Cloudflare + Caddy Setup, Caddy validates the incoming socket against Cloudflare CIDRs and resolves `{client_ip}` from `CF-Connecting-IP` (or falls back to `{remote_host}` if accessed directly).

Reload Caddy to apply:
```bash
sudo systemctl reload caddy
```

### Option 2: Nginx Reverse Proxy

For Nginx, add the following server block to your site configuration (e.g. `/etc/nginx/sites-available/dns-worker`):

```nginx
server {
    listen 80;
    server_name dns.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name dns.example.com;

    ssl_certificate /etc/letsencrypt/live/dns.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/dns.example.com/privkey.pem;

    # DoH & Web Dashboard proxy
    location / {
        proxy_pass http://127.0.0.1:10080;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Http-Version $server_protocol;

        # WebSocket support for real-time dashboard updates
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
```

Test and reload Nginx:
```bash
sudo nginx -t && sudo systemctl reload nginx
```

> [!NOTE]
> **Client IP Passthrough**: Ensure your reverse proxy passes `X-Real-IP` and `X-Forwarded-For` headers so DNS Worker records genuine client IPs in query logs, geo lookups, and rate limiters instead of the local proxy loopback `127.0.0.1`.

---

## Maintenance & Factory Reset

To restore the system to its initial pristine state, use the `reset` command:

```bash
# Interactive reset (prompts for confirmation)
dns-worker reset

# Automated non-interactive reset (force)
dns-worker reset --force
```

This operation will:
1. Revert `/etc/dns-worker/.env` (and `./.env` in the current working directory if present) to the default `.env` template.
2. Clear the SQLite database and re-apply all migrations from scratch.

---

## Next Steps

- [Configure Linux systemd Background Service](/DNS-Worker/deployment/service/)
- [Configure Let's Encrypt TLS Certificates for HTTPS & DoT](/DNS-Worker/advanced/tls-certs/)
