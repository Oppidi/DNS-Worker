---
title: 快速上手
description: 部署并运行 DNS Worker 的两种方式：通过 Wrangler CLI 初始化 Cloudflare Workers + D1 边缘实例，或使用 npm/bun 安装 dns-worker CLI 启动本地独立服务（UDP/TCP 端口 53 与 Web 管理端口 10080）。
---

**DNS Worker** 提供两种部署路径：**Cloudflare Workers 无服务器边缘模式**（面向免主机运维的 DoH 接入）以及 **Serverfull 独立服务器模式**（面向需要本地 UDP/TCP 53 端口或 Android 原生 DoT 853 的自建主机）。

| 部署方式 | 前置条件 | 核心命令 | 默认服务入口 |
| :--- | :--- | :--- | :--- |
| **Cloudflare Workers** | Cloudflare 账号、Node.js、`wrangler` | `npm run db:setup && npx wrangler secret put JWT_SECRET && npm run deploy` | `https://<worker>.workers.dev` |
| **Serverfull (CLI)** | `Node.js >= 22.5` 或 `Bun >= 1.4` | `npm install -g dns-worker && sudo dns-worker config init && sudo dns-worker` | `http://localhost:10080` · `127.0.0.1:53` |

---

## 方案 1：部署至 Cloudflare Workers（Serverless 边缘模式 / 推荐）

免去宿主机操作系统与守护进程维护，依托 Cloudflare 全球边缘网络运行 DoH 与 Web 控制台。

### 1. 克隆仓库并安装依赖
```bash
git clone https://github.com/Oppidi/DNS-Worker.git
cd DNS-Worker
npm install
```

### 2. 创建 Cloudflare D1 数据库并更新 `wrangler.toml`
```bash
# 登录 Cloudflare 账号
npx wrangler login

# 创建 D1 数据库
npm run db:setup
```
将控制台输出的 `database_id` 替换填入项目根目录 `wrangler.toml` 的 `[[d1_databases]]` 示例 ID 处：
```toml
[[d1_databases]]
binding = "DB"
database_name = "dns_worker_db"
database_id = "填写您的_database_id"
```

### 3. 配置 `JWT_SECRET` 并部署
未配置 `JWT_SECRET` 时将无法注册或登录控制台（建议至少 32 位随机字符）：
```bash
# 1. 将 JWT 会话签名密钥写入 Worker Secrets
npx wrangler secret put JWT_SECRET

# 2. 编译 Web 控制台、执行云端 D1 迁移并部署 Worker
npm run deploy
```

> **提示**：`npm run deploy` 依次执行 `npm run build && npm run db:migrate:prod && wrangler deploy`；若数据库已迁移完成，可使用 `npm run deploy:skipdb` 跳过迁移步骤。

部署完成后，控制面板与 DoH 解析终端可通过 `https://<您的Worker名>.workers.dev`（或绑定的自定义域名）访问。

---

## 方案 2：独立服务器 / VPS 部署（Serverfull Node.js / Bun 模式）

若需要内网路由器通过 UDP/TCP 53 解析，或使用 Android 原生私密 DNS（DoT 853 端口；在 Linux/macOS 下写入 `/etc/dns-worker/.env` 及绑定 `53`/`853` 特权端口需 `sudo`，Windows 请以管理员终端运行）：

```bash
# 1. 全局安装 CLI（支持 npm 或 bun；系统目录报 EACCES 时加 sudo）
npm install -g dns-worker
# 或使用 bun: bun install -g dns-worker

# 2. 初始化持久化数据目录与默认环境变量
sudo dns-worker config init

# 3. 可选：使用系统默认编辑器修改当前生效的 .env 配置
sudo dns-worker config edit

# 4. 启动 DNS Worker 守护服务（运行于 Node.js >= 22.5 或 Bun >= 1.4）
sudo dns-worker
```

启动后可访问本地管理面板 `http://localhost:10080` 及经典 UDP/TCP DNS `127.0.0.1:53`。

### 注册为常驻后台服务（推荐）
如需开机自启并在后台持续运行，可使用内置服务管理命令：

```bash
# 安装并启动后台服务（Linux systemd 自动启用开机自启并授予 53/853 端口 CAP_NET_BIND_SERVICE 权限；
# Windows 请在管理员终端运行 `dns-worker service install`，创建 SYSTEM /sc onstart 计划任务）
sudo dns-worker service install

# 常用管理命令
sudo dns-worker service enable | disable | start | stop | restart | status | logs | uninstall
```

详见 [常驻后台服务管理](/DNS-Worker/zh-cn/deployment/service/) 与 [独立服务器 / VPS 部署指南](/DNS-Worker/zh-cn/deployment/serverfull/)。

---

## 下一步

- [浏览架构选型与双引擎对比](/DNS-Worker/zh-cn/deployment/matrix/)
- [深入了解 Cloudflare Workers 边缘模式](/DNS-Worker/zh-cn/deployment/cloudflare/)
- [管理接入点、绑定 Profile 与配置各平台客户端](/DNS-Worker/zh-cn/networking/endpoints/)
- [独立服务器 TLS 证书申请与配置](/DNS-Worker/zh-cn/advanced/tls-certs/)
