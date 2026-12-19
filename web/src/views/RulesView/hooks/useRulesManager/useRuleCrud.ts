import { useState, useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import { Intent, type OverlayToaster } from "@blueprintjs/core";
import type { TFunction } from "i18next";
import type { Rule } from "../../types";
import { addProfileRule, updateProfileRule, deleteProfileRule } from "../../../../services";
import { INITIAL_NEW_RULE, type NewRuleDraft } from "./types";

interface UseRuleCrudParams {
  profileId: string;
  rules: Rule[];
  fetchRules: () => Promise<void>;
  toasterRef?: RefObject<OverlayToaster | null>;
  t: TFunction;
}

interface UseRuleCrudResult {
  isAdding: boolean;
  isSaving: boolean;
  isDeleting: boolean;
  newRule: NewRuleDraft;
  setNewRule: Dispatch<SetStateAction<NewRuleDraft>>;
  editRule: Rule | null;
  setEditRule: Dispatch<SetStateAction<Rule | null>>;
  addRule: () => Promise<void>;
  saveEditRule: () => Promise<void>;
  cancelEdit: () => void;
  startEdit: (rule: Rule) => void;
  deleteRule: (id: number) => Promise<void>;
}

/**
 * Manages single-rule creation, editing, deletion, and domain pattern validation.
 */
export function useRuleCrud({
  profileId,
  rules,
  fetchRules,
  toasterRef,
  t,
}: UseRuleCrudParams): UseRuleCrudResult {
  const [isAdding, setIsAdding] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [newRule, setNewRule] = useState<NewRuleDraft>(INITIAL_NEW_RULE);
  const [editRule, setEditRule] = useState<Rule | null>(null);

  /**
   * Validates and normalizes a domain pattern against existing rules, reporting toast errors on failure.
   */
  const validateRulePattern = useCallback(
    (pattern: string, excludeRuleId?: number): string | null => {
      const trimmedPattern = pattern.trim();
      if (!trimmedPattern) {
        toasterRef?.current?.show({
          message: t("rules.patternEmpty", "Domain pattern cannot be empty"),
          intent: Intent.DANGER,
        });
        return null;
      }
      const normalizedPattern = trimmedPattern.toLowerCase();
      const duplicate = rules.some(
        (r) => r.id !== excludeRuleId && r.pattern.trim().toLowerCase() === normalizedPattern
      );
      if (duplicate) {
        toasterRef?.current?.show({
          message: t("rules.duplicatePattern", "Rule for this domain already exists"),
          intent: Intent.DANGER,
        });
        return null;
      }
      return trimmedPattern;
    },
    [rules, t, toasterRef]
  );

  const addRule = useCallback(async (): Promise<void> => {
    const trimmedPattern = validateRulePattern(newRule.pattern);
    if (!trimmedPattern) return;

    setIsAdding(true);
    try {
      await addProfileRule(profileId, {
        ...newRule,
        pattern: trimmedPattern,
        include_subdomains: 0,
      });
      toasterRef?.current?.show({
        message: t("rules.addSuccess", "Rule added successfully"),
        intent: Intent.SUCCESS,
      });
      setNewRule(INITIAL_NEW_RULE);
      await fetchRules();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : undefined;
      toasterRef?.current?.show({
        message: message || t("rules.addFailed", "Failed to add rule"),
        intent: Intent.DANGER,
      });
    } finally {
      setIsAdding(false);
    }
  }, [fetchRules, newRule, profileId, t, toasterRef, validateRulePattern]);

  const saveEditRule = useCallback(async (): Promise<void> => {
    if (!editRule) return;
    const trimmedPattern = validateRulePattern(editRule.pattern, editRule.id);
    if (!trimmedPattern) return;

    setIsSaving(true);
    try {
      await updateProfileRule(profileId, {
        ...editRule,
        pattern: trimmedPattern,
        include_subdomains: 0,
        enabled: editRule.enabled !== 0 && editRule.enabled !== false,
      } as Rule);
      toasterRef?.current?.show({
        message: t("rules.updateSuccess", "Rule updated successfully"),
        intent: Intent.SUCCESS,
      });
      setEditRule(null);
      await fetchRules();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : undefined;
      toasterRef?.current?.show({
        message: message || t("rules.updateFailed", "Failed to update rule"),
        intent: Intent.DANGER,
      });
    } finally {
      setIsSaving(false);
    }
  }, [editRule, fetchRules, profileId, t, toasterRef, validateRulePattern]);

  const cancelEdit = useCallback((): void => {
    setEditRule(null);
  }, []);

  const startEdit = useCallback((rule: Rule): void => {
    setEditRule({
      ...rule,
      include_subdomains: rule.include_subdomains === 1 || rule.include_subdomains === true,
      enabled: rule.enabled !== 0 && rule.enabled !== false,
    });
  }, []);

  const deleteRule = useCallback(
    async (id: number): Promise<void> => {
      setIsDeleting(true);
      try {
        await deleteProfileRule(profileId, id);
      } catch (e) {
        console.error(e);
      } finally {
        setIsDeleting(false);
      }
      setEditRule(null);
      await fetchRules();
    },
    [fetchRules, profileId]
  );

  return {
    isAdding,
    isSaving,
    isDeleting,
    newRule,
    setNewRule,
    editRule,
    setEditRule,
    addRule,
    saveEditRule,
    cancelEdit,
    startEdit,
    deleteRule,
  };
}
