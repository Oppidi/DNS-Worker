<div align="center">
  <img src="https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/web/src/assets/dns_worker_cat_eye_logo-256.webp" alt="DNS Worker Logo" width="128">
  <h1>DNS Worker</h1>
  <p>隐私优先 Protective DNS 解析器 & DoH / DoT 服务端 & 广告拦截器</p>
  <p>保护您的互联网第一跳</p>
  <p align="center">
    <a href="README.md">English</a> | 中文 (简体) | <a href="README_zh-TW.md">中文 (正體)</a>
  </p>

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](LICENSE)
[![npm: dns-worker](https://img.shields.io/npm/v/dns-worker.svg?logo=npm&color=CB3837)](https://www.npmjs.com/dns-worker)
[![Docker: hugokoo/dns-worker](https://img.shields.io/badge/docker-hugokoo%2Fdns--worker-2496ED.svg?logo=docker)](https://hub.docker.com/r/hugokoo/dns-worker)
[![Platform: Cloudflare Workers](https://img.shields.io/badge/Platform-Cloudflare%20Workers-orange.svg)](https://workers.cloudflare.com/)
[![Runtime: Node.js / Bun](https://img.shields.io/badge/Runtime-Node.js%20%7C%20Bun-green.svg)](https://nodejs.org/)
[![Database: D1 | Turso | File](https://img.shields.io/badge/Database-D1%20%7C%20Turso%20%7C%20File-blue.svg)](https://oppidi.github.io/DNS-Worker/deployment/database/)
[![Security: NIST FIPS 203 PQC](https://img.shields.io/badge/Security-NIST%20FIPS%20203%20PQC-purple.svg)](https://csrc.nist.gov/pubs/fips/203/final)
[![Docs: Astro Starlight](https://img.shields.io/badge/Docs-Astro%20Starlight-blueviolet.svg)](https://oppidi.github.io/DNS-Worker/)
[![Protocols: UDP 53 · DoT / DoQ · DoH (H2/H3)](https://img.shields.io/badge/Protocols-UDP%2053%20%7C%20DoT%20%2F%20DoQ%20%7C%20DoH%20(H2%2FH3)-brightgreen.svg)](https://oppidi.github.io/DNS-Worker/deployment/matrix/)

</div>

---

## 📖 序

**DNS Worker** 是一套专为隐私、安全与性能而生的 Protective DNS 解析系统，原生支持广告与恶意域名拦截，支持**双引擎架构**：

- **☁️ 边缘模式 (Serverless)**：运行在 Cloudflare 全球 300+ 城市边缘节点，配合 D1 数据库享受零运维的高可用 DoH 服务（全面兼容 HTTP/2 与 HTTP/3）。
- **🖥️ 独立服务器模式 (Serverfull)**：脱离 Cloudflare，运行在自有 VPS 或家庭服务器（Linux/Windows/macOS），原生支持经典 **UDP 53**、**DoT 853**（兼容 DoQ 并支持 TLS SNI 路由，原生适配 Android 私有 DNS）与本地 SQLite；

> 📚 **用户文档**  
> 👉 [**https://oppidi.github.io/DNS-Worker/**](https://oppidi.github.io/DNS-Worker/)

### 快速上手

#### Cloudflare Workers 一键部署
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Oppidi/DNS-Worker)

#### 独立主机极速运行 (npm)
```bash
# 1. 全局安装（系统目录报 EACCES 时加 sudo）
npm install -g dns-worker

# 2. 初始化系统配置（/etc/dns-worker/.env）并启动
#    Linux/macOS：使用 sudo 以写入 /etc/dns-worker 并绑定 53/853 特权端口
#    Windows：使用管理员终端运行（无需 sudo）
sudo dns-worker config init
sudo dns-worker
# 访问控制台: http://localhost:10080

# 注册后台系统服务并启用开机自启：
#   Linux (systemd)：sudo dns-worker service install   （自动启用开机自启，并授予 53/853 端口 CAP_NET_BIND_SERVICE 权限）
#   Windows（管理员终端）：dns-worker service install  （注册 SYSTEM /sc onstart 开机计划任务并立即启动）
# 开机自启开关与日常管理：
#   sudo dns-worker service enable | disable | start | stop | restart | status | logs | uninstall
```

> **运行时要求与 Bun 自动启用条件：** 需 **Node.js `>= 22.5.0`** 或 **Bun `>= 1.4.0`**（依赖内置 `node:sqlite`）。默认模式（`--runtime auto`）下，若 `PATH` 中存在 `bun` 命令且版本 `>= 1.4.0`，且未显式开启多进程集群（`-w`/`--workers > 1`），Serverfull 会自动以 `bun` 命令切换运行；若 `PATH` 中未找到 `bun`、版本 `< 1.4.0` 或拉起失败，将自动无缝回退至 `node`。也可通过 `--runtime node|bun|auto` 或环境变量 `DNS_WORKER_RUNTIME` 手动指定。

#### 容器化一键部署 (Docker，Beta)
```bash
# 后台启动并直接映射 443 端口与 TLS 证书（建议通过 443 访问；满足证书时 80 端口自动重定向至 HTTPS）
docker run -d \
  --name dns-worker \
  --restart unless-stopped \
  -p 53:53/udp \
  -p 853:853/tcp \
  -p 80:80/tcp \
  -p 443:443/tcp \
  -v dns_worker_data:/var/lib/dns-worker \
  -v dns_worker_config:/etc/dns-worker \
  -v /etc/letsencrypt:/etc/ssl/dns-worker:ro \
  hugokoo/dns-worker:latest

# 访问控制台: https://your-domain-or-ip (配置证书后，80 端口自动跳转 HTTPS)
```

### 核心功能
- 🛡️ **分层混合防护与广告拦截**：原生兼容 AdGuard Home 语法（`@@` 白名单例外散列表、`$dnsrewrite` 重写、正则表达式池）、双态前缀布隆过滤器毫秒级精准命中、百万级外部规则库、自定义规则可选子域名匹配、单列表独立同步与平滑防并发时延。
- ⚡ **全栈协议**：UDP 53、DoT 853 (兼容 DoQ RFC 9250)、DoH (兼容 HTTP/2 与 HTTP/3)、ECH 与 DDR (RFC 9460)。
- 🔀 **策略配置与接入点（Access Point）解耦设计**：支持按场景建立独立 DNS 策略配置与用户级设备端点凭证（**Access Points**），无需修改客户端配置即可随时动态切换或解绑接入点所绑定的策略配置（未绑定策略配置的接入点自动回退至 `FAIL_OPEN` 上游直连，保障不断网），兼顾策略复用、设备级识别与独立统计。
- 🗄️ **多数据库自由切换**：支持 `D1`、`Turso`、`File` 多种数据库后端（通过 `DATABASE_SERVICE` 一键无缝切换），破解原生 D1 免费层用量限制。
- 🔧 **ECS / TTL / ECH 覆写**：支持按策略配置覆写 EDNS Client Subnet（`ECS`）、响应 `TTL`（放行、拦截与重定向记录）以及 `HTTPS`（`SVCB`）记录的 Best-Effort `ECH` 注入与覆写。
- 🛡️ **后量子零知识 E2EE**：CNSA 2.0 / NIST FIPS 203 **ML-KEM-1024** 格密码学 + 硬件通行密钥（Passkey / WebAuthn）。
- 🔐 **符合 NIST SP 800-63B-4 (AAL2)**：Web 控制台身份认证与会话管理符合 [NIST SP 800-63B-4 (AAL2)](https://oppidi.github.io/DNS-Worker/zh-cn/advanced/compliance/) 标准，支持抗钓鱼 **Passkey（WebAuthn/FIDO2）** 身份认证、防重放 TOTP、一次性恢复密钥、RTR 令牌轮换及会话绝对上限。
- 🚀 **本地优先 (Local-First)**：浏览器端 WebAssembly SQLite + OPFS，0ms 瞬间日志查询与统计分析。

---

## 🔎 预览

| 分析统计 | 解析目的地 |
|:---:|:---:|
| ![统计分析](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-stats.webp) | ![解析目的地](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-stats_dest.webp) |

| 多接入点与端点设置 | 多平台接入向导 |
|:---:|:---:|
| ![多接入点](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-endpoints.webp) | ![接入向导](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-setup.webp) |

| 规则设置 | 外部拦截列表 |
|:---:|:---:|
| ![规则设置](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-rules.webp) | ![过滤列表](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-filter.webp) |

| 解析日志 | 日志详情检视 |
|:---:|:---:|
| ![解析日志](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-log.webp) | ![日志详情](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-log_detail.webp) |

| 移动端统计 | 移动端日志 |
|:---:|:---:|
| ![移动端统计](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-mobile_stats.webp) | ![移动端日志](https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-mobile_log.webp) |

> 💡 更多功能演示与端点设置，请部署后访问 Web 控制台或参阅 [官方文档](https://oppidi.github.io/DNS-Worker/)。

---

## 💪 动力

DNS Worker 的诞生与演进得益于现代开源生态的卓越基础设施与密码学成果：

- **计算与运行时**：[Node.js](https://nodejs.org/)（原生内置 `node:sqlite`）/ [Bun](https://bun.sh/) (>= 1.4.0) 与 [Cloudflare Workers](https://workers.cloudflare.com/) + [D1 Database](https://developers.cloudflare.com/d1/) / [Turso](https://turso.tech/) (libSQL)
- **用户界面**：[React](https://github.com/facebook/react)、[Blueprint](https://github.com/palantir/blueprint) 与 [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss)
- **文档体系**：[Astro](https://astro.build/) & [Starlight](https://starlight.astro.build/)（极速静态文档驱动）
- **密码学与数据存储**：[NIST FIPS 203](https://csrc.nist.gov/pubs/fips/203/final) (ML-KEM-1024) 与 [wa-sqlite](https://github.com/rhashimoto/wa-sqlite) (WASM + OPFS 本地优先驱动)

---

## 📄 开源协议

本项目采用 [AGPL-3.0](LICENSE) 开源许可证。

<div align="center">
  <br>
  <b>如果 DNS Worker 对您有所帮助，请考虑给它一个 ⭐</b>
</div>
