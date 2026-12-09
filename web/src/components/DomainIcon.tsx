import React, { useState, useEffect } from "react";
import { Globe } from "lucide-react";
import { getDomainIconUrl } from "../utils/domainIcon";

export interface DomainIconProps {
  domain: string;
  className?: string;
  fallbackMode?: "globe" | "hide" | "none";
}

/**
 * Renders a direct client-side domain favicon cached locally by the Service Worker,
 * avoiding any plaintext domain leak to the hosting backend `/api/*` endpoints.
 */
export const DomainIcon: React.FC<DomainIconProps> = ({
  domain,
  className = "w-4 h-4 rounded-sm shrink-0",
  fallbackMode = "globe",
}) => {
  const iconUrl = getDomainIconUrl(domain);
  const [failed, setFailed] = useState<boolean>(false);

  useEffect(() => {
    setFailed(false);
  }, [iconUrl]);

  if (!iconUrl || failed) {
    if (fallbackMode === "globe") {
      return <Globe size={14} className="text-gray-400 shrink-0" />;
    }
    if (fallbackMode === "hide") {
      return <span className={className} aria-hidden="true" />;
    }
    return null;
  }

  return (
    <img
      src={iconUrl}
      className={className}
      alt=""
      referrerPolicy="no-referrer"
      crossOrigin="anonymous"
      onError={() => setFailed(true)}
    />
  );
};
