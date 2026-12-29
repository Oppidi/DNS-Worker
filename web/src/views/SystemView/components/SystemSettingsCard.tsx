import React, { useState, useEffect, useMemo } from "react";
import {
  Card,
  Elevation,
  H5,
  FormGroup,
  InputGroup,
  Switch,
  Divider,
  Button,
  Intent,
  Callout,
  Tag,
  type OverlayToaster,
} from "@blueprintjs/core";
import { Info, Settings } from "lucide-react";
import { useTranslation } from "react-i18next";

import { updateSystemSettings } from "../../../services";
import { executeWithTimeout } from "../../../utils/async";
import { useDeploymentMode } from "../../../hooks/useDeploymentMode";
import { StickyCardHeader, useMobileCardCollapse } from "../../../components/StickyCard";
import { ALL_MANAGED_SETTING_KEYS, SYSTEM_SETTING_SECTIONS } from "./systemSettings/fields";
import { SettingFieldItem } from "./systemSettings/SettingFieldItem";

export interface SystemSettingsCardProps {
  initialSettings: Record<string, string>;
  defaultSettings?: Record<string, string>;
  onRefresh: () => void;
  onSavingChange?: (saving: boolean) => void;
  toasterRef?: React.RefObject<OverlayToaster | null>;
}

const PRESET_KEYS = [
  "preset_upstreams",
  "preset_external_filters",
  "preset_ech_fronting_domains",
] as const;

/**
 * Validates preset JSON overrides and ensures no empty label/url/domain entries are saved.
 */
function validatePresetPayload(key: (typeof PRESET_KEYS)[number], raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return "Must be a valid JSON array.";
    if (key === "preset_ech_fronting_domains") {
      if (!parsed.every((item) => typeof item === "string" && item.trim().length > 0)) {
        return "All domain entries must be non-empty.";
      }
      return null;
    }
    const valid = parsed.every(
      (item) =>
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).label === "string" &&
        String((item as Record<string, unknown>).label).trim().length > 0 &&
        typeof (item as Record<string, unknown>).url === "string" &&
        String((item as Record<string, unknown>).url).trim().length > 0
    );
    return valid ? null : "All items must have non-empty label and url fields.";
  } catch {
    return "Must be a valid JSON array.";
  }
}

/**
 * Unified `/system` administration settings card organized into balanced, compact sections
 * with sortable GUI preset editors and environment-variable fallbacks (`[as default]`).
 */
export const SystemSettingsCard: React.FC<SystemSettingsCardProps> = ({
  initialSettings,
  defaultSettings = {},
  onRefresh,
  onSavingChange,
  toasterRef,
}) => {
  const { t } = useTranslation();
  const { isServerfull } = useDeploymentMode();
  const [sysSettings, setSysSettings] = useState<Record<string, string>>(initialSettings);
  const [sysLoading, setSysLoading] = useState(false);
  const [showTurnstileSecretKey, setShowTurnstileSecretKey] = useState(false);

  useEffect(() => {
    setSysSettings(initialSettings);
  }, [initialSettings]);

  const hasChanges = useMemo(() => {
    const legacyKeys = [
      "turnstile_site_key",
      "turnstile_secret_key",
      "turnstile_enabled_signup",
      "turnstile_enabled_login",
      "max_users",
    ];
    for (const key of legacyKeys) {
      if ((sysSettings[key] ?? "") !== (initialSettings[key] ?? "")) return true;
    }
    for (const key of ALL_MANAGED_SETTING_KEYS) {
      if ((sysSettings[key] ?? "") !== (initialSettings[key] ?? "")) return true;
    }
    return false;
  }, [sysSettings, initialSettings]);

  const handleFieldChange = (key: string, value: string): void => {
    setSysSettings((prev) => ({ ...prev, [key]: value }));
  };

  const handleFieldReset = (key: string): void => {
    setSysSettings((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleSaveSysSettings = async (): Promise<void> => {
    for (const key of PRESET_KEYS) {
      const raw = sysSettings[key];
      if (raw !== undefined && raw.trim() !== "") {
        const validationErr = validatePresetPayload(key, raw);
        if (validationErr) {
          toasterRef?.current?.show({
            message: `${key}: ${t("system.settings.invalidJsonHint", validationErr)}`,
            intent: Intent.DANGER,
            icon: "error",
          });
          return;
        }
      }
    }

    const payload: Record<string, string> = {
      turnstile_site_key: sysSettings.turnstile_site_key || "",
      turnstile_secret_key: sysSettings.turnstile_secret_key || "",
      turnstile_enabled_signup: sysSettings.turnstile_enabled_signup || "false",
      turnstile_enabled_login: sysSettings.turnstile_enabled_login || "false",
      max_users: sysSettings.max_users || "0",
    };

    for (const key of ALL_MANAGED_SETTING_KEYS) {
      const currentVal = sysSettings[key];
      const initialVal = initialSettings[key];
      if (currentVal !== initialVal) {
        payload[key] = currentVal ?? "";
      }
    }

    setSysLoading(true);
    onSavingChange?.(true);
    try {
      await executeWithTimeout(updateSystemSettings(payload), 10000);
      toasterRef?.current?.show({
        message: t("common.saveSuccess", "保存成功"),
        intent: Intent.SUCCESS,
        icon: "tick",
      });
      onRefresh();
    } catch (e: unknown) {
      console.error(e);
      setSysSettings(initialSettings);
      const msg = e instanceof Error ? e.message : t("common.saveFailed", "保存失败");
      toasterRef?.current?.show({
        message: msg,
        intent: Intent.DANGER,
        icon: "error",
      });
    } finally {
      setSysLoading(false);
      onSavingChange?.(false);
    }
  };

  const mobileCollapse = useMobileCardCollapse();
  const visibleSections = SYSTEM_SETTING_SECTIONS.filter(
    (section) => !section.serverfullOnly || isServerfull
  );

  return (
    <Card elevation={Elevation.ONE} className="p-0!">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!sysLoading) {
            void handleSaveSysSettings();
          }
        }}
      >
        <StickyCardHeader
          title={t("account.systemSettings", "System Settings")}
          icon={<Settings className="w-5 h-5 text-gray-500" />}
          onClick={mobileCollapse.onToggle}
          showChevron={mobileCollapse.isCollapsible}
          collapsed={mobileCollapse.isCollapsed}
          className={mobileCollapse.isCollapsed ? "border-b-0 rounded-md" : undefined}
          actions={
            mobileCollapse.isCollapsed ? undefined : (
            <>
              {hasChanges && (
                <Tag minimal intent={Intent.WARNING} round className="text-xs">
                  {t("system.settings.unsavedChanges", "Unsaved changes")}
                </Tag>
              )}
              {hasChanges && (
                <Button
                  type="button"
                  minimal
                  size="small"
                  text={t("common.cancel", "Cancel")}
                  disabled={sysLoading}
                  onClick={() => setSysSettings(initialSettings)}
                />
              )}
              <Button
                type="submit"
                size="small"
                intent={Intent.PRIMARY}
                loading={sysLoading}
                disabled={!hasChanges}
                icon="floppy-disk"
                text={t("common.save", "保存设置")}
              />
            </>
            )
          }
        />

        {!mobileCollapse.isCollapsed && (
        <div className="p-6 space-y-6">
          <p className="text-xs text-gray-500 m-0">
            {t(
              "system.settings.envFallbackHint",
              "Environment variables remain active as defaults ([as default]). Overrides saved here take precedence immediately without restarting."
            )}
          </p>

          {/* Section 1: Verification & User Quota */}
        <section className="space-y-4">
          <H5 className="text-sm font-bold opacity-85 text-blue-500 m-0">
            {t("system.settings.sections.access", "Verification & User Quota")}
          </H5>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-x-6 gap-y-4 items-start">
            <FormGroup label="Turnstile Site Key" className="mb-0!">
              <InputGroup
                value={sysSettings.turnstile_site_key || ""}
                onChange={(e) =>
                  setSysSettings({ ...sysSettings, turnstile_site_key: e.target.value })
                }
                placeholder="0x000..."
                className="font-mono text-xs"
              />
            </FormGroup>
            <FormGroup label="Turnstile Secret Key" className="mb-0!">
              <InputGroup
                type={showTurnstileSecretKey ? "text" : "password"}
                value={sysSettings.turnstile_secret_key || ""}
                onChange={(e) =>
                  setSysSettings({ ...sysSettings, turnstile_secret_key: e.target.value })
                }
                placeholder="0x000..."
                className="font-mono text-xs"
                rightElement={
                  <Button
                    type="button"
                    minimal
                    icon={showTurnstileSecretKey ? "eye-open" : "eye-off"}
                    onClick={() => setShowTurnstileSecretKey(!showTurnstileSecretKey)}
                    title={
                      showTurnstileSecretKey
                        ? t("auth.hidePassword", "Hide password")
                        : t("auth.showPassword", "Show password")
                    }
                  />
                }
              />
            </FormGroup>
            <FormGroup
              label={t("account.maxUsers", "Max Users")}
              helperText={t(
                "account.maxUsersHelper",
                "Maximum number of users allowed in the system (0 for unlimited)."
              )}
              className="mb-0!"
            >
              <InputGroup
                type="number"
                min={0}
                value={sysSettings.max_users || ""}
                onChange={(e) => setSysSettings({ ...sysSettings, max_users: e.target.value })}
                placeholder="0"
                className="font-mono tabular-nums"
              />
            </FormGroup>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 lg:col-span-3 pt-1">
              <Switch
                label={t("account.enableTurnstileSignup", "Enable verification on Signup")}
                checked={sysSettings.turnstile_enabled_signup === "true"}
                onChange={(e) =>
                  setSysSettings({
                    ...sysSettings,
                    turnstile_enabled_signup: String(e.currentTarget.checked),
                  })
                }
                className="mb-0!"
              />
              <Switch
                label={t("account.enableTurnstileLogin", "Enable verification on Login")}
                checked={sysSettings.turnstile_enabled_login === "true"}
                onChange={(e) =>
                  setSysSettings({
                    ...sysSettings,
                    turnstile_enabled_login: String(e.currentTarget.checked),
                  })
                }
                className="mb-0!"
              />
            </div>
          </div>
        </section>

        {/* Sections 2..N */}
        {visibleSections.map((section) => (
          <React.Fragment key={section.id}>
            <Divider />
            <section className="space-y-4">
              <div>
                <H5 className={`text-sm font-bold opacity-85 m-0 ${section.accentClass}`}>
                  {t(section.titleKey, section.titleFallback)}
                </H5>
                <p className="text-xs text-gray-500 mt-1 mb-0">
                  {t(section.descriptionKey, section.descriptionFallback)}
                </p>
              </div>
              {section.id === "dns" && (
                <Callout intent={Intent.PRIMARY} icon={null} className="text-xs py-2!">
                  <div className="flex items-center gap-2">
                    <Info size={14} className="shrink-0 opacity-85" />
                    <span>
                      {t(
                        "system.settings.failOpenNotice",
                        "FAIL_OPEN_UPSTREAM intentionally stays in environment variables only so emergency DNS resolution still works when the database is offline."
                      )}
                    </span>
                  </div>
                </Callout>
              )}
              <div className={`grid gap-x-5 gap-y-4 ${section.gridColsClass}`}>
                {section.fields.map((field) => {
                  const isOverridden = Object.prototype.hasOwnProperty.call(
                    sysSettings,
                    field.key
                  );
                  return (
                    <SettingFieldItem
                      key={field.key}
                      field={field}
                      value={sysSettings[field.key] ?? ""}
                      defaultValue={defaultSettings[field.key] ?? ""}
                      isOverridden={isOverridden}
                      onChange={handleFieldChange}
                      onReset={handleFieldReset}
                      t={t}
                    />
                  );
                })}
              </div>
            </section>
          </React.Fragment>
        ))}
        </div>
        )}
      </form>
    </Card>
  );
};
