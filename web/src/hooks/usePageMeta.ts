import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { APP_NAME } from "../constants/app";

export interface UsePageMetaOptions {
  /** True when rendering the unauthenticated landing / login screen (`AuthView`). */
  isAuthPage?: boolean;
}

export interface PageMeta {
  title: string;
  description: string;
}

/**
 * Resolves the active host/domain for the landing/login page title suffix.
 */
function resolveCurrentHost(): string {
  if (typeof window === "undefined") {
    return "";
  }
  return (window.location.host || window.location.hostname || "").trim();
}

/**
 * Custom hook to generate localized page title and SEO meta description based on the current location.
 */
export function usePageMeta(options: UsePageMetaOptions = {}): PageMeta {
  const { t } = useTranslation();
  const location = useLocation();

  const getPageMeta = (path: string): PageMeta => {
    let moduleName = "";
    let description = t(
      "meta.defaultDesc",
      "Secure, fast, and customizable DNS resolution for all your devices. Based on Cloudflare Workers. Open-source and privacy-focused."
    );

    if (options.isAuthPage || path === "/") {
      const currentHost = resolveCurrentHost();
      return {
        title: currentHost ? `${APP_NAME} | ${currentHost}` : APP_NAME,
        description,
      };
    }

    if (path === "/dash") {
      moduleName = t("nav.collections", t("common.selectProfile"));
    } else if (path === "/account") {
      moduleName = t("common.account");
    } else if (path === "/system") {
      moduleName = t("common.system");
    } else if (path === "/access-points/manage") {
      moduleName = t("setup.manageAccessPoints", "Manage Access Points");
    } else if (path.endsWith("/setup")) {
      moduleName = t("nav.setup");
      description = t("meta.setupDesc", `Configure your devices to use ${APP_NAME}.`);
    } else if (path.endsWith("/filter")) {
      moduleName = t("nav.filter");
    } else if (path.endsWith("/rules")) {
      moduleName = t("nav.rules");
    } else if (path.endsWith("/settings")) {
      moduleName = t("nav.settings");
    } else if (path.endsWith("/stats")) {
      moduleName = t("nav.stats");
    } else if (path.endsWith("/logs")) {
      moduleName = t("nav.logs");
    }

    const title = moduleName ? `${moduleName} | ${APP_NAME}` : APP_NAME;
    return { title, description };
  };

  return getPageMeta(location.pathname);
}
