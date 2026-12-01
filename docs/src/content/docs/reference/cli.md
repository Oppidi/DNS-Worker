---
title: CLI Reference
description: Complete command and flag reference for the dns-worker CLI covering foreground flags (ports 53, 853, 10080, 10443), status diagnostics, config templates, factory reset, and systemd/Windows service lifecycle.
---

The **DNS Worker CLI (`dns-worker`)** starts standalone DNS/HTTP/DoT listeners, manages `/etc/dns-worker/.env` configuration files, inspects runtime health, and registers OS background services. Install globally with `npm install -g dns-worker` (or `bun install -g dns-worker`). Configuration precedence follows **CLI flags > environment / `.env` > built-in defaults**.

| Command | Purpose | Typical Use |
| :--- | :--- | :--- |
| `dns-worker [options]` | Start DNS / HTTP / DoT server in foreground | Direct host run or container entrypoint |
| `dns-worker status` | Check listeners, TLS certs, and SQLite health | Diagnose UDP/TCP 53 / DoT 853 readiness |
| `dns-worker ech [options]` | Display active ECH config, outer SNI, and RR records | Inspect ECH & DDR signaling parameters |
| `dns-worker config <subcommand>` | Inspect, edit, sync, initialize, or print `.env` | Configure Serverfull environment files |
| `dns-worker reset [--force\|-y]` | Restore default config and re-apply migrations | Wipe local state cleanly |
| `sudo dns-worker service <action>` | Manage Linux `systemd` or Windows Task Scheduler | Production daemon & boot autostart |
| `dns-worker help` | Display help message and available flags | Print CLI command and env var reference |

## Main Daemon

```bash
dns-worker [options]
```

Runs DNS Worker in the foreground. Command line flags override `.env` settings:

### Server, Network & Protocol Flags
- `-h, --host <address>`: Network interface address to bind (default: `0.0.0.0`)
- `-p, --port, --http-port <number>`: Plain HTTP Web Dashboard & DoH port (default: `10080`)
- `--https-port <number>`: HTTPS Web Dashboard & DoH port (default: `10443`)
- `--disable-https`: Disable HTTPS Web Dashboard server
- `--dns-port <number>`: Classic UDP & TCP DNS port (default: `53`)
- `--dot-port <number>`: DoT (DNS over TLS) port (default: `853`)
- `--dot-domain <domain>`: Base domain name for DoT & HTTPS service (e.g. `dns.example.com`)
- `--disable-udp`: Disable Classic UDP DNS server
- `--disable-tcp`: Disable Classic TCP DNS server
- `--disable-dot`: Disable DoT server
- `--ech-enabled <boolean>`: Enable or disable ECH broadcast (`true`/`false`, default: `true`)
- `--ech-config <base64>`: Custom Base64-encoded `ECHConfigList`
- `--ech-fronting-domain <domain>`: ECH outer SNI fronting domain (default: `cloudflare-ech.com`)
- `--min-http-version <ver>`: Minimum allowed HTTP version for DoH (`1.0`, `1.1`, `2`, `3`; default: `1.1`)

### Database, Cache & Runtime Flags
- `--database-service, --db-service <D1|Turso|File>`: Database engine (default: `File` in Serverfull, `D1` in Serverless)
- `--db <path>`: SQLite database file path
- `--turso-url <url>`: Turso / libSQL database URL (e.g. `libsql://your-db.turso.io`)
- `--turso-token <token>`: Turso database authorization token
- `--default-profile <key>`: Default Profile Key or Access Point Token for standard UDP/TCP queries
- `-w, --workers <count|auto>`: Worker process count for multi-core scaling (default: `1`; `auto` for CPU cores)
- `--dns-cache-size <number>`: In-memory DNS resolution cache capacity (default: `20000`)
- `--runtime <auto|node|bun>`: Execution runtime engine (default: `auto`; prefers Bun >= `1.4.0` when `--workers=1` with Node.js fallback)

### Utility, Reset & Service Flags
- `-s, --status`: Display service and database runtime status
- `-f, --force, -y, --yes`: Overwrite target `.env` with `config init --force` or bypass confirmation on `reset`
- `--dry-run`: Preview pending template blocks on `config sync` without writing changes
- `-u, --user <username>`: User account to run background service as
- `-v, --version`: Display package version number
- `--help`: Display CLI help menu

*(Internal package install lifecycle hooks also invoke `dns-worker postinstall` when installed globally via npm.)*

---

## Status & ECH Diagnostics: `status` / `ech`

```bash
dns-worker status
dns-worker ech [--ech-fronting-domain <domain>]
```

Inspects active listeners, port availability, TLS certificate validity, SQLite database connectivity, and synthesized RFC 9460 ECH configuration.

---

## Configuration Management: `config`

```bash
# Print active configuration and Loaded Config Files summary
dns-worker config show

# Open the active .env file in the default editor ($VISUAL / $EDITOR / nano / vi / notepad)
dns-worker config edit [path]

# Append missing configuration blocks from newer templates (supports --dry-run)
dns-worker config sync [path] [--dry-run]

# Print absolute path of active .env file
dns-worker config path

# Scaffold clean .env template in standard directory (or custom [path]; use --force to overwrite)
dns-worker config init [path] [--force]

# Print raw default template
dns-worker config template
```

---

## Factory Reset: `reset`

```bash
# Interactive factory reset (prompts for secondary confirmation)
dns-worker reset

# Force reset without interactive confirmation (CI/automation)
dns-worker reset --force
# or
dns-worker reset -y
```

Restores the system to factory defaults:
- **Restores Configuration**: Overwrites `.env` with the factory default configuration template.
- **Wipes Database**: Permanently drops all tables and unlinks the SQLite database files (`*.sqlite`, `*-wal`, `*-shm`).
- **Reapplies Migrations**: Automatically runs all D1/SQLite schema migrations from scratch, producing a pristine empty database ready for first-time onboarding.
- **Two-Step Safety Confirmation**: In interactive mode, prompts the user for `yes` (or `y`) confirmation to prevent accidental data loss in production environments.

---

## Service Lifecycle: `service`

```bash
# Install system service (optional --user <username>)
sudo dns-worker service install [--user <username>]

# Control service execution
sudo dns-worker service start
sudo dns-worker service stop
sudo dns-worker service restart

# Enable / Disable autostart on system boot
sudo dns-worker service enable
sudo dns-worker service disable

# Live diagnostics & logs
sudo dns-worker service status
sudo dns-worker service logs

# Completely remove service
sudo dns-worker service uninstall
```
