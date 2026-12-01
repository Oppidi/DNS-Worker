---
title: CLI 命令手册
description: dns-worker 命令行完整参考手册，涵盖前台守护进程参数（UDP 53、DoT 853、HTTP 10080、HTTPS 10443）、status 诊断、config 配置管理、reset 出厂重置与 service 后台服务管理。
---

**DNS Worker CLI（`dns-worker`）** 用于独立部署模式下启动解析服务、管理 `/etc/dns-worker/.env` 配置、执行运行状态诊断与注册系统级后台服务。通过 `npm install -g dns-worker`（或 `bun install -g dns-worker`）安装后即可使用；配置优先级遵循 **命令行参数 > 环境变量 / `.env` > 内置默认值**。

| 命令 | 用途 | 常用场景 |
| :--- | :--- | :--- |
| `dns-worker [options]` | 在前台启动 DNS / HTTP / DoT 服务 | 调试验证或容器前台入口 |
| `dns-worker status` | 检查端口监听、证书与 SQLite 连通性 | 排查 UDP/TCP 53 / DoT 853 启动异常 |
| `dns-worker ech [options]` | 查看 ECH 配置、外层 SNI 与 DNS RR 记录 | 验证 ECH / DDR 通告参数 |
| `dns-worker config <subcommand>` | 查看、编辑、同步、初始化或导出 `.env` | 管理 Serverfull 配置文件 |
| `dns-worker reset [--force\|-y]` | 恢复默认配置并重建空数据库 | 重置环境或脚本化测试初始化 |
| `sudo dns-worker service <action>` | 管理 Linux `systemd` / Windows 计划任务 | 生产环境守护进程与开机自启 |
| `dns-worker help` | 输出完整命令行参数与环境变量帮助菜单 | 速查 CLI 选项与说明 |

## 主守护进程

```bash
dns-worker [options]
```

在前台直接启动服务。命令行参数拥有最高优先级，可覆盖 `.env` 配置：

### 网络监听与协议参数
- `-h, --host <address>`：监听绑定地址（默认：`0.0.0.0`）
- `-p, --port, --http-port <number>`：HTTP 控制面板与 DoH 端口（默认：`10080`）
- `--https-port <number>`：HTTPS 控制面板与 DoH 端口（默认：`10443`）
- `--disable-https`：停用内置 HTTPS 服务
- `--dns-port <number>`：传统 UDP 与 TCP DNS 端口（默认：`53`）
- `--dot-port <number>`：加密 DoT 端口（默认：`853`）
- `--dot-domain <domain>`：DoT 与 HTTPS 对外基准域名（如 `dns.example.com`）
- `--disable-udp`：停用传统 UDP DNS 服务
- `--disable-tcp`：停用传统 TCP DNS 服务
- `--disable-dot`：停用 DoT 服务
- `--ech-enabled <boolean>`：启用或停用 ECH 通告（`true`/`false`，默认：`true`）
- `--ech-config <base64>`：自定义 Base64 编码的 `ECHConfigList`
- `--ech-fronting-domain <domain>`：ECH 外层 SNI 掩护域名（默认：`cloudflare-ech.com`）
- `--min-http-version <ver>`：DoH 最低允许 HTTP 版本（`1.0`、`1.1`、`2`、`3`，默认：`1.1`）

### 数据库、缓存与运行时参数
- `--database-service, --db-service <D1|Turso|File>`：指定数据库引擎（Serverfull 默认：`File`，Serverless 默认：`D1`）
- `--db <path>`：自定义 SQLite 数据库文件路径
- `--turso-url <url>`：Turso / libSQL 连接 URL（如 `libsql://your-db.turso.io`）
- `--turso-token <token>`：Turso 访问认证 Token
- `--default-profile <key>`：传统 UDP/TCP 查询的默认 Profile Key 或接入点 Token
- `-w, --workers <count|auto>`：多进程并发数（默认：`1`，`auto` 按 CPU 核心数启动）
- `--dns-cache-size <number>`：内存 DNS 缓存容量（默认：`20000`）
- `--runtime <auto|node|bun>`：指定运行引擎（默认：`auto`，单 Worker 下优先选用 Bun >= `1.4.0` 并自动回退 Node.js）

### 工具、重置与服务管理参数
- `-s, --status`：输出运行状态与数据库健康度检查
- `-f, --force, -y, --yes`：覆盖 `config init` 现有文件或跳过 `reset` 交互式确认
- `--dry-run`：搭配 `config sync` 预览待补全字段而不写入磁盘
- `-u, --user <username>`：服务运行系统用户
- `-v, --version`：输出当前版本号
- `--help`：显示帮助菜单

*（另通过 npm 全局安装时，包安装钩子会内部调用 `dns-worker postinstall`。）*

---

## 状态与 ECH 诊断：`status` / `ech`

```bash
dns-worker status
dns-worker ech [--ech-fronting-domain <domain>]
```

检查网络端口监听情况、TLS 证书有效性、SQLite 数据库连通性以及当前合成的 RFC 9460 ECH 配置。

---

## 配置管理：`config`

```bash
# 查看当前激活的配置路径与 Loaded Config Files 摘要
dns-worker config show

# 使用系统默认编辑器（$VISUAL / $EDITOR / nano / vi / notepad）打开当前生效的 .env
dns-worker config edit [path]

# 升级版本后按配置块自动补全 .env 中缺失的环境变量（支持 --dry-run 预览）
dns-worker config sync [path] [--dry-run]

# 输出当前正在生效的 .env 文件绝对路径
dns-worker config path

# 在标准目录（或指定 [path]）生成干净默认 .env 模板（加 --force 覆盖现有文件）
dns-worker config init [path] [--force]

# 输出内置的完整配置模板原始内容
dns-worker config template
```

---

## 恢复出厂重置：`reset`

```bash
# 交互式重置（包含二次确认防误触提示）
dns-worker reset

# 自动化/脚本强制重置（跳过确认提示）
dns-worker reset --force
# 或
dns-worker reset -y
```

将系统完全恢复至初始安装状态：
- **恢复默认配置**：将标准路径下的 `.env` 配置文件强制覆盖恢复为内置默认模板。
- **清空数据库**：安全清空并清理 SQLite 数据库文件（`*.sqlite`、`*-wal`、`*-shm`）。
- **重构全新架构**：从第 1 项迁移起重新完整执行所有数据库 Schema 迁移，生成立即可用的全新空白数据库。
- **二次防误触确认**：在终端交互环境下会要求输入 `yes`（或 `y`）二次确认，防止生产环境误操作导致数据丢失。

---

## 后台服务管理：`service`

```bash
# 安装系统服务 (可选 --user <username>)
sudo dns-worker service install [--user <username>]

# 控制服务启停与重启
sudo dns-worker service start
sudo dns-worker service stop
sudo dns-worker service restart

# 开启 / 关闭开机自启
sudo dns-worker service enable
sudo dns-worker service disable

# 实时状态与日志监控
sudo dns-worker service status
sudo dns-worker service logs

# 完全卸载系统服务
sudo dns-worker service uninstall
```
