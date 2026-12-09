---
title: 本地优先架构 (Local-First OPFS)
description: DNS Worker 浏览器端 WebAssembly SQLite 与 Origin Private File System (OPFS) 本地日志存储、增量同步及本地多维查询机制说明。
---

**DNS Worker** 在 Web 控制台中采用基于 **WebAssembly SQLite（`sqlite.worker.ts`）+ Origin Private File System（OPFS）** 的本地优先（Local-First）查询架构，将高频日志检索与统计聚合从服务端数据库迁移至浏览器本地 Worker 中执行，避免每次筛选与图表切换都请求远端 D1 / Turso。

## 传统云端查询与本地优先对比

| 维度 | 传统云端 SQL 直查 | DNS Worker 本地优先架构 (WASM + OPFS) |
| :--- | :--- | :--- |
| **查询执行位置** | 每次筛选/翻页均向云端发请求 | 浏览器专属后台 SQLite Web Worker 本地执行 |
| **持久存储介质** | 仅远端数据库 | 浏览器私有高性能文件系统 **OPFS** 本地副本 |
| **过滤响应延迟** | 依赖网络 RTT 与远端行扫描 | **浏览器本地 SQL 查询**（同步完成后无需网络往返） |
| **数据库读取消耗** | 每次交互均消耗 D1 / Turso 行读取配额 | 仅增量拉取新增日志，大幅降低服务端行读取次数 |

## 核心工作机制

1. **Web Worker 线程隔离**：SQLite WASM（`sqlite.worker.ts`）运行在独立后台 Worker 线程中，扫描与聚合多维日志数据不会阻塞主线程 UI 渲染。
2. **OPFS 持久化与 E2EE 零明文落盘模式**：未开启 E2EE 时，同步拉取的记录写入浏览器的 Origin Private File System（OPFS），刷新时可直接复用历史数据集；当开启后量子 E2EE 后，Worker 会清除已有 OPFS 数据库文件并强制切换为**纯内存瞬态 SQLite（volatile in-memory）**，确保解密明文永不落盘，并在锁定、空闲超时或离开页面（`pagehide`）时自动清空本地内存与缓存。
3. **增量游标同步与独立解密 Worker**：控制台通过 `syncLogFetcher.ts` 仅按游标增量拉取新增日志；对于启用了后量子 E2EE 的账户，密文会由独立的密码学 Web Worker（`e2eeCrypto.worker.ts`，经 `logDecryption.ts` 调度）在浏览器内解密，服务端全程不接触私钥与明文。

## 常见问题

### 清除浏览器缓存是否会丢失 DNS 查询日志？
不会。服务端数据库（Cloudflare D1、Turso 或 Serverfull SQLite）始终保存保留期限内的持久化记录；清理浏览器 OPFS 后，重新登录控制台即可按留存周期重新增量同步。
