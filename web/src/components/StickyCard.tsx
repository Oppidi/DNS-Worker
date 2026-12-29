import React, { createContext, useContext, useState } from "react";
import { Card, Elevation, H4 } from "@blueprintjs/core";
import { ChevronDown } from "lucide-react";
import { clsx } from "clsx";
import { useIsMobile } from "../hooks/useIsMobile";

/**
 * Context enabling automatic mobile-only collapse (default collapsed) on descendant
 * `StickyCard` and `useMobileCardCollapse()` consumers (used by `/system` and `/account`).
 */
const StickyCardMobileCollapseContext = createContext<boolean>(false);

export interface StickyCardMobileCollapseProviderProps {
  /** Whether descendant cards collapse by default on mobile viewports (`< 768px`). */
  enabled?: boolean;
  children: React.ReactNode;
}

/**
 * Opts all descendant `StickyCard` instances in a page into mobile-only accordion collapse.
 */
export const StickyCardMobileCollapseProvider: React.FC<StickyCardMobileCollapseProviderProps> = ({
  enabled = true,
  children,
}) => {
  return (
    <StickyCardMobileCollapseContext.Provider value={enabled}>
      {children}
    </StickyCardMobileCollapseContext.Provider>
  );
};

export interface MobileCardCollapseState {
  /** True when the card is currently collapsible by tapping its header on mobile. */
  isCollapsible: boolean;
  /** True when the card body should be hidden. */
  isCollapsed: boolean;
  /** Toggle handler when `isCollapsible` is true, otherwise `undefined`. */
  onToggle?: () => void;
}

/**
 * Shared mobile collapse hook for custom card layouts (such as `SystemSettingsCard`,
 * which renders `StickyCardHeader` directly inside a `<form>`).
 *
 * @param controlled - Set true if the card already manages its own collapse state.
 * @param defaultCollapsed - Initial collapsed state on mobile (default: `true`).
 */
export function useMobileCardCollapse(
  controlled = false,
  defaultCollapsed = true
): MobileCardCollapseState {
  const groupEnabled = useContext(StickyCardMobileCollapseContext);
  const isMobile = useIsMobile();
  const [mobileCollapsed, setMobileCollapsed] = useState<boolean>(defaultCollapsed);

  const isCollapsible = groupEnabled && isMobile && !controlled;
  return {
    isCollapsible,
    isCollapsed: isCollapsible && mobileCollapsed,
    onToggle: isCollapsible ? () => setMobileCollapsed((prev) => !prev) : undefined,
  };
}

export interface StickyCardHeaderProps {
  /** Primary card title text or element. */
  title: React.ReactNode;
  /** Optional leading icon rendered inline before the title. */
  icon?: React.ReactNode;
  /** Optional right-aligned actions (status badges, Cancel/Save buttons, etc.). */
  actions?: React.ReactNode;
  /** Enables sticking flush to the top of the scroll container (default: true). */
  sticky?: boolean;
  /** Optional click handler on the header bar (e.g., collapsible cards). */
  onClick?: () => void;
  /** Shows a collapse/expand chevron indicator aligned to the header right edge. */
  showChevron?: boolean;
  /** Current collapsed state (used for chevron rotation and `aria-expanded`). */
  collapsed?: boolean;
  /** Additional classes applied to the header container. */
  className?: string;
}

/**
 * Reusable card title bar that pins cleanly to the top edge of the active scrollport
 * while keeping card surface color and border tokens unified with Blueprint overrides in `index.css`.
 * Can be placed directly inside a `<form>` or used via {@link StickyCard}.
 */
export const StickyCardHeader: React.FC<StickyCardHeaderProps> = ({
  title,
  icon,
  actions,
  sticky = true,
  onClick,
  showChevron = false,
  collapsed = false,
  className,
}) => {
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!onClick) return;
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onClick();
    }
  };

  return (
    <div
      onClick={onClick}
      onKeyDown={onClick ? handleKeyDown : undefined}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      aria-expanded={onClick ? !collapsed : undefined}
      className={clsx(
        "bp6-card-sticky-header flex flex-wrap items-center justify-between gap-3 px-6 py-3.5 rounded-t-md border-b",
        sticky && "sticky top-0 z-30 shadow-xs",
        onClick && "cursor-pointer select-none",
        className
      )}
    >
      <div className={clsx("flex items-center justify-between gap-2 min-w-0", showChevron && "w-full")}>
        <H4 className="flex items-center gap-2 text-base font-semibold m-0 min-w-0">
          {icon && <span className="shrink-0 flex items-center">{icon}</span>}
          <span className="truncate">{title}</span>
        </H4>
        {showChevron && (
          <ChevronDown
            size={16}
            className={clsx(
              "text-gray-400 shrink-0 transition-transform duration-200",
              !collapsed && "rotate-180"
            )}
          />
        )}
      </div>
      {actions && (
        <div
          onClick={onClick ? (e) => e.stopPropagation() : undefined}
          onKeyDown={onClick ? (e) => e.stopPropagation() : undefined}
          className={clsx(
            "flex flex-wrap items-center gap-2 max-w-full min-w-0",
            showChevron ? "w-full" : "ml-auto"
          )}
        >
          {actions}
        </div>
      )}
    </div>
  );
};

export interface StickyCardProps {
  /** Primary card title text or element. */
  title: React.ReactNode;
  /** Optional leading icon rendered inline before the title. */
  icon?: React.ReactNode;
  /** Optional right-aligned actions (status badges, Cancel/Save buttons, etc.). */
  actions?: React.ReactNode;
  /** Enables sticky behavior on the card header (default: true). */
  stickyHeader?: boolean;
  /** Blueprint card elevation (default: `Elevation.ONE`). */
  elevation?: Elevation;
  /** Optional click handler on the header bar (e.g., collapsible cards). */
  onHeaderClick?: () => void;
  /** Hide the body container when collapsed (keeps clean header borders). */
  collapsed?: boolean;
  /** Additional classes for the outer `<Card>`. */
  className?: string;
  /** Additional classes for the header bar. */
  headerClassName?: string;
  /** Additional classes for the inner body container. */
  bodyClassName?: string;
  children: React.ReactNode;
}

/**
 * General-purpose Card component with an integrated sticky title bar and action slot.
 * Because `Card` omits `overflow-hidden`, `StickyCardHeader` pins directly against the
 * `MainLayout` scroll container right beneath `HeaderNavbar` with zero overlap.
 */
export const StickyCard: React.FC<StickyCardProps> = ({
  title,
  icon,
  actions,
  stickyHeader = true,
  elevation = Elevation.ONE,
  onHeaderClick,
  collapsed = false,
  className,
  headerClassName,
  bodyClassName,
  children,
}) => {
  const isControlled = onHeaderClick !== undefined;
  const mobileCollapse = useMobileCardCollapse(isControlled);
  const effectiveCollapsed = isControlled ? collapsed : mobileCollapse.isCollapsed;
  const effectiveHeaderClick = isControlled ? onHeaderClick : mobileCollapse.onToggle;
  const visibleActions = mobileCollapse.isCollapsible && effectiveCollapsed ? undefined : actions;

  return (
    <Card elevation={elevation} className={clsx("p-0!", className)}>
      <StickyCardHeader
        title={title}
        icon={icon}
        actions={visibleActions}
        sticky={stickyHeader}
        onClick={effectiveHeaderClick}
        showChevron={mobileCollapse.isCollapsible}
        collapsed={effectiveCollapsed}
        className={clsx(effectiveCollapsed && "border-b-0 rounded-md", headerClassName)}
      />
      {!effectiveCollapsed && <div className={clsx("p-6", bodyClassName)}>{children}</div>}
    </Card>
  );
};
