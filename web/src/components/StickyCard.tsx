import React from "react";
import { Card, Elevation, H4 } from "@blueprintjs/core";
import { clsx } from "clsx";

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
  className,
}) => {
  return (
    <div
      onClick={onClick}
      className={clsx(
        "bp6-card-sticky-header flex flex-wrap items-center justify-between gap-3 px-6 py-3.5 rounded-t-md border-b",
        sticky && "sticky top-0 z-30 shadow-xs",
        onClick && "cursor-pointer select-none",
        className
      )}
    >
      <H4 className="flex items-center gap-2 text-base font-semibold m-0 min-w-0">
        {icon && <span className="shrink-0 flex items-center">{icon}</span>}
        <span className="truncate">{title}</span>
      </H4>
      {actions && (
        <div className="flex flex-wrap items-center gap-2 ml-auto max-w-full min-w-0">{actions}</div>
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
  return (
    <Card elevation={elevation} className={clsx("p-0!", className)}>
      <StickyCardHeader
        title={title}
        icon={icon}
        actions={actions}
        sticky={stickyHeader}
        onClick={onHeaderClick}
        className={clsx(collapsed && "border-b-0 rounded-md", headerClassName)}
      />
      {!collapsed && <div className={clsx("p-6", bodyClassName)}>{children}</div>}
    </Card>
  );
};
