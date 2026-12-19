import type { Dispatch, RefObject, SetStateAction } from "react";
import type { OverlayToaster } from "@blueprintjs/core";
import type { TFunction } from "i18next";
import type { Rule, ProfileSettings } from "../../types";

export interface NewRuleDraft {
  type: Rule["type"];
  pattern: string;
  include_subdomains?: boolean;
  v_a: string;
  v_aaaa: string;
  v_txt: string;
  v_cname: string;
}

export const INITIAL_NEW_RULE: NewRuleDraft = {
  type: "BLOCK",
  pattern: "",
  include_subdomains: false,
  v_a: "",
  v_aaaa: "",
  v_txt: "",
  v_cname: "",
};

export interface UseRulesManagerParams {
  profileId: string;
  toasterRef?: RefObject<OverlayToaster | null>;
  t: TFunction;
}

export interface UseRulesManagerResult {
  rules: Rule[];
  settings: ProfileSettings | null;
  loading: boolean;
  isAdding: boolean;
  isSaving: boolean;
  isDeleting: boolean;
  newRule: NewRuleDraft;
  setNewRule: Dispatch<SetStateAction<NewRuleDraft>>;
  editRule: Rule | null;
  setEditRule: Dispatch<SetStateAction<Rule | null>>;
  selectedRuleIds: number[];
  setSelectedRuleIds: Dispatch<SetStateAction<number[]>>;
  selectedRules: Rule[];
  hasActiveSelected: boolean;
  hasDisabledSelected: boolean;
  isBulkDeleteAlertOpen: boolean;
  setIsBulkDeleteAlertOpen: (open: boolean) => void;
  isDeletingBulk: boolean;
  isTogglingBulk: boolean;
  hasSelfRedirect: boolean;
  isCloudflareDomain: boolean;
  substituteDomain: string;
  isPromptOpen: boolean;
  setIsPromptOpen: (open: boolean) => void;
  handleApplySelfRedirect: (targetCname?: string) => void;
  getBlockDetail: () => string;
  addRule: () => Promise<void>;
  saveEditRule: () => Promise<void>;
  cancelEdit: () => void;
  startEdit: (rule: Rule) => void;
  deleteRule: (id: number) => Promise<void>;
  handleToggleSelectRule: (id: number) => void;
  handleToggleSelectAll: (checked: boolean) => void;
  handleBulkToggleEnabled: (enabled: boolean) => Promise<void>;
  handleConfirmBulkDelete: () => Promise<void>;
  handleExportAdGuardList: (targetRules: Rule[]) => void;
}
