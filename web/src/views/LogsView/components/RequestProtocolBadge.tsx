import React from "react";
import { clsx } from "clsx";
import { useTranslation } from "react-i18next";

export interface RequestProtocolBadgeProps {
  /** Inbound DNS transport protocol string (e.g. `DoH`, `DoH3`, `DoT`, `DoQ`, `Classic`). */
  protocol: string;
  /** Optional extra class names for positioning/alignment. */
  className?: string;
}

type KnownProtocolKey = "DOH" | "DOH3" | "DOT" | "DOQ" | "CLASSIC";

const PROTOCOL_TITLES: Record<KnownProtocolKey, string> = {
  DOH: "DoH (DNS over HTTPS)",
  DOH3: "DoH3 (DNS over HTTP/3)",
  DOT: "DoT (DNS over TLS)",
  DOQ: "DoQ (DNS over QUIC)",
  CLASSIC: "Classic (UDP/TCP :53)",
};

/**
 * Renders an individual heavy rounded-stroke geometric vector glyph for known DNS protocol labels.
 * Coordinate baseline: cap top `y=3`, lowercase x-height `y=6.4`, baseline `y=13`.
 */
function renderRoundedGlyph(char: string, dx: number, key: string): React.ReactNode {
  switch (char) {
    case "D":
      return (
        <path
          key={key}
          d={`M${dx} 3 H${dx + 2.9} C${dx + 6.1} 3 ${dx + 7.3} 5.1 ${dx + 7.3} 8 C${dx + 7.3} 10.9 ${dx + 6.1} 13 ${dx + 2.9} 13 H${dx} Z`}
        />
      );
    case "o":
      return (
        <ellipse
          key={key}
          cx={dx + 3.3}
          cy={9.65}
          rx={3.3}
          ry={3.35}
        />
      );
    case "H":
      return (
        <path
          key={key}
          d={`M${dx} 3 V13 M${dx + 7.2} 3 V13 M${dx} 8 H${dx + 7.2}`}
        />
      );
    case "3":
      return (
        <path
          key={key}
          d={`M${dx + 0.4} 4.2 C${dx + 1.5} 3 ${dx + 5.8} 3 ${dx + 5.8} 5.4 C${dx + 5.8} 7.4 ${dx + 3.8} 8 ${dx + 2.1} 8 C${dx + 4.1} 8 ${dx + 6} 8.8 ${dx + 6} 10.6 C${dx + 6} 13 ${dx + 1.5} 13.1 ${dx + 0.3} 12`}
        />
      );
    case "T":
      return (
        <path
          key={key}
          d={`M${dx} 3 H${dx + 7.2} M${dx + 3.6} 3 V13`}
        />
      );
    case "Q":
      return (
        <path
          key={key}
          d={`M${dx + 3.7} 3 C${dx + 6.1} 3 ${dx + 7.5} 5.1 ${dx + 7.5} 8 C${dx + 7.5} 10.9 ${dx + 6.1} 13 ${dx + 3.7} 13 C${dx + 1.3} 13 ${dx} 10.9 ${dx} 8 C${dx} 5.1 ${dx + 1.3} 3 ${dx + 3.7} 3 Z M${dx + 5} 10.6 L${dx + 7.5} 13.5`}
        />
      );
    case "C":
      return (
        <path
          key={key}
          d={`M${dx + 6.7} 4.6 C${dx + 5.7} 3.3 ${dx + 4.5} 3 ${dx + 3.3} 3 C${dx + 1.2} 3 ${dx} 5.1 ${dx} 8 C${dx} 10.9 ${dx + 1.2} 13 ${dx + 3.3} 13 C${dx + 4.5} 13 ${dx + 5.7} 12.7 ${dx + 6.7} 11.4`}
        />
      );
    case "l":
      return (
        <path
          key={key}
          d={`M${dx + 0.4} 3 V11.7 Q${dx + 0.4} 13 ${dx + 1.8} 13`}
        />
      );
    case "s":
      return (
        <path
          key={key}
          d={`M${dx + 5} 7.4 C${dx + 4.4} 6.4 ${dx + 3.1} 6.3 ${dx + 2.1} 6.3 C${dx + 0.8} 6.4 ${dx + 0.2} 7.3 ${dx + 0.5} 8.1 C${dx + 0.9} 9 ${dx + 4.6} 9.4 ${dx + 5.1} 10.6 C${dx + 5.4} 11.8 ${dx + 4.4} 13 ${dx + 2.5} 13 C${dx + 1.3} 13 ${dx + 0.4} 12.4 ${dx} 11.7`}
        />
      );
    case ".":
      return (
        <circle
          key={key}
          cx={dx + 1.3}
          cy={12.8}
          r={1.45}
          fill="currentColor"
          stroke="none"
        />
      );
    default:
      return null;
  }
}

interface GlyphPlacement {
  char: string;
  dx: number;
}

const KNOWN_GLYPH_LAYOUTS: Record<KnownProtocolKey, readonly GlyphPlacement[]> = {
  DOH: [
    { char: "D", dx: 15.3 },
    { char: "o", dx: 25.8 },
    { char: "H", dx: 35.8 },
  ],
  DOH3: [
    { char: "D", dx: 5.8 },
    { char: "o", dx: 16.4 },
    { char: "H", dx: 26.4 },
    { char: "3", dx: 37.0 },
  ],
  DOT: [
    { char: "D", dx: 16.0 },
    { char: "o", dx: 26.5 },
    { char: "T", dx: 35.8 },
  ],
  DOQ: [
    { char: "D", dx: 15.1 },
    { char: "o", dx: 25.6 },
    { char: "Q", dx: 35.5 },
  ],
  CLASSIC: [
    { char: "C", dx: 18.2 },
    { char: "l", dx: 28.0 },
    { char: "s", dx: 33.0 },
    { char: ".", dx: 41.5 },
  ],
};

function normalizeKnownProtocol(protocol: string): KnownProtocolKey | null {
  const upper = protocol.trim().toUpperCase();
  if (
    upper === "DOH" ||
    upper === "DOH3" ||
    upper === "DOT" ||
    upper === "DOQ" ||
    upper === "CLASSIC"
  ) {
    return upper;
  }
  return null;
}

/**
 * Derives a normalized DNS protocol label (`DoH`, `DoH3`, `DoT`, `DoQ`, `Classic`)
 * from an upstream server URL or DNS Stamp (`sdns://...`) for badge display.
 *
 * @param upstream - Configured or logged upstream server string.
 * @returns Normalized protocol label, or `null` if unavailable.
 */
export function deriveUpstreamProtocol(upstream?: string | null): string | null {
  const trimmed = (upstream || "").trim();
  if (!trimmed || trimmed === "-") return null;

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("h3://")) return "DoH3";
  if (lower.startsWith("https://") || lower.startsWith("http://")) return "DoH";
  if (lower.startsWith("tls://") || lower.startsWith("dot://")) return "DoT";
  if (lower.startsWith("quic://") || lower.startsWith("doq://")) return "DoQ";
  if (lower.startsWith("tcp://") || lower.startsWith("udp://")) return "Classic";

  if (lower.startsWith("sdns://")) {
    try {
      const b64 = trimmed.slice(7).replace(/-/g, "+").replace(/_/g, "/");
      const firstByte = atob(b64.slice(0, 4)).charCodeAt(0);
      if (firstByte === 0x02 || firstByte === 0x05) return "DoH";
      if (firstByte === 0x03) return "DoT";
      if (firstByte === 0x04) return "DoQ";
      if (firstByte === 0x00) return "Classic";
    } catch {
      return null;
    }
  }

  return "Classic";
}

/**
 * Renders a backdrop-free, heavy translucent rounded-stroke SVG label sized below 1/2 of the Access Point font size.
 *
 * @param props - Component props containing the request protocol label and optional classes.
 * @returns Compact bold translucent rounded vector SVG label with outer drop shadow and localized tooltip.
 */
export const RequestProtocolBadge: React.FC<RequestProtocolBadgeProps> = ({
  protocol,
  className,
}): React.ReactNode => {
  const { t } = useTranslation();
  const known = normalizeKnownProtocol(protocol);
  const fullTitle = known ? PROTOCOL_TITLES[known] : protocol.trim() || "DNS";
  const tooltip = `${t("logs.detailProtocol", "请求类型")}: ${fullTitle}`;
  const glyphPlacements = known ? KNOWN_GLYPH_LAYOUTS[known] : null;

  return (
    <span
      className={clsx(
        "inline-flex items-center justify-end shrink-0 select-none",
        "text-gray-700/60 dark:text-gray-200/55",
        "w-[20px] h-[7px]",
        className
      )}
      title={tooltip}
      aria-label={fullTitle}
    >
      <svg
        viewBox="0 0 46 16"
        width={20}
        height={7}
        className="block overflow-visible drop-shadow-[0_1px_1.5px_rgba(0,0,0,0.3)] dark:drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]"
        role="img"
        aria-hidden="true"
      >
        {glyphPlacements ? (
          <g
            fill="none"
            stroke="currentColor"
            strokeWidth={3}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {glyphPlacements.map((item, idx) =>
              renderRoundedGlyph(item.char, item.dx, `${item.char}-${idx}`)
            )}
          </g>
        ) : (
          <text
            x={44}
            y={8.5}
            textAnchor="end"
            dominantBaseline="central"
            fill="currentColor"
            fontSize={8}
            fontWeight="700"
            letterSpacing={-0.6}
            fontFamily="ui-rounded, 'SF Pro Rounded', 'Nunito', sans-serif"
          >
            {protocol.trim().slice(0, 4) || "DNS"}
          </text>
        )}
      </svg>
    </span>
  );
};
