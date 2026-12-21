import { useState, useEffect, useCallback, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import { Intent } from "@blueprintjs/core";
import type { Rule, ProfileSettings } from "../../types";
import { downloadAdGuardRulesList } from "../../utils/adguardExport";
import { getProfileRules, getProfileDetails } from "../../../../services";
import { subscribeWebMcpDataChanged } from "../../../../webmcp";
import type { NewRuleDraft, UseRulesManagerParams, UseRulesManagerResult } from "./types";
import { useSelfRedirect } from "./useSelfRedirect";
import { useRuleCrud } from "./useRuleCrud";
import { useBulkRuleActions } from "./useBulkRuleActions";

export type { NewRuleDraft, UseRulesManagerParams, UseRulesManagerResult };

/**
 * Manages rule CRUD, bulk actions, AdGuard list export, prefill handling,
 * and self-redirect helper state for a profile's RulesView.
 */
export function useRulesManager({
  profileId,
  toasterRef,
  t,
}: UseRulesManagerParams): UseRulesManagerResult {
  const [searchParams] = useSearchParams();
  const appliedQueryPrefillRef = useRef<string | null>(null);
  const [rules, setRules] = useState<Rule[]>([]);
  const [settings, setSettings] = useState<ProfileSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedRuleIds, setSelectedRuleIds] = useState<number[]>([]);

  const fetchRules = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const [rulesData, profileData] = await Promise.all([
        getProfileRules(profileId),
        getProfileDetails(profileId),
      ]);

      setRules(rulesData);
      const validIds = new Set(rulesData.map((r) => r.id));
      setSelectedRuleIds((prev) => prev.filter((id) => validIds.has(id)));
      setSettings(JSON.parse(profileData.settings || "{}"));
    } catch (e) {
      console.error("Failed to fetch data", e);
    } finally {
      setLoading(false);
    }
  }, [profileId]);

  const crud = useRuleCrud({ profileId, rules, fetchRules, toasterRef, t });
  const selfRedirect = useSelfRedirect({ rules, setNewRule: crud.setNewRule });
  const bulk = useBulkRuleActions({
    profileId,
    rules,
    selectedRuleIds,
    setSelectedRuleIds,
    fetchRules,
    toasterRef,
    t,
  });

  useEffect(() => {
    const queryDomain = searchParams.get("domain");
    const rawType = searchParams.get("type")?.toUpperCase();
    const queryType: "ALLOW" | "BLOCK" | "REDIRECT" | null =
      rawType === "ALLOW" || rawType === "BLOCK" || rawType === "REDIRECT" ? rawType : null;
    const queryRecordType = searchParams.get("recordType") || undefined;
    const querySignature = queryDomain
      ? `${queryDomain}|${queryType || "ALLOW"}|${queryRecordType || ""}`
      : null;

    if (queryDomain && querySignature && appliedQueryPrefillRef.current !== querySignature) {
      appliedQueryPrefillRef.current = querySignature;
      crud.setNewRule({
        type: queryType || "ALLOW",
        pattern: queryDomain,
        include_subdomains: false,
        v_a: queryRecordType === "A" ? "0.0.0.0" : "",
        v_aaaa: queryRecordType === "AAAA" ? "::" : "",
        v_txt: queryRecordType === "TXT" ? "Pre-filled" : "",
        v_cname: queryRecordType === "CNAME" ? "target.com" : "",
      });
      setTimeout(() => {
        document.getElementById("rule-pattern")?.focus();
      }, 100);
    }
  }, [crud.setNewRule, searchParams]);

  useEffect(() => {
    setSelectedRuleIds([]);
    void fetchRules();
  }, [fetchRules]);

  // Auto-refresh custom rules when an authorized WebMCP agent mutates rules for this Profile
  useEffect(() => {
    return subscribeWebMcpDataChanged((detail) => {
      if (
        (detail.scope === "rules" || detail.scope === "all") &&
        (!detail.profileId || detail.profileId === profileId)
      ) {
        void fetchRules();
      }
    });
  }, [fetchRules, profileId]);

  const getBlockDetail = useCallback((): string => {
    if (!settings) return t("rules.detailBlock");
    const mode = settings.block_mode || "NULL_IP";
    switch (mode) {
      case "NXDOMAIN":
        return "NXDOMAIN";
      case "NODATA":
        return "NODATA";
      case "CUSTOM_IP":
        return `${settings.custom_block_ipv4 || "0.0.0.0"} / ${settings.custom_block_ipv6 || "::"}`;
      default:
        return "0.0.0.0 / ::";
    }
  }, [settings, t]);

  const handleExportAdGuardList = useCallback(
    (targetRules: Rule[]): void => {
      const safeProfileLabel = profileId
        .trim()
        .replace(/[^a-zA-Z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "");
      const filename = `dns-worker-rules-${safeProfileLabel || "profile"}.txt`;
      const exportedCount = downloadAdGuardRulesList(targetRules, filename, profileId);
      if (exportedCount === 0) {
        toasterRef?.current?.show({
          message: t("rules.exportEmpty", "没有可导出的规则"),
          intent: Intent.WARNING,
        });
        return;
      }
      toasterRef?.current?.show({
        message: t("rules.exportSuccess", {
          count: exportedCount,
          defaultValue: `已导出 ${exportedCount} 条 AdGuard Home 兼容规则`,
        }),
        intent: Intent.SUCCESS,
      });
    },
    [profileId, t, toasterRef]
  );

  return {
    rules,
    settings,
    loading,
    ...crud,
    selectedRuleIds,
    setSelectedRuleIds,
    ...bulk,
    ...selfRedirect,
    getBlockDetail,
    handleExportAdGuardList,
  };
}
