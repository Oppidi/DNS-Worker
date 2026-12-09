---
title: 数据留存、维护任务与生命周期
description: 查询日志保留上限、30 天不活跃账号自动清理机制、批量写入优化与维护环境变量手册。
sidebar:
  order: 1
---

为了在可追溯审计、用户隐私保护与长期存储性能之间取得最佳平衡，DNS Worker 内置了全自动的生命周期管理引擎。本文档阐述日志保留上限策略、后台整理维护与相关环境变量。

---

## 1. 查询日志保留策略与隐私合规

### 最大保留硬性上限 (`MAX_LOG_RETENTION_DAYS`)
查询日志的保留天数受管理员设置的 `MAX_LOG_RETENTION_DAYS` 上限约束（Serverless D1 默认 **30 天**，Serverfull 模式默认 **360 天**）。
- **隐私最小化原则**：DNS 解析记录涉及高度敏感的个人行为轨迹，通过灵活可控的留存上限平衡审计合规与个人隐私。
- **数据库性能保障**：将日志控制在合理体量，可确保 SQLite 索引常驻内存，防止随着使用时间推移导致解析延迟劣变或空间耗尽。

### 30 天无解析活动自动清理
为了避免长期闲置的废弃接入点持续占用宝贵的磁盘与数据库空间：
- 若某个账号在 **连续 30 天** 内未产生任何 DNS 解析流量，其历史查询日志将被自动清空。
- **配置完整保留**：账号主体信息、自定义黑白名单、接入点密钥及各类个性化设置完全保留，仅清理历史日志流水。

---

## 2. 后台自动化维护任务

DNS Worker 定期执行周期性数据库整理：

```mermaid
flowchart TD
    subgraph Maintenance["周期性定时运维阶段"]
        direction TB
        M1["1. 清理超出设定保留天数的历史日志"]
        M2["2. 检索并清理连续 30 天不活跃账号的历史日志"]
        M3["3. 作废并清理过期的 Web 登录 Session 与 Refresh 凭据"]
        M4["4. 定期执行 WAL 检查点 (PASSIVE, 10 分钟) 与 PRAGMA optimize (6 小时)"]
        M1 --> M2 --> M3 --> M4
    end
```

- **Cloudflare Workers 模式**：通过 Cloudflare Cron Triggers（`scheduled(event, env, ctx)` 入口）定时触发。
- **独立服务器模式 (Serverfull Node.js / Bun)**：由进程内置的 60 秒非重叠定时调度器常驻触发（`VACUUM INTO` 仅在捕获数据库快照时执行）。

---

## 3. 日志批处理缓冲器

若每产生一次 DNS 解析就同步执行一次数据库 `INSERT`，在并发场景下会显著增加事务锁竞争。DNS Worker 采用了内存队列批量提交机制：

- 解析完成的日志先推入内存缓冲队列。
- 由内部常量控制批量刷盘时机：积压条数达到 `MAX_BATCH_SIZE = 40` 行或距离上次刷新超过 `FLUSH_INTERVAL_MS = 10` 秒时，单次事务批量写入数据库。
- 内存队列设有容量上限，防止流量突增导致内存持续增长。

---

---

## 4. 维护与配额差异对比：Serverless 与 Serverfull

由于 Cloudflare D1 数据库具有严格的存储容量（免费版 500 MB）与每日写入额度限制（100,000 次），而 Serverfull 模式基于本地物理硬盘/SSD 运行，两者的日志保留上限与删除配额经过了针对性的差异化调优：

| 维护参数 | Serverless (`wrangler.toml`) | Serverfull (`.env.serverfull`) | 差异原因与配额考量 |
| :--- | :--- | :--- | :--- |
| **管理员最长保留** (`MAX_LOG_RETENTION_DAYS`) | **30 天** | **360 天** | 保护边缘 D1 免受存储耗尽；在 Serverfull 模式下支持完整年度审计。 |
| **管理员默认保留** (`DEFAULT_LOG_RETENTION_DAYS`) | **7 天** | **180 天** | 物理磁盘拥有充裕存储，默认提供更长审计周期。 |
| **普通用户最长保留** (`NORMAL_USER_MAX_LOG_RETENTION_DAYS`) | **7 天** | **30 天** | 限制多租户场景下普通成员日志对总容量的消耗。 |
| **普通用户默认保留** (`NORMAL_USER_DEFAULT_LOG_RETENTION_DAYS`) | **1 天** | **7 天** | 最小化多用户共享环境的初始数据沉淀。 |
| **单配置日志行配额** (`MAX_LOGS_PER_PROFILE`) | **500,000 行** | **5,000,000 行** | 环境与配额架构中的预留上限参数（写入路径暂未启用硬拦截熔断）。 |
| **单次批量清理上限** (`LOG_CLEANUP_BATCH_LIMIT`) | `1000` 行/轮 | `1000` 行/轮 | 避免 Cron 定时清理单次耗时过长触发执行超时。 |
| **每日清理最大删除配额** (`LOG_CLEANUP_DAILY_BUDGET`) | `20,000` 行/天 | `20,000` 行/天 | 预留 80% 写入预算给正常业务，不耗尽 D1 免费额度。 |
| **账号闲置废弃阈值** (`INACTIVITY_THRESHOLD_DAYS`) | `180` 天 | `180` 天 | 判定长期废弃休眠账号的期限（基于连续无解析活动时间判定）。 |
| **闲置日志自动清空** (`INACTIVE_LOG_PURGE_DAYS`) | **30 天** | **30 天** | 连续 30 天无解析流量即清空历史日志释放资源，配置完整保留。 |

---

## 5. 维护环境变量参考手册

### 留存与存储配额变量

#### `MAX_LOG_RETENTION_DAYS` 与 `DEFAULT_LOG_RETENTION_DAYS`
- **支持模式**：Serverless 与 Serverfull
- **默认配置**：
  - `wrangler.toml`：上限 `30` 天，默认 `7` 天
  - `.env.serverfull`：上限 `360` 天，默认 `180` 天
- **说明**：超级管理员配置方案的日志最长留存天数与默认配置周期。

#### `NORMAL_USER_MAX_LOG_RETENTION_DAYS` 与 `NORMAL_USER_DEFAULT_LOG_RETENTION_DAYS`
- **支持模式**：Serverless 与 Serverfull
- **默认配置**：
  - `wrangler.toml`：上限 `7` 天，默认 `1` 天
  - `.env.serverfull`：上限 `30` 天，默认 `7` 天
- **说明**：针对受限普通用户的日志留存周期与配额。

#### `MAX_LOGS_PER_PROFILE`
- **支持模式**：Serverless 与 Serverfull
- **默认值**：Serverless 为 `500000`（50 万行），Serverfull 为 `5000000`（500 万行）。
- **说明**：配置与模式定义中的单配置日志行预算参数；当前版本日志写入链路尚未将其作为实时丢弃熔断条件。

---

### 定时任务与会话生命周期变量

#### `LOG_CLEANUP_BATCH_LIMIT` 与 `LOG_CLEANUP_DAILY_BUDGET`
- **默认值**：单批次 `1000` 行，每日上限 `20000` 行
- **说明**：精确调控定时维护任务的删除吞吐量，确保平稳运行在底层数据库事务配额安全线内。

#### `INACTIVITY_THRESHOLD_DAYS`
- **支持模式**：Serverless 与 Serverfull
- **默认配置**：`180` 天
- **说明**：普通用户账号长期废弃休眠判定阈值。系统定时任务根据**解析活动记录**（`last_active_at`，若无解析流量则参考账号创建时间 `created_at`）进行评估，连续超出该期限无任何 DNS 解析流量的非管理员账号将被判定为废弃并自动级联清理。

#### `INACTIVE_LOG_PURGE_DAYS`
- **支持模式**：Serverless 与 Serverfull
- **默认配置**：`30` 天
- **说明**：闲置账号历史日志自动清空阈值。连续超过该期限无任何 DNS 解析流量的普通用户，其名下配置的历史查询日志和小时预聚合数据将被自动清空以释放存储资源；**接入点配置、自定义黑白名单、接入点密钥及各类设置完整保留**。

#### `DEFAULT_SESSION_EXPIRATION_MINUTES` 与 `OPTIONAL_SESSION_EXPIRATION_DAYS`
- **默认值**：默认登录态 `1440` 分钟（24 小时），勾选“保持登录”为 `7` 天
- **说明**：Web 仪表盘操作会话有效期。

#### `ACCESS_TOKEN_EXPIRATION_MINUTES`
- **默认值**：`wrangler.toml` 与 `.env.serverfull` 中配置为 `1` 分钟（未配置时代码内回退值为 `10` 分钟）；Refresh Token Rotation（RTR）在 `src/api/auth/session.ts` 内置固定 `15` 秒并发容错窗口。
- **说明**：用于控制短期 Access Token 生命周期，配合内置 RTR 容错窗口避免浏览器多标签页并发刷新时误登出。

#### SQLite 引擎固定参数 *(Serverfull 内置)*
- **固定配置**：`PRAGMA journal_mode = WAL;` 与 `PRAGMA synchronous = NORMAL;`（直接固化在 `src/serverfull/db.ts`，非环境变量控制）。
- **说明**：Serverfull 本地 SQLite 引擎的默认并发读写与持久化设置。

---

## 6. 每千次 DNS 请求数据库读写行数预估对照表

下表预估了在常见配置与运行场景下，**每处理 1,000 次 DNS 请求**（含后台每小时聚合与隔离缓存效应）所产生的数据库**读取行数**与**写入行数**（基于 `logs` 无二级索引、聚簇主键及每小时 Cron 统一聚合架构）。

> **不同数据库引擎的计费差异说明：**
> - **Cloudflare D1 / Serverfull SQLite** 原生支持 `WITHOUT ROWID`，因此 `logs` 表仅写 1 棵聚簇 B-Tree（**每条日志计 1 行写入**），`kem_keys` 计 **3 行/个密钥**（聚簇主键 + 2 个索引）。
> - **TursoDB (Limbo)** 目前在迁移时会降级为标准 rowid 表（自动剥离 `WITHOUT ROWID`），每行会同时写入 rowid 表与主键索引（**每条 `logs` 计 2 行写入**，**每个 `kem_keys` 计 4 行写入**）。

| 使用场景（以每 1,000 次 DNS 请求计） | 读取行数（L1/L2 缓存热命中） | 读取行数（冷启动 / 含小时 Cron 聚合） | 写入行数（D1 / Serverfull SQLite） | 写入行数（TursoDB / Limbo） | 主要开销构成说明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **未启用 E2EE（明文全量记录）** | **~0 – 50** | **~1,200 – 6,000** | **~1,020 – 1,150** | **~2,020 – 2,150** | 每条请求写 1 条 `logs`，每小时 Cron 扫描当小时日志统一写入 `hourly_rollups`（`action`/`client`/`dest`/`domain`/`isp`）。 |
| **启用 E2EE（`ML-KEM-1024`，全量记录）** | **~0 – 60** | **~1,050 – 3,000** | **~1,005 – 1,090** | **~2,005 – 2,090** | `logs` 载荷端到端加密；Cron 仅汇总明文 `action` 桶，跳过冗余加密 rollup。额外仅在**每个活跃隔离 / `E2EE_DEK_TTL_SEC`（默认 4 小时）写入 1 次二进制 `BLOB` `kem_keys`**（约 3–4 行/个）。 |
| **开启跳过放行日志（`skip_log_on_pass`，按 ~35–40% 拦截率）** | **~0 – 50** | **~450 – 2,200** | **~350 – 450** | **~700 – 850** | 常规 `PASS` 查询直接跳过 `logs` 与 `hourly_rollups`；可与明文或 E2EE 组合使用（若启用 E2EE 另计少量 `kem_keys`）。 |
| **零日志模式（`log_retention_days = 0`）** | **~0 – 50** | **~0 – 500** | **~1 – 3** | **~2 – 5** | 完全跳过 `logs`、`hourly_rollups` 与 `kem_keys` 写入，仅保留每小时节流 1 次的 `users.last_active_at` 活跃度更新。 |

### 计费与容量评估要点

- **Serverless E2EE 隔离复用度**：为保证零知识前向安全，服务端 DEK 仅保存在 Isolate 内存中（由环境变量 `E2EE_DEK_TTL_SEC` 控制，默认 4 小时）。在流量连续、Isolate 复用率高或 Serverfull 模式下，每个窗口往往仅生成 **1 个二进制 `BLOB` `kem_key`（3–4 行）**；若请求分散在多个边缘节点冷启动中，会按冷启动次数生成对应数量的 `kem_keys`。
- **日志过期删除的延迟写入**：当历史日志超过 `log_retention_days` 时，定时任务 `LogRetentionModel.cleanupGlobal()` 会按 `LOG_CLEANUP_DAILY_BUDGET`（默认每日上限 `20,000` 行）分批清理，每条到期日志最终还会产生 **1–2 行删除写入**。
- **月度额度快速估算**：以 Turso Free 每月 `10M` 写入配额为例，若每天约 `100,000` 次 DNS 请求且全量开启日志与 E2EE，日均写入约 `~205K 行/天`（月计 `~6.15M`），可稳定支撑完整一个月；若同时启用 `skip_log_on_pass`，日均写入可进一步降至约 `~75K 行/天`（月计 `~2.25M`）。
