import React from "react";
import {
  Button,
  FormGroup,
  HTMLSelect,
  InputGroup,
  Intent,
  Switch,
  Tag,
} from "@blueprintjs/core";
import { RotateCcw } from "lucide-react";
import type { TFunction } from "i18next";
import { formatJsonDefault, type SettingFieldDef } from "./fields";
import { PresetListEditor } from "./PresetListEditor";

export interface SettingFieldItemProps {
  field: SettingFieldDef;
  value: string;
  defaultValue: string;
  isOverridden: boolean;
  onChange: (key: string, value: string) => void;
  onReset: (key: string) => void;
  t: TFunction;
}

/**
 * Renders a compact, proportionate system setting control with override badge,
 * inline unit suffix, env-variable tooltip, and one-click Reset to Default button.
 */
export const SettingFieldItem: React.FC<SettingFieldItemProps> = ({
  field,
  value,
  defaultValue,
  isOverridden,
  onChange,
  onReset,
  t,
}) => {
  const effectiveValue = isOverridden ? value : defaultValue;
  const helperText = field.helperKey ? t(field.helperKey, field.helperFallback ?? "") : undefined;

  const badgeAndReset = (
    <span className="inline-flex items-center gap-1 shrink-0">
      {isOverridden ? (
        <Tag minimal intent={Intent.PRIMARY} className="text-[10px] leading-none">
          {t("system.settings.overriddenBadge", "Custom")}
        </Tag>
      ) : (
        <Tag minimal className="text-[10px] leading-none opacity-60">
          {t("system.settings.defaultBadge", "Default")}
        </Tag>
      )}
      {isOverridden && (
        <Button
          type="button"
          minimal
          size="small"
          icon={<RotateCcw size={11} />}
          onClick={() => onReset(field.key)}
          title={t("system.settings.resetToDefault", "Reset to env default")}
          className="min-h-0! py-0.5! px-1!"
        />
      )}
    </span>
  );

  // Sortable GUI preset cards
  if (field.kind === "json") {
    return (
      <div className="rounded-lg border border-gray-200 dark:border-gray-700/80 bg-gray-50/50 dark:bg-gray-900/30 p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-sm font-medium">{t(field.labelKey, field.labelFallback)}</span>
            <code className="text-[10px] opacity-50 font-mono truncate">{field.envName}</code>
          </div>
          {badgeAndReset}
        </div>
        <PresetListEditor
          mode={field.presetMode ?? "keyValue"}
          value={value}
          defaultValue={formatJsonDefault(defaultValue)}
          isOverridden={isOverridden}
          onChange={(nextJson) => onChange(field.key, nextJson)}
          t={t}
        />
      </div>
    );
  }

  const labelContent = (
    <span className="flex items-center justify-between gap-2 w-full" title={field.envName}>
      <span className="truncate font-medium">{t(field.labelKey, field.labelFallback)}</span>
      {badgeAndReset}
    </span>
  );

  if (field.kind === "boolean") {
    const checked = effectiveValue.toLowerCase() === "true" || effectiveValue === "1";
    return (
      <FormGroup label={labelContent} helperText={helperText} className="mb-0! [&_.bp6-label]:w-full">
        <div className="flex items-center h-[30px]">
          <Switch
            checked={checked}
            onChange={(e) => onChange(field.key, String(e.currentTarget.checked))}
            label={checked ? t("common.enabled", "Enabled") : t("common.disabled", "Disabled")}
            className="mb-0!"
          />
        </div>
      </FormGroup>
    );
  }

  if (field.kind === "select") {
    return (
      <FormGroup label={labelContent} helperText={helperText} className="mb-0! [&_.bp6-label]:w-full">
        <HTMLSelect
          fill
          value={effectiveValue}
          onChange={(e) => onChange(field.key, e.currentTarget.value)}
          options={field.options || []}
        />
      </FormGroup>
    );
  }

  const inputValue = isOverridden
    ? value
    : field.kind === "number"
      ? defaultValue
      : "";

  return (
    <FormGroup label={labelContent} helperText={helperText} className="mb-0! [&_.bp6-label]:w-full">
      <InputGroup
        type={field.kind === "number" ? "number" : "text"}
        min={field.min}
        max={field.max}
        step={field.step}
        value={inputValue}
        placeholder={defaultValue}
        className={field.kind === "number" ? "font-mono tabular-nums" : ""}
        onChange={(e) => onChange(field.key, e.currentTarget.value)}
        rightElement={
          field.unit ? (
            <span className="text-[11px] font-mono opacity-50 pr-2.5 flex items-center h-[30px] leading-none select-none">
              {field.unit}
            </span>
          ) : undefined
        }
      />
    </FormGroup>
  );
};
