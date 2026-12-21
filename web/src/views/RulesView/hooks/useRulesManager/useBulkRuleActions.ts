import { useState, useMemo, useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import { Intent, type OverlayToaster } from "@blueprintjs/core";
import type { TFunction } from "i18next";
import type { Rule } from "../../types";
import { deleteProfileRulesBulk, toggleProfileRulesBulk } from "../../../../services";

interface UseBulkRuleActionsParams {
  profileId: string;
  rules: Rule[];
  selectedRuleIds: number[];
  setSelectedRuleIds: Dispatch<SetStateAction<number[]>>;
  fetchRules: () => Promise<void>;
  toasterRef?: RefObject<OverlayToaster | null>;
  t: TFunction;
}

interface UseBulkRuleActionsResult {
  selectedRules: Rule[];
  hasActiveSelected: boolean;
  hasDisabledSelected: boolean;
  isBulkDeleteAlertOpen: boolean;
  setIsBulkDeleteAlertOpen: (open: boolean) => void;
  isDeletingBulk: boolean;
  isTogglingBulk: boolean;
  handleToggleSelectRule: (id: number) => void;
  handleToggleSelectAll: (checked: boolean) => void;
  handleBulkToggleEnabled: (enabled: boolean) => Promise<void>;
  handleConfirmBulkDelete: () => Promise<void>;
}

/**
 * Manages rule selection state and bulk enable/disable/delete actions.
 */
export function useBulkRuleActions({
  profileId,
  rules,
  selectedRuleIds,
  setSelectedRuleIds,
  fetchRules,
  toasterRef,
  t,
}: UseBulkRuleActionsParams): UseBulkRuleActionsResult {
  const [isBulkDeleteAlertOpen, setIsBulkDeleteAlertOpen] = useState(false);
  const [isDeletingBulk, setIsDeletingBulk] = useState(false);
  const [isTogglingBulk, setIsTogglingBulk] = useState(false);

  const handleToggleSelectRule = useCallback((id: number): void => {
    setSelectedRuleIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  }, []);

  const handleToggleSelectAll = useCallback(
    (checked: boolean): void => {
      setSelectedRuleIds(checked ? rules.map((r) => r.id) : []);
    },
    [rules]
  );

  const selectedRules = useMemo(() => {
    const selectedSet = new Set(selectedRuleIds);
    return rules.filter((r) => selectedSet.has(r.id));
  }, [rules, selectedRuleIds]);

  const hasActiveSelected = useMemo(
    () => selectedRules.some((r) => r.enabled !== 0 && r.enabled !== false),
    [selectedRules]
  );

  const hasDisabledSelected = useMemo(
    () => selectedRules.some((r) => r.enabled === 0 || r.enabled === false),
    [selectedRules]
  );

  const handleBulkToggleEnabled = useCallback(
    async (enabled: boolean): Promise<void> => {
      if (selectedRuleIds.length === 0) return;
      setIsTogglingBulk(true);
      try {
        const targetCount = selectedRuleIds.length;
        const res = await toggleProfileRulesBulk(profileId, selectedRuleIds, enabled);
        const updatedCount = typeof res?.count === "number" ? res.count : targetCount;
        setSelectedRuleIds([]);
        toasterRef?.current?.show({
          message: enabled
            ? t("rules.enableBulkSuccess", {
                count: updatedCount,
                defaultValue: `已启用 ${updatedCount} 条规则`,
              })
            : t("rules.disableBulkSuccess", {
                count: updatedCount,
                defaultValue: `已停用 ${updatedCount} 条规则`,
              }),
          intent: Intent.SUCCESS,
        });
        await fetchRules();
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : "";
        toasterRef?.current?.show({
          message: message || t("rules.toggleBulkFailed", "批量更新规则状态失败"),
          intent: Intent.DANGER,
        });
      } finally {
        setIsTogglingBulk(false);
      }
    },
    [fetchRules, profileId, selectedRuleIds, t, toasterRef]
  );

  const handleConfirmBulkDelete = useCallback(async (): Promise<void> => {
    if (selectedRuleIds.length === 0) return;
    setIsDeletingBulk(true);
    try {
      const targetCount = selectedRuleIds.length;
      const res = await deleteProfileRulesBulk(profileId, selectedRuleIds);
      const deletedCount = typeof res?.count === "number" ? res.count : targetCount;
      setSelectedRuleIds([]);
      setIsBulkDeleteAlertOpen(false);
      toasterRef?.current?.show({
        message: t("rules.deleteBulkSuccess", {
          count: deletedCount,
          defaultValue: `已删除 ${deletedCount} 条规则`,
        }),
        intent: Intent.SUCCESS,
      });
      await fetchRules();
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : "";
      toasterRef?.current?.show({
        message: message || t("rules.deleteBulkFailed", "批量删除规则失败"),
        intent: Intent.DANGER,
      });
    } finally {
      setIsDeletingBulk(false);
    }
  }, [fetchRules, profileId, selectedRuleIds, t, toasterRef]);

  return {
    selectedRules,
    hasActiveSelected,
    hasDisabledSelected,
    isBulkDeleteAlertOpen,
    setIsBulkDeleteAlertOpen,
    isDeletingBulk,
    isTogglingBulk,
    handleToggleSelectRule,
    handleToggleSelectAll,
    handleBulkToggleEnabled,
    handleConfirmBulkDelete,
  };
}
