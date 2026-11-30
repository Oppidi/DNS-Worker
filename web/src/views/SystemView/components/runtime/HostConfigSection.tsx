import React, { useEffect, useRef, useState } from "react";
import { Button, Switch } from "@blueprintjs/core";
import { Check, Copy, FileCog } from "lucide-react";
import type { TFunction } from "i18next";
import type { ServerfullRuntimeStatus } from "../../../../services";

export interface HostConfigSectionProps {
  status: ServerfullRuntimeStatus;
  sudoOverride: boolean | null;
  onToggleSudo: (useSudo: boolean) => void;
  t: TFunction;
}

/**
 * Displays host CLI hints (`dns-worker config` & `dns-worker config edit`) in `/system`
 * with a `sudo` prefix toggle so administrators can inspect and edit the active `.env` file.
 */
export const HostConfigSection: React.FC<HostConfigSectionProps> = ({
  status,
  sudoOverride,
  onToggleSudo,
  t,
}) => {
  const [copiedTarget, setCopiedTarget] = useState<"edit" | "show" | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const supportsSudoToggle = status.platform !== "win32";
  const defaultUseSudo =
    supportsSudoToggle &&
    (status.serviceManager === "systemd" ||
      status.installMethod === "npm-global" ||
      status.installMethod === "npx");
  const useSudo = supportsSudoToggle && (sudoOverride ?? defaultUseSudo);
  const prefix = useSudo ? "sudo " : "";
  const showCommand = `${prefix}dns-worker config`;
  const editCommand = `${prefix}dns-worker config edit`;

  const handleCopy = (target: "edit" | "show", cmd: string): void => {
    navigator.clipboard.writeText(cmd).then(() => {
      setCopiedTarget(target);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedTarget((prev) => (prev === target ? null : prev));
      }, 2000);
    });
  };

  return (
    <div className="space-y-3 pt-2 border-t border-gray-200/80 dark:border-gray-800">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs uppercase font-semibold text-gray-500 tracking-wider">
          <FileCog className="w-3.5 h-3.5 text-blue-500 shrink-0" />
          <span>{t("system.runtime.configSectionTitle", "配置文件编辑与检查命令")}</span>
        </span>
        {supportsSudoToggle && (
          <Switch
            checked={useSudo}
            label={t("system.runtime.sudoToggle", "使用 sudo")}
            onChange={(e) => onToggleSudo(e.currentTarget.checked)}
            className="mb-0 text-xs"
          />
        )}
      </div>

      <div className="rounded-lg border border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-900/40 p-4 space-y-2.5">
        <div className="text-xs text-gray-600 dark:text-gray-300">
          {t(
            "system.runtime.configEditGuide",
            "在宿主机终端运行下方命令，可使用默认编辑器直接修改当前生效的环境变量配置文件（如 /etc/dns-worker/.env）；修改保存后点击右上角重启服务即可生效。"
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
          <div className="flex items-center justify-between gap-2 rounded bg-gray-100 dark:bg-gray-950/70 px-3 py-2 border border-gray-200/80 dark:border-gray-800">
            <div className="min-w-0 flex items-center gap-2">
              <span className="text-[11px] text-gray-500 shrink-0">
                {t("system.runtime.configEditLabel", "编辑:")}
              </span>
              <code
                className="text-xs font-mono text-gray-800 dark:text-gray-200 overflow-x-auto whitespace-nowrap select-all"
                title={editCommand}
              >
                {editCommand}
              </code>
            </div>
            <Button
              minimal
              small
              icon={
                copiedTarget === "edit" ? (
                  <Check size={14} className="text-green-500" />
                ) : (
                  <Copy size={14} />
                )
              }
              title={t("common.copy", "复制")}
              onClick={() => handleCopy("edit", editCommand)}
            />
          </div>

          <div className="flex items-center justify-between gap-2 rounded bg-gray-100 dark:bg-gray-950/70 px-3 py-2 border border-gray-200/80 dark:border-gray-800">
            <div className="min-w-0 flex items-center gap-2">
              <span className="text-[11px] text-gray-500 shrink-0">
                {t("system.runtime.configShowLabel", "路径:")}
              </span>
              <code
                className="text-xs font-mono text-gray-800 dark:text-gray-200 overflow-x-auto whitespace-nowrap select-all"
                title={showCommand}
              >
                {showCommand}
              </code>
            </div>
            <Button
              minimal
              small
              icon={
                copiedTarget === "show" ? (
                  <Check size={14} className="text-green-500" />
                ) : (
                  <Copy size={14} />
                )
              }
              title={t("common.copy", "复制")}
              onClick={() => handleCopy("show", showCommand)}
            />
          </div>
        </div>
      </div>
    </div>
  );
};
