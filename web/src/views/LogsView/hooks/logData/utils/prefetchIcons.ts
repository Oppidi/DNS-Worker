/**
 * @file prefetchIcons.ts
 * @description Background domain favicon prefetching via Service Worker.
 */

import type { LogEntry } from "../../../types";
import { normalizeIconDomain } from "../../../../../utils/domainIcon";
import { isEncryptedLogLocked } from "../../../utils/logDisplay";

export function prefetchDomainIcons(logs: LogEntry[]): void {
  if (!logs || logs.length === 0) return;
  if ("serviceWorker" in navigator && navigator.serviceWorker.controller) {
    const domains = Array.from(
      new Set(
        logs
          .filter((log) => !isEncryptedLogLocked(log))
          .map((log) => normalizeIconDomain(log.domain))
          .filter((d): d is string => Boolean(d))
      )
    );
    if (domains.length === 0) return;
    navigator.serviceWorker.controller.postMessage({
      type: "PREFETCH_ICONS",
      domains
    });
  }
}
