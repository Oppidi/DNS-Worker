import React, { useEffect, useState, useCallback, useRef } from "react";
import { clsx } from "clsx";
import { useMainScrollContainer } from "../layouts/HeaderTitleContext";

export interface TocItem {
  /** Target section DOM element id. */
  id: string;
  /** Localized display label. */
  label: string;
}

export interface FloatingPageTocProps {
  /** Ordered list of page sections to display in the right-side directory. */
  items: TocItem[];
  /** Optional accessible label for the `<nav>` landmark. */
  ariaLabel?: string;
  /** Additional classes for the `<aside>` wrapper. */
  className?: string;
}

const ACTIVE_OFFSET_PX = 96;
const BOTTOM_THRESHOLD_PX = 8;

/**
 * Subtle right-hand sticky table of contents with scroll-spy tracking and exact per-item opacity states:
 * - Idle inactive item: 30%
 * - Hovering the TOC container (inactive item): 50%
 * - Hovering a specific inactive item: 70%
 * - Active (current) item: 90%
 *
 * Opacity is applied per element rather than on the parent `<nav>` so CSS opacity multiplication
 * never dims the active item or hovered entry below its target percentage.
 */
export const FloatingPageToc: React.FC<FloatingPageTocProps> = ({
  items,
  ariaLabel = "Page directory",
  className,
}) => {
  const scrollContainer = useMainScrollContainer();
  const [activeId, setActiveId] = useState<string>(() => items[0]?.id ?? "");
  const [isNavHovered, setIsNavHovered] = useState<boolean>(false);
  const [hoveredItemId, setHoveredItemId] = useState<string | null>(null);
  const manualTargetRef = useRef<{ id: string; until: number } | null>(null);

  const computeActiveId = useCallback((): string => {
    if (items.length === 0) return "";
    if (!scrollContainer) return items[0].id;

    const manual = manualTargetRef.current;
    if (manual && Date.now() < manual.until) {
      return manual.id;
    }

    const { scrollTop, scrollHeight, clientHeight } = scrollContainer;
    if (scrollHeight > clientHeight && scrollTop + clientHeight >= scrollHeight - BOTTOM_THRESHOLD_PX) {
      return items[items.length - 1].id;
    }

    const containerTop = scrollContainer.getBoundingClientRect().top;
    let current = items[0].id;

    for (let i = 0; i < items.length; i++) {
      const el = document.getElementById(items[i].id);
      if (!el) continue;
      const topOffset = el.getBoundingClientRect().top - containerTop;
      if (topOffset <= ACTIVE_OFFSET_PX) {
        current = items[i].id;
      } else {
        break;
      }
    }

    return current;
  }, [items, scrollContainer]);

  useEffect(() => {
    if (items.length === 0) return;

    let rafId: number | null = null;
    const scheduleSync = (): void => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        const nextId = computeActiveId();
        setActiveId((prev) => (prev === nextId ? prev : nextId));
      });
    };

    scheduleSync();

    if (scrollContainer) {
      scrollContainer.addEventListener("scroll", scheduleSync, { passive: true });
    }
    window.addEventListener("resize", scheduleSync, { passive: true });

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      if (scrollContainer) {
        scrollContainer.removeEventListener("scroll", scheduleSync);
      }
      window.removeEventListener("resize", scheduleSync);
    };
  }, [items, scrollContainer, computeActiveId]);

  const handleNavigate = (id: string): void => {
    const el = document.getElementById(id);
    if (!el) return;

    manualTargetRef.current = { id, until: Date.now() + 700 };
    setActiveId(id);

    if (scrollContainer) {
      const containerTop = scrollContainer.getBoundingClientRect().top;
      const targetTop = Math.max(0, el.getBoundingClientRect().top - containerTop + scrollContainer.scrollTop - 12);
      scrollContainer.scrollTo({ top: targetTop, behavior: "smooth" });
    } else {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  if (items.length === 0) {
    return null;
  }

  return (
    <aside
      className={clsx("hidden xl:block w-44 shrink-0 sticky top-6 self-start select-none", className)}
    >
      <nav
        aria-label={ariaLabel}
        onMouseEnter={() => setIsNavHovered(true)}
        onMouseLeave={() => {
          setIsNavHovered(false);
          setHoveredItemId(null);
        }}
        className="border-l border-slate-300/60 dark:border-slate-700/70 pl-3 py-1"
      >
        <ul className="m-0 p-0 list-none space-y-1">
          {items.map((item) => {
            const isActive = item.id === activeId;
            const isHovered = item.id === hoveredItemId;
            const itemOpacity = isActive ? 0.9 : isHovered ? 0.7 : isNavHovered ? 0.5 : 0.3;

            return (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => handleNavigate(item.id)}
                  onMouseEnter={() => setHoveredItemId(item.id)}
                  onMouseLeave={() => setHoveredItemId((prev) => (prev === item.id ? null : prev))}
                  style={{ opacity: itemOpacity }}
                  aria-current={isActive ? "location" : undefined}
                  className={clsx(
                    "relative w-full text-left bg-transparent border-0 py-1 px-1.5 rounded text-xs leading-snug cursor-pointer transition-opacity duration-200 whitespace-normal wrap-break-word block",
                    isActive
                      ? "font-semibold text-slate-900 dark:text-slate-100"
                      : "font-normal text-slate-700 dark:text-slate-300"
                  )}
                  title={item.label}
                >
                  {isActive && (
                    <span
                      aria-hidden="true"
                      className="absolute -left-3.25 top-1.5 bottom-1.5 w-0.5 rounded-full bg-slate-900 dark:bg-slate-100"
                    />
                  )}
                  {item.label}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>
    </aside>
  );
};
