import React, { useState, useMemo } from "react";
import { Button, InputGroup, Intent, Tag, TextArea } from "@blueprintjs/core";
import { ArrowDown, ArrowUp, Code2, GripVertical, List, Plus, Trash2 } from "lucide-react";
import type { TFunction } from "i18next";

export type PresetEditorMode = "keyValue" | "stringList";

interface KeyValueEntry {
  label: string;
  url: string;
}

export interface PresetListEditorProps {
  mode: PresetEditorMode;
  value: string;
  defaultValue: string;
  isOverridden: boolean;
  onChange: (nextJson: string) => void;
  t: TFunction;
}

function parseKeyValueEntries(raw: string): KeyValueEntry[] | null {
  try {
    const parsed: unknown = JSON.parse(raw || "[]");
    if (!Array.isArray(parsed)) return null;
    return parsed.map((item) => {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        return {
          label: typeof rec.label === "string" ? rec.label : "",
          url: typeof rec.url === "string" ? rec.url : "",
        };
      }
      return { label: "", url: "" };
    });
  } catch {
    return null;
  }
}

function parseStringEntries(raw: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(raw || "[]");
    if (!Array.isArray(parsed)) return null;
    return parsed.map((item) => (typeof item === "string" ? item : String(item ?? "")));
  } catch {
    return null;
  }
}

function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) {
    return [...list];
  }
  const next = [...list];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/**
 * Sortable GUI editor for JSON array presets (`{ label, url }[]` or `string[]`).
 * Supports HTML5 drag-and-drop reordering, accessible Up/Down buttons, row add/remove,
 * and an optional toggle to inspect or paste raw JSON.
 */
export const PresetListEditor: React.FC<PresetListEditorProps> = ({
  mode,
  value,
  defaultValue,
  isOverridden,
  onChange,
  t,
}) => {
  const [rawMode, setRawMode] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const effectiveRaw = isOverridden ? value : defaultValue;

  const kvEntries = useMemo(
    () => (mode === "keyValue" ? parseKeyValueEntries(effectiveRaw) : null),
    [mode, effectiveRaw]
  );
  const strEntries = useMemo(
    () => (mode === "stringList" ? parseStringEntries(effectiveRaw) : null),
    [mode, effectiveRaw]
  );

  const parseFailed = mode === "keyValue" ? kvEntries === null : strEntries === null;
  const itemCount = mode === "keyValue" ? (kvEntries?.length ?? 0) : (strEntries?.length ?? 0);

  const commitKeyValue = (entries: KeyValueEntry[]): void => {
    onChange(JSON.stringify(entries, null, 2));
  };

  const commitStrings = (entries: string[]): void => {
    onChange(JSON.stringify(entries, null, 2));
  };

  const handleDragStart = (index: number) => (e: React.DragEvent<HTMLDivElement>): void => {
    setDragIndex(index);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(index));
  };

  const handleDragOver = (index: number) => (e: React.DragEvent<HTMLDivElement>): void => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dragOverIndex !== index) {
      setDragOverIndex(index);
    }
  };

  const handleDrop = (targetIndex: number) => (e: React.DragEvent<HTMLDivElement>): void => {
    e.preventDefault();
    const fromIndex = dragIndex ?? Number(e.dataTransfer.getData("text/plain"));
    setDragIndex(null);
    setDragOverIndex(null);
    if (!Number.isInteger(fromIndex) || fromIndex === targetIndex) return;

    if (mode === "keyValue" && kvEntries) {
      commitKeyValue(moveItem(kvEntries, fromIndex, targetIndex));
    } else if (mode === "stringList" && strEntries) {
      commitStrings(moveItem(strEntries, fromIndex, targetIndex));
    }
  };

  const handleDragEnd = (): void => {
    setDragIndex(null);
    setDragOverIndex(null);
  };

  const addEntry = (): void => {
    if (mode === "keyValue") {
      commitKeyValue([...(kvEntries ?? []), { label: "", url: "" }]);
    } else {
      commitStrings([...(strEntries ?? []), ""]);
    }
  };

  const showRaw = rawMode || parseFailed;

  return (
    <div className="space-y-2.5">
      {/* Toolbar: item count + Raw JSON / GUI switch */}
      <div className="flex items-center justify-between gap-2">
        <Tag minimal round className="text-[11px] font-mono">
          {t("system.settings.itemsCount", {
            count: itemCount,
            defaultValue: `${itemCount} items`,
          })}
        </Tag>
        <div className="flex items-center gap-1.5">
          {!showRaw && (
            <Button
              type="button"
              size="small"
              minimal
              intent={Intent.PRIMARY}
              icon={<Plus size={13} />}
              text={t("system.settings.addPresetItem", "Add Item")}
              onClick={addEntry}
              className="text-xs!"
            />
          )}
          <Button
            type="button"
            size="small"
            minimal
            active={showRaw}
            icon={showRaw ? <List size={13} /> : <Code2 size={13} />}
            text={
              showRaw
                ? t("system.settings.guiEditor", "GUI Editor")
                : t("system.settings.rawJson", "Raw JSON")
            }
            onClick={() => setRawMode((prev) => !prev)}
            className="text-xs!"
          />
        </div>
      </div>

      {showRaw ? (
        <TextArea
          fill
          rows={7}
          value={effectiveRaw}
          intent={parseFailed ? Intent.DANGER : Intent.NONE}
          onChange={(e) => onChange(e.currentTarget.value)}
          className="font-mono text-xs"
          spellCheck={false}
        />
      ) : mode === "keyValue" && kvEntries ? (
        <div className="space-y-1.5">
          {kvEntries.length > 0 && (
            <div className="hidden sm:flex items-center gap-1.5 px-1.5 text-[11px] font-semibold uppercase tracking-wider opacity-55 select-none">
              <div className="flex items-center gap-1 shrink-0">
                <span className="w-[18px]" />
                <span className="w-5 text-center">#</span>
              </div>
              <div className="grid grid-cols-5 gap-1.5 flex-1 min-w-0">
                <span className="col-span-2 px-1">{t("system.settings.columnLabel", "Label")}</span>
                <span className="col-span-3 px-1">{t("system.settings.columnUrl", "URL")}</span>
              </div>
              <span className="w-[78px] shrink-0" />
            </div>
          )}
          <div className="space-y-1.5 max-h-80 overflow-y-auto pr-1">
          {kvEntries.length === 0 ? (
            <div className="text-xs text-gray-500 py-4 text-center border border-dashed border-gray-300 dark:border-gray-700 rounded-md">
              {t("system.settings.emptyPresetList", "No preset entries.")}
            </div>
          ) : (
            kvEntries.map((entry, idx) => (
              <div
                key={idx}
                draggable
                onDragStart={handleDragStart(idx)}
                onDragOver={handleDragOver(idx)}
                onDrop={handleDrop(idx)}
                onDragEnd={handleDragEnd}
                className={`flex flex-col sm:flex-row sm:items-center gap-1.5 p-1.5 rounded-md border transition-colors ${
                  dragOverIndex === idx && dragIndex !== idx
                    ? "border-blue-500 bg-blue-500/10"
                    : "border-gray-200 dark:border-gray-700/70 bg-white/60 dark:bg-gray-900/50"
                }`}
              >
                <div className="flex items-center gap-1 shrink-0">
                  <span
                    className="cursor-grab active:cursor-grabbing text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 px-0.5"
                    title={t("system.settings.dragToReorder", "Drag to reorder")}
                  >
                    <GripVertical size={14} />
                  </span>
                  <span className="text-[11px] font-mono opacity-45 w-5 text-center select-none">
                    {idx + 1}
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-5 gap-1.5 flex-1 min-w-0">
                  <InputGroup
                    className="md:col-span-2"
                    value={entry.label}
                    intent={!entry.label.trim() ? Intent.WARNING : Intent.NONE}
                    placeholder={t("system.settings.labelPlaceholder", "Label or i18n key")}
                    onChange={(e) => {
                      const next = kvEntries.map((item, i) =>
                        i === idx ? { ...item, label: e.currentTarget.value } : item
                      );
                      commitKeyValue(next);
                    }}
                  />
                  <InputGroup
                    className="md:col-span-3 font-mono"
                    value={entry.url}
                    intent={!entry.url.trim() ? Intent.WARNING : Intent.NONE}
                    placeholder={t("system.settings.urlPlaceholder", "https://... or tls://...")}
                    onChange={(e) => {
                      const next = kvEntries.map((item, i) =>
                        i === idx ? { ...item, url: e.currentTarget.value } : item
                      );
                      commitKeyValue(next);
                    }}
                  />
                </div>

                <div className="flex items-center gap-0.5 shrink-0 self-end sm:self-center">
                  <Button
                    type="button"
                    size="small"
                    minimal
                    icon={<ArrowUp size={13} />}
                    disabled={idx === 0}
                    title={t("system.settings.moveUp", "Move up")}
                    onClick={() => commitKeyValue(moveItem(kvEntries, idx, idx - 1))}
                  />
                  <Button
                    type="button"
                    size="small"
                    minimal
                    icon={<ArrowDown size={13} />}
                    disabled={idx === kvEntries.length - 1}
                    title={t("system.settings.moveDown", "Move down")}
                    onClick={() => commitKeyValue(moveItem(kvEntries, idx, idx + 1))}
                  />
                  <Button
                    type="button"
                    size="small"
                    minimal
                    intent={Intent.DANGER}
                    icon={<Trash2 size={13} />}
                    title={t("common.delete", "Delete")}
                    onClick={() => commitKeyValue(kvEntries.filter((_, i) => i !== idx))}
                  />
                </div>
              </div>
            ))
          )}
          </div>
        </div>
      ) : strEntries ? (
        <div className="space-y-1.5">
          {strEntries.length > 0 && (
            <div className="flex items-center gap-1.5 px-1.5 text-[11px] font-semibold uppercase tracking-wider opacity-55 select-none">
              <span className="w-[18px] shrink-0" />
              <span className="w-5 text-center shrink-0">#</span>
              <span className="flex-1 px-1">{t("system.settings.columnDomain", "Domain")}</span>
              <span className="w-[78px] shrink-0" />
            </div>
          )}
          <div className="space-y-1.5 max-h-72 overflow-y-auto pr-1">
          {strEntries.length === 0 ? (
            <div className="text-xs text-gray-500 py-4 text-center border border-dashed border-gray-300 dark:border-gray-700 rounded-md">
              {t("system.settings.emptyPresetList", "No preset entries.")}
            </div>
          ) : (
            strEntries.map((domain, idx) => (
              <div
                key={idx}
                draggable
                onDragStart={handleDragStart(idx)}
                onDragOver={handleDragOver(idx)}
                onDrop={handleDrop(idx)}
                onDragEnd={handleDragEnd}
                className={`flex items-center gap-1.5 p-1.5 rounded-md border transition-colors ${
                  dragOverIndex === idx && dragIndex !== idx
                    ? "border-blue-500 bg-blue-500/10"
                    : "border-gray-200 dark:border-gray-700/70 bg-white/60 dark:bg-gray-900/50"
                }`}
              >
                <span
                  className="cursor-grab active:cursor-grabbing text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 px-0.5 shrink-0"
                  title={t("system.settings.dragToReorder", "Drag to reorder")}
                >
                  <GripVertical size={14} />
                </span>
                <span className="text-[11px] font-mono opacity-45 w-5 text-center select-none shrink-0">
                  {idx + 1}
                </span>
                <InputGroup
                  className="flex-1 font-mono"
                  value={domain}
                  intent={!domain.trim() ? Intent.WARNING : Intent.NONE}
                  placeholder={t("system.settings.domainPlaceholder", "example.com")}
                  onChange={(e) => {
                    const next = strEntries.map((item, i) =>
                      i === idx ? e.currentTarget.value : item
                    );
                    commitStrings(next);
                  }}
                />
                <div className="flex items-center gap-0.5 shrink-0">
                  <Button
                    type="button"
                    size="small"
                    minimal
                    icon={<ArrowUp size={13} />}
                    disabled={idx === 0}
                    title={t("system.settings.moveUp", "Move up")}
                    onClick={() => commitStrings(moveItem(strEntries, idx, idx - 1))}
                  />
                  <Button
                    type="button"
                    size="small"
                    minimal
                    icon={<ArrowDown size={13} />}
                    disabled={idx === strEntries.length - 1}
                    title={t("system.settings.moveDown", "Move down")}
                    onClick={() => commitStrings(moveItem(strEntries, idx, idx + 1))}
                  />
                  <Button
                    type="button"
                    size="small"
                    minimal
                    intent={Intent.DANGER}
                    icon={<Trash2 size={13} />}
                    title={t("common.delete", "Delete")}
                    onClick={() => commitStrings(strEntries.filter((_, i) => i !== idx))}
                  />
                </div>
              </div>
            ))
          )}
          </div>
        </div>
      ) : null}
    </div>
  );
};
