---
title: 常駐後臺服務管理 (systemd & Windows)
description: 使用 dns-worker service 子命令在 Linux systemd（最小權限 CAP_NET_BIND_SERVICE）與 Windows 計劃任務中註冊、啟動、開機自啟與運維 DNS Worker 守護程序。
---

**DNS Worker** 內建跨平台服務生命週期管理器（`dns-worker service`），支援將 Serverfull DNS 服務註冊為 **Linux systemd 守護程序**或 **Windows 計劃任務**，統一管理啟停、開機自啟與日誌追蹤。

| 平台 | 服務後端 | 預設執行權限 | 特權埠（53 / 853）機制 | 配置與日誌位置 |
| :--- | :--- | :--- | :--- | :--- |
| **Linux** | `systemd` 服務 | 呼叫 `sudo` 的非 root 使用者 | 通過 `CAP_NET_BIND_SERVICE` 授予繫結權限 | `/etc/dns-worker/.env` · `journalctl` |
| **Windows** | Windows 計劃任務 (`schtasks`) | 系統管理員權限控制台 | 計劃任務系統權限執行 | `%ProgramData%\DNS-Worker\.env` · `service.log` |

## Linux systemd 服務

### 1. 服務安裝與註冊

```bash
# 預設以呼叫 sudo 的目前使用者執行（推薦）
sudo dns-worker service install

# 或指定以 root 或特定使用者執行
sudo dns-worker service install --user root
```

:::tip[安全機制提示]
為遵循最小權限原則，服務預設以非 root 使用者執行，並通過 Linux 核心特權 `CAP_NET_BIND_SERVICE` 繫結 53 與 853 埠。
:::

### 2. 常用管理命令

```bash
# 啟動服務
sudo dns-worker service start

# 檢視服務即時狀態
sudo dns-worker service status

# 追蹤服務即時執行日誌 (journalctl)
sudo dns-worker service logs

# 重啟服務
sudo dns-worker service restart

# 設定開機自啟
sudo dns-worker service enable

# 取消開機自啟
sudo dns-worker service disable

# 停止服務
sudo dns-worker service stop

# 移除服務
sudo dns-worker service uninstall
```

---

## Windows 計劃任務

在 Windows 環境下以管理員身分執行 PowerShell 或 CMD：

```powershell
# 安裝排程工作並在系統啟動時自啟
dns-worker service install

# 檢視工作狀態
dns-worker service status

# 啟停管理
dns-worker service start
dns-worker service stop
dns-worker service restart
```
