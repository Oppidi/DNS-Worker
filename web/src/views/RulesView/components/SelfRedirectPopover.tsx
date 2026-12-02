import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  FormGroup,
  InputGroup,
  Intent,
  Menu,
  MenuItem,
  PopoverNext,
  Tag,
} from "@blueprintjs/core";
import { Globe } from "lucide-react";
import type { TFunction } from "i18next";

export interface SelfRedirectPopoverProps {
  isOpen: boolean;
  onInteraction: (nextOpenState: boolean) => void;
  onApply: (targetCname?: string) => void;
  substituteDomain: string;
  t: TFunction;
}

const FALLBACK_CLOUDFLARE_TARGETS = [
  "www.wto.org",
  "cloudflare-ech.com",
  "crypto.cloudflare.com",
  "one.one.one.one",
  "www.cloudflare.com",
] as const;

/**
 * Trigger tag and modal dialog offering to prefill a self-redirect CNAME rule
 * for Cloudflare-proxied dashboard domains, with selectable presets or custom target entry.
 */
export const SelfRedirectPopover: React.FC<SelfRedirectPopoverProps> = ({
  isOpen,
  onInteraction,
  onApply,
  substituteDomain,
  t,
}) => {
  const defaultTarget = substituteDomain || "www.wto.org";
  const [targetDomain, setTargetDomain] = useState<string>(defaultTarget);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setTargetDomain(defaultTarget);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 80);
    return () => window.clearTimeout(timer);
  }, [isOpen, defaultTarget]);

  const presetOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: Array<{ domain: string; isDefault: boolean }> = [];
    const candidates = [defaultTarget, ...FALLBACK_CLOUDFLARE_TARGETS];
    for (const raw of candidates) {
      const domain = raw.trim();
      if (!domain || seen.has(domain.toLowerCase())) continue;
      seen.add(domain.toLowerCase());
      options.push({
        domain,
        isDefault: domain.toLowerCase() === defaultTarget.toLowerCase(),
      });
    }
    return options;
  }, [defaultTarget]);

  const targetMenu = (
    <Menu className="min-w-72">
      {presetOptions.map((item) => (
        <MenuItem
          key={item.domain}
          text={item.domain}
          className="font-mono text-xs"
          onClick={() => setTargetDomain(item.domain)}
          labelElement={
            item.isDefault ? (
              <Tag minimal intent={Intent.PRIMARY} className="text-[10px]">
                SUBSTITUTE_DOMAIN
              </Tag>
            ) : undefined
          }
        />
      ))}
    </Menu>
  );

  const handleConfirm = (e: React.FormEvent): void => {
    e.preventDefault();
    const cleaned = targetDomain.trim();
    if (!cleaned) return;
    onApply(cleaned);
  };

  return (
    <>
      <Tag
        minimal
        interactive
        intent={Intent.PRIMARY}
        className="cursor-pointer select-none font-medium"
        onClick={() => onInteraction(true)}
      >
        {t("rules.addSelfRedirectTag", "增加本站重定向？")}
      </Tag>

      <Dialog
        isOpen={isOpen}
        onClose={() => onInteraction(false)}
        title={t("rules.selfRedirectDialogTitle", "增加本站重定向")}
        icon={<Globe size={18} />}
        style={{ width: "480px", maxWidth: "95vw" }}
      >
        <form onSubmit={handleConfirm}>
          <DialogBody className="space-y-4">
            <p className="text-sm text-gray-700 dark:text-gray-300 leading-relaxed m-0">
              {t(
                "rules.addSelfRedirectPrompt",
                "是否增加指向本站的 CNAME 规则，用于地区网络优化（中国大陆用户推荐）？"
              )}
            </p>

            <FormGroup
              label={t("rules.selfRedirectTargetLabel", "目标 CNAME 域名")}
              helperText={t(
                "rules.selfRedirectTargetHint",
                "默认使用服务端配置的 SUBSTITUTE_DOMAIN，也可从下拉列表选择或输入任意 Cloudflare 优选目标域名。"
              )}
              className="mb-0"
            >
              <InputGroup
                fill
                inputRef={inputRef}
                placeholder={defaultTarget}
                value={targetDomain}
                onChange={(e) => setTargetDomain(e.target.value)}
                onFocus={(e) => e.currentTarget.select()}
                className="font-mono text-sm"
                rightElement={
                  <PopoverNext
                    content={targetMenu}
                    placement="bottom-end"
                    animation="minimal"
                    arrow={false}
                    portalClassName="z-20000"
                  >
                    <Button variant="minimal" icon="chevron-down" />
                  </PopoverNext>
                }
              />
            </FormGroup>
          </DialogBody>

          <DialogFooter
            actions={
              <>
                <Button
                  type="button"
                  text={t("common.cancel", "取消")}
                  onClick={() => onInteraction(false)}
                />
                <Button
                  type="submit"
                  intent={Intent.PRIMARY}
                  text={t("common.confirm", "确认")}
                  disabled={!targetDomain.trim()}
                />
              </>
            }
          />
        </form>
      </Dialog>
    </>
  );
};
