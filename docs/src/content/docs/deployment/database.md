---
title: Database Deployment & Storage Modes
description: Deployment guide for the three database storage engines supported by DNS Worker (Cloudflare D1, Turso / libSQL, and Local SQLite).
---

DNS Worker uses a unified Data Access Layer (DAL) supporting **three database storage engines** across Cloudflare edge locations, self-hosted VPS/Linux servers, Docker containers, and hybrid multi-node deployments.

```mermaid
flowchart TD
    DAL["DNS Worker Data Access Layer (DAL)"]
    D1["Cloudflare D1<br/>(Serverless Default)"]
    TURSO["Turso / libSQL<br/>(Multi-Node Shared)"]
    SQLITE["Local File SQLite<br/>(Serverfull Default)"]

    DAL --> D1
    DAL --> TURSO
    DAL --> SQLITE
```

---

## 1. Storage Modes Comparison Matrix

| Dimension / Mode | Mode 1: Cloudflare D1 | Mode 2: Turso / libSQL | Mode 3: Local File SQLite |
|---|---|---|---|
| **Environment Variable** | `DATABASE_SERVICE="D1"` | `DATABASE_SERVICE="Turso"` | `DATABASE_SERVICE="File"` |
| **Target Runtime** | Cloudflare Workers Edge | **Cross-Platform Universal** (Workers + VPS) | Linux / VPS / Docker / Windows |
| **Storage Medium** | Edge-managed distributed SQLite | libSQL Cloud cluster / self-hosted sqld | Local physical NVMe / SSD disk |
| **Transport Protocol** | In-process Workers context binding | HTTPS / WebSocket (Hrana protocol) | Native VFS file I/O (`node:sqlite`) |
| **Multi-Node Sync** | Cloudflare internal replication | **Strong Real-Time Sync** (Workers & VPS share one DB) | Single host isolated |
| **Outbound Requests** | None (in-process binding) | Outbound HTTPS queries to Turso endpoint | None (zero network traffic) |
| **Schema Migrations** | Executed via `wrangler d1 migrations` | **Auto-applied idempotently on startup/request** | **Auto-applied idempotently on startup** |
| **Operational Effort** | Managed (no server maintenance) | Low (managed cloud DB) | Low (no external dependencies) |

---

## 2. Mode 1: Cloudflare D1 Distributed Database

Cloudflare D1 is Cloudflare's native serverless SQL database built on SQLite, co-located within the same edge data center running your Worker.

### Best For
* Standalone serverless DoH deployments running entirely on Cloudflare infrastructure;
* Managed database operations without provisioning or patching host servers;
* Environments relying solely on Cloudflare Workers and standard free tier quotas.

### Setup & Configuration

#### 1. Create D1 Database
Run Wrangler CLI in your terminal (or create via Cloudflare Web Dashboard):
```bash
# Create production D1 database
npx wrangler d1 create dns_worker_db
```
The CLI will output the database name and a unique `database_id` (UUID format).

#### 2. Configure `wrangler.toml`
Add the D1 database binding in `wrangler.toml`:
```toml
[[d1_databases]]
binding = "DB"
database_name = "dns_worker_db"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
migrations_dir = "migrations"
```

#### 3. Execute Migrations

:::note[Initial Migration Required]
You must apply schema migrations upon initial deployment to initialize user tables, access points, and logging schemas.
:::

```bash
# Local development environment migration
npm run db:migrate:dev

# Remote production Cloudflare D1 migration
npm run db:migrate:prod
```

#### 4. Environment Variable Configuration (Optional)
When running on Cloudflare Workers without `DATABASE_SERVICE` specified, the system automatically defaults to `D1`. You may also explicitly define it:
```toml
[vars]
DATABASE_SERVICE = "D1"
```

---

## 3. Mode 2: Turso / libSQL Cloud Database

Turso is a distributed database powered by **libSQL** (an open-source SQLite fork) that serves HTTP and WebSocket queries via the Hrana pipeline protocol.

### Unified Multi-Node Synchronization
When deploying **both Cloudflare Workers edge instances and self-hosted VPS (Serverfull) instances**:
* D1 cannot be accessed outside Cloudflare Workers;
* Local SQLite files are isolated to individual VPS disks;
* **Turso provides shared state across runtimes**: Hong Kong VPS, Frankfurt VPS, and Cloudflare Workers nodes read and write the same Turso database, yielding **shared user accounts, synchronized custom rules, shared access points, and consolidated query analytics**.

### Setup & Configuration

#### 1. Create a Turso Database
1. Install Turso CLI:
   ```bash
   curl -sSfL https://get.tur.so/install.sh | bash
   ```
2. Authenticate and create a database instance:
   ```bash
   turso auth login
   turso db create dns-worker-db
   ```
3. Retrieve the database URL:
   ```bash
   turso db show dns-worker-db --url
   # Example output: libsql://dns-worker-db-yourorg.turso.io
   ```
4. Generate a persistent Auth Token:
   ```bash
   turso db tokens create dns-worker-db
   # Outputs a JWT authentication token
   ```

#### 2. Configure Cloudflare Workers with Turso
In `wrangler.toml`:
```toml
[vars]
DATABASE_SERVICE = "Turso"
TURSO_DATABASE_URL = "https://dns-worker-db-yourorg.turso.io"
```

:::note[No D1 Binding Required]
When `DATABASE_SERVICE = "Turso"`, the `[[d1_databases]]` section in `wrangler.toml` is **not required** and can be commented out or removed, avoiding static verification errors on accounts without D1 enabled. Local and production migration scripts (`npm run db:migrate:dev` / `npm run db:migrate:prod`) detect this setting and skip D1 operations.
:::

Store your Auth Token as an encrypted secret:
```bash
npx wrangler secret put TURSO_AUTH_TOKEN
# Paste your generated token
```

#### 3. Configure Standalone Server / VPS (Serverfull) with Turso
In `/etc/dns-worker/.env` (or local `.env`):
```ini
DATABASE_SERVICE=Turso
TURSO_DATABASE_URL=libsql://dns-worker-db-yourorg.turso.io
TURSO_AUTH_TOKEN=eyJhbGciOiJFZERTQTEw...your_token
```

Restart your service or binary:
```bash
sudo systemctl restart dns-worker
# or run in the foreground
dns-worker
```

:::tip[Automatic Schema Migrations & Single Source of Truth (SSOT)]
The project treats `migrations/*.sql` as the Single Source of Truth (SSOT). On standalone Node.js environments, the migration runner dynamically discovers and executes SQL files directly from the filesystem. On Cloudflare Workers, pre-build hooks automatically compile them into embedded modules. In either environment, idempotent migrations execute automatically without manual SQL execution.
:::

#### 4. Self-Hosted sqld Alternative
For air-gapped or self-hosted requirements, you can run the open-source `tursodatabase/sqld` daemon via Docker on your private network:
```bash
docker run -d \
  --name sqld \
  -p 8080:8080 \
  -v /data/sqld:/var/lib/sqld \
  -e SQLD_AUTH_JWT_KEY="your_public_key" \
  tursodatabase/sqld:latest
```
Set `TURSO_DATABASE_URL="http://your-sqld-host:8080"` in DNS Worker to run on private infrastructure.

---

## 4. Mode 3: Local File SQLite Database

For single-node deployments requiring local data sovereignty, no cloud dependencies, and offline operation, DNS Worker provides a local SQLite storage engine.

### Architectural Highlights
* **Zero External Dependencies**: Uses the built-in `node:sqlite` module (available in Node.js `>= 22.5.0` and Bun `>= 1.4.0`);
* **WAL Disk I/O**: Configured with `PRAGMA journal_mode = WAL;` and `PRAGMA synchronous = NORMAL;` for concurrent read/write throughput and crash recovery;
* **Local Isolation**: Query logs and credentials reside in a single local `.sqlite` file on disk.

### Default Persistent Paths
* **Linux / systemd**: `/var/lib/dns-worker/dns_worker.sqlite`
* **Windows**: `%ProgramData%\DNS-Worker\dns_worker.sqlite`

### Setup & Configuration

#### 1. Standard Environment Configuration (`.env`)
In `/etc/dns-worker/.env`:
```ini
DATABASE_SERVICE=File

# Optional: Override default database storage path
SERVERFULL_DB_PATH=/var/lib/dns-worker/dns_worker.sqlite
```

#### 2. Docker Container Persistent Volume
When running in Docker, mount the database directory to maintain state across container restarts (the container image defaults to `80` / `443` via `SERVERFULL_HTTP_PORT` / `SERVERFULL_HTTPS_PORT`, or set them to `10080` / `10443`):
```bash
docker run -d \
  --name dns-worker \
  --restart unless-stopped \
  -p 53:53/udp \
  -p 53:53/tcp \
  -p 853:853/tcp \
  -p 80:80/tcp \
  -p 443:443/tcp \
  -v /var/lib/dns-worker:/var/lib/dns-worker \
  -v /etc/dns-worker:/etc/dns-worker \
  hugokoo/dns-worker:latest
```

#### 3. Backup and Disaster Recovery
Back up local SQLite state using either online backup or cold copy:
```bash
# Online hot backup using sqlite3 CLI
sqlite3 /var/lib/dns-worker/dns_worker.sqlite ".backup /backup/dns_worker_$(date +%Y%m%d).sqlite"

# Or copy during maintenance (ensure -wal and -shm files are captured)
cp /var/lib/dns-worker/dns_worker.sqlite /backup/
```

---

## 5. Engine Resolution Priority & Auto-Detection

When DNS Worker starts, the database engine is determined by `getDatabaseService(env, isServerfull)`:

1. **Explicit Priority**: If `DATABASE_SERVICE` (or `DB_SERVICE`) is explicitly defined (`D1`, `Turso`, `File`, case-insensitive), it overrides all defaults;
2. **Credential Inference**: If `DATABASE_SERVICE` is omitted, but valid `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` are present, the system **automatically enables Turso mode**;
3. **Platform Default**:
   * Cloudflare Workers falls back to `D1`;
   * Serverfull (Node.js/Bun/Docker) falls back to `File`.

---

## 6. Troubleshooting & Compatibility

:::caution[Platform Constraints]
* **`DATABASE_SERVICE="File"` is not supported on Cloudflare Workers**: Cloudflare Workers is a stateless serverless environment without persistent block storage.
* **`DATABASE_SERVICE="D1"` is not supported on Standalone VPS (Serverfull)**: D1 is proprietary Cloudflare Workers storage; use `File` or `Turso` on standalone servers.
:::

### 1. Turso Connection Timeout or SSL Error
* **URL Protocol**: DNS Worker automatically handles both `libsql://` and `https://` protocols. If you encounter handshake issues on Workers, prefer specifying `https://...`.
* **Expired Auth Token**: Verify your token validity using `turso db tokens create`. If you receive a `401 Unauthorized` error, generate a new token.

### 2. Linux File Permission Denied (`EACCES`)
* When running as a non-root system user, ensure the data directory is writable:
  ```bash
  sudo mkdir -p /var/lib/dns-worker
  sudo chown -R $USER:$USER /var/lib/dns-worker
  sudo chmod 755 /var/lib/dns-worker
  ```

### 3. Inspecting Database Status
Check current database status and disk usage from the command line:
```bash
dns-worker status
```
The output displays the active database provider (`File`, `Turso`), database path, file size, and record counts.
