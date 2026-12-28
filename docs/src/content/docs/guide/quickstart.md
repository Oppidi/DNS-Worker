---
title: Quick Start
description: "Two deployment paths for DNS Worker: Cloudflare Workers + D1 Serverless DoH via Wrangler CLI, or standalone Serverfull Node.js/Bun daemon with UDP/TCP port 53 and Web Dashboard on port 10080."
---

**DNS Worker** supports two deployment workflows: **Cloudflare Workers Serverless Mode** for managed edge DoH endpoints, and **Serverfull Standalone Mode** for self-hosted servers requiring native UDP/TCP port 53 or Android DoT port 853.

| Deployment Mode | Prerequisites | Setup Commands | Default Endpoint |
| :--- | :--- | :--- | :--- |
| **Cloudflare Workers** | Cloudflare account, Node.js, `wrangler` | `npm run db:setup && npx wrangler secret put JWT_SECRET && npm run deploy` | `https://<worker>.workers.dev` |
| **Serverfull (CLI)** | `Node.js >= 22.5` or `Bun >= 1.4` | `npm install -g dns-worker && sudo dns-worker config init && sudo dns-worker` | `http://localhost:10080` · `127.0.0.1:53` |

---

## Method 1: Deploy to Cloudflare Workers (Serverless - Recommended)

Deploy across Cloudflare's edge network without maintaining host operating systems or background daemons.

### 1. Clone & Install Dependencies
```bash
git clone https://github.com/Oppidi/DNS-Worker.git
cd DNS-Worker
npm install
```

### 2. Create Cloudflare D1 Database & Configure `wrangler.toml`
```bash
# Log in to Cloudflare via Wrangler CLI
npx wrangler login

# Create D1 database for DNS Worker
npm run db:setup
```
Replace the placeholder `database_id` in `wrangler.toml` under `[[d1_databases]]` with your created ID:
```toml
[[d1_databases]]
binding = "DB"
database_name = "dns_worker_db"
database_id = "your-database-id-here"
```

### 3. Configure `JWT_SECRET` & Deploy
`JWT_SECRET` is required for signing authentication tokens (minimum 32 random characters recommended):
```bash
# 1. Store the JWT signing secret as a Worker Secret
npx wrangler secret put JWT_SECRET

# 2. Build Web Dashboard, apply production D1 migrations, and deploy Worker
npm run deploy
```

> **Note**: `npm run deploy` runs `npm run build && npm run db:migrate:prod && wrangler deploy`. Use `npm run deploy:skipdb` if migrations are already applied.

After deployment, the DNS resolution endpoint and Web Dashboard are available at `https://<your-worker>.workers.dev` (or your custom domain).

---

## Method 2: Standalone Server / VPS (Serverfull - Node.js / Bun)

For raw UDP/TCP port 53 on LAN routers or Android Private DNS on port 853 (requires root/`sudo` on Linux/macOS or an Administrator terminal on Windows for `/etc/dns-worker/.env` writes and privileged ports `53` / `853`):

```bash
# 1. Install CLI globally via npm or bun (prefix with `sudo` if you encounter EACCES)
npm install -g dns-worker
# or: bun install -g dns-worker

# 2. Initialize persistent directory and default configuration
sudo dns-worker config init

# 3. Optional: edit the active .env file in your default editor
sudo dns-worker config edit

# 4. Start DNS Worker daemon (runs on Node.js >= 22.5 or Bun >= 1.4)
sudo dns-worker
```

Access the local management dashboard at `http://localhost:10080` and UDP/TCP DNS at `127.0.0.1:53`.

### Run as a Persistent Background Service (Recommended)
To run DNS Worker continuously in the background with autostart on boot:

```bash
# Install and start the background service (Linux systemd auto-enables boot start & CAP_NET_BIND_SERVICE for ports 53/853;
# on Windows, run `dns-worker service install` in an Administrator terminal to create a SYSTEM /sc onstart scheduled task)
sudo dns-worker service install

# Common service management commands
sudo dns-worker service enable | disable | start | stop | restart | status | logs | uninstall
```

See [Background Service Management](/DNS-Worker/deployment/service/) and [Standalone Server / VPS Guide](/DNS-Worker/deployment/serverfull/) for details.

---

## Next Steps

- [Explore Architecture & Deployment Matrix](/DNS-Worker/deployment/matrix/)
- [Cloudflare Workers Edge Deployment Guide](/DNS-Worker/deployment/cloudflare/)
- [Manage Access Points, Bind Profiles & Configure Client Devices](/DNS-Worker/networking/endpoints/)
- [Configure Let's Encrypt TLS Certificates](/DNS-Worker/advanced/tls-certs/)
