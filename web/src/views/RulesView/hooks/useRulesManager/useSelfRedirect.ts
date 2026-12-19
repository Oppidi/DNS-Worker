import { useState, useEffect, useMemo, useCallback, type Dispatch, type SetStateAction } from "react";
import type { Rule } from "../../types";
import { getClientInfo, resolveDomainWithCloudflareCheck } from "../../../../services";
import type { NewRuleDraft } from "./types";

interface UseSelfRedirectParams {
  rules: Rule[];
  setNewRule: Dispatch<SetStateAction<NewRuleDraft>>;
}

interface UseSelfRedirectResult {
  hasSelfRedirect: boolean;
  isCloudflareDomain: boolean;
  substituteDomain: string;
  isPromptOpen: boolean;
  setIsPromptOpen: (open: boolean) => void;
  handleApplySelfRedirect: (targetCname?: string) => void;
}

/**
 * Tracks Cloudflare domain status, substitute domain config, and self-redirect
 * prompt state for the current host inside RulesView.
 */
export function useSelfRedirect({
  rules,
  setNewRule,
}: UseSelfRedirectParams): UseSelfRedirectResult {
  const [substituteDomain, setSubstituteDomain] = useState<string>("www.wto.org");
  const [isCloudflareDomain, setIsCloudflareDomain] = useState<boolean>(false);
  const [isPromptOpen, setIsPromptOpen] = useState(false);

  useEffect(() => {
    let active = true;
    Promise.all([
      getClientInfo(),
      resolveDomainWithCloudflareCheck(window.location.hostname),
    ])
      .then(([info, resolved]) => {
        if (!active) return;
        if (info.substituteDomain) {
          setSubstituteDomain(info.substituteDomain);
        }
        setIsCloudflareDomain(
          info.isDemoMode ? Boolean(info.isCloudflareDomain) : Boolean(resolved.isCloudflare)
        );
      })
      .catch((e) => console.warn("Failed to fetch clientInfo/CF status for substituteDomain:", e));
    return () => {
      active = false;
    };
  }, []);

  const hasSelfRedirect = useMemo(() => {
    const currentHost = window.location.hostname.trim().toLowerCase();
    if (!currentHost) return false;
    return rules.some((r) => {
      if (r.type !== "REDIRECT") return false;
      const pattern = r.pattern.trim().toLowerCase();
      return pattern === currentHost || pattern === `*.${currentHost}`;
    });
  }, [rules]);

  const handleApplySelfRedirect = useCallback(
    (targetCname?: string): void => {
      const effectiveTarget = (targetCname ?? substituteDomain).trim() || substituteDomain || "www.wto.org";
      setIsPromptOpen(false);
      setNewRule({
        type: "REDIRECT",
        pattern: window.location.hostname,
        include_subdomains: false,
        v_a: "",
        v_aaaa: "",
        v_txt: "",
        v_cname: effectiveTarget,
      });
      setTimeout(() => {
        document.getElementById("rule-pattern")?.focus();
      }, 100);
    },
    [setNewRule, substituteDomain]
  );

  return {
    hasSelfRedirect,
    isCloudflareDomain,
    substituteDomain,
    isPromptOpen,
    setIsPromptOpen,
    handleApplySelfRedirect,
  };
}
