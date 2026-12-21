import type { TFunction } from "i18next";

export interface CloudflareErrorInfo {
  isCf: boolean;
  isHtml: boolean;
  errorCode: string | null;
  errorDesc: string | null;
  rayId: string | null;
}

/**
 * Detects and parses Cloudflare error pages or HTML error responses.
 */
export function parseCloudflareError(bodyText?: string | null): CloudflareErrorInfo | null {
  if (!bodyText || typeof bodyText !== "string") return null;

  const trimmed = bodyText.trim();
  const isHtml = trimmed.startsWith("<!DOCTYPE") || trimmed.startsWith("<html") || /<[a-z][\s\S]*>/i.test(trimmed);
  const isCf = trimmed.includes("cf-error-details") || 
               trimmed.includes("cf-wrapper") || 
               trimmed.includes("cf.errors.css") || 
               trimmed.includes("Cloudflare Ray ID") || 
               /Worker threw exception/i.test(trimmed);

  if (!isHtml && !isCf) return null;

  // Extract Code (e.g. 1101, 1020, 520, etc.)
  const codeMatch = trimmed.match(/class=["']cf-error-code["'][^>]*>([^<]+)</i) || 
                    trimmed.match(/Error\s+([0-9]{3,4})/i);
  const errorCode = codeMatch ? codeMatch[1].trim() : null;

  // Extract Description / Headline
  const descMatch = trimmed.match(/data-translate=["']error_desc["'][^>]*>([^<]+)</i) ||
                    trimmed.match(/class=["']cf-subheadline["'][^>]*>([^<]+)</i) ||
                    trimmed.match(/<title>([^<|]+)/i);
  const errorDesc = descMatch ? descMatch[1].trim() : null;

  // Extract Ray ID
  const rayMatch = trimmed.match(/Ray ID:\s*<strong[^>]*>([a-f0-9]+)<\/strong>/i) ||
                   trimmed.match(/Ray ID:\s*([a-f0-9]+)/i) ||
                   trimmed.match(/Cloudflare Ray ID:\s*<strong[^>]*>([a-f0-9]+)<\/strong>/i);
  const rayId = rayMatch ? rayMatch[1].trim() : null;

  return {
    isCf,
    isHtml,
    errorCode,
    errorDesc,
    rayId
  };
}

export type TranslationFunction = TFunction<any, any> | ((key: any, ...args: any[]) => string);

/**
 * Formats API errors into concise, user-friendly messages.
 * Automatically intercepts Cloudflare error pages and converts them to 1-2 sentence prompts.
 */
export function formatApiErrorMessage(err: any, t: TranslationFunction): string {
  if (!err) return t("auth.authFailed", "Authentication failed");

  const bodyText = typeof err === "string" ? err : err.bodyText || err.message || "";
  const cfError = parseCloudflareError(bodyText);

  if (cfError) {
    const rayIdSuffix = cfError.rayId ? ` (Ray ID: ${cfError.rayId})` : "";
    if (cfError.errorCode && cfError.errorDesc) {
      return t("auth.cfErrorWithDetails", {
        defaultValue: `Cloudflare 边缘节点异常 (错误代码 ${cfError.errorCode}: ${cfError.errorDesc})。服务暂时不可用，请稍后重试。${rayIdSuffix}`,
        code: cfError.errorCode,
        desc: cfError.errorDesc,
        rayId: rayIdSuffix
      });
    }
    if (cfError.errorCode) {
      return t("auth.cfErrorCodeOnly", {
        defaultValue: `Cloudflare 边缘服务异常 (错误代码 ${cfError.errorCode})。服务暂时不可用，请稍后重试。${rayIdSuffix}`,
        code: cfError.errorCode,
        rayId: rayIdSuffix
      });
    }
    if (cfError.isCf) {
      return t("auth.cfErrorGeneric", {
        defaultValue: `Cloudflare 边缘服务异常，服务暂时不可用，请稍后重试。${rayIdSuffix}`,
        rayId: rayIdSuffix
      });
    }
    return t("auth.htmlErrorGeneric", {
      defaultValue: `服务器返回异常网页响应 (HTTP ${err.status || 500})，请稍后重试。`,
      status: err.status || 500
    });
  }

  // Handle specific backend error strings
  if (
    err?.status === 429 ||
    bodyText.toLowerCase().includes("too many") ||
    bodyText === "rate_limited"
  ) {
    return t("auth.tooManyAttempts", {
      defaultValue: "请求过于频繁或尝试次数过多，已被临时限制，请稍后再试。"
    });
  }

  if (bodyText.includes("row read limit") || bodyText.includes("exceeded D1") || bodyText === "database_unavailable") {
    return t("auth.dbQuotaExceeded", {
      defaultValue: "数据库每日免费读取配额已用尽，请等待次日自动重置或升级配额。"
    });
  }

  if (
    bodyText === "no_users_registered" ||
    bodyText.includes("no_users_registered")
  ) {
    return t("auth.noUsersRegistered", "系统尚无账号，请注册成为管理员。");
  }

  if (bodyText.includes("no such table") || bodyText.includes("SQLITE_ERROR")) {
    return t("auth.dbNotInitialized", {
      defaultValue: "数据库未初始化或缺少数据表，请在终端执行 'npm run db:migrate:prod' 应用数据库迁移。"
    });
  }

  if (bodyText === "invalid_credentials" || bodyText === "user_not_found") {
    return t("auth.authFailed", "Authentication failed, please check your username or password.");
  }
  if (bodyText === "invalid_totp" || bodyText === "Invalid TOTP code") {
    return t("auth.invalidTotp", "Invalid TOTP verification code.");
  }
  if (bodyText === "invalid_turnstile" || bodyText === "turnstile_failed") {
    return t("auth.turnstileRequired", "Please complete Turnstile verification.");
  }
  if (bodyText === "geolocation_missing") {
    return t("auth.geolocationRequired", "Geolocation retrieval failed, please re-enter.");
  }
  if (bodyText === "username_exists" || bodyText === "The username is already taken") {
    return t("auth.usernameExists", "Username already exists.");
  }
  if (bodyText === "Invalid login identifier") {
    return t("auth.formatTipLoginIdentifier", "Please enter a valid username or user ID.");
  }
  if (bodyText === "No account found for this Passkey") {
    return t("auth.findUsernameNotFound", "No account found for this Passkey.");
  }
  if (bodyText === "Challenge expired, please try again") {
    return t("auth.findUsernameChallengeExpired", "Verification challenge expired, please try again.");
  }
  if (bodyText === "Passkey verification failed") {
    return t("auth.passkeyAuthFailed", "Passkey verification failed or was cancelled");
  }
  if (bodyText === "max_users_reached") {
    return t("auth.maxUsersReached", "当前系统已达到账号数量上限，无法创建新账号。");
  }
  if (bodyText === "registration_disabled") {
    return t("auth.registrationDisabledDesc", "当前系统已暂停开放新账号注册，请联系系统管理员获取账号。");
  }
  if (bodyText === "invite_code_required") {
    return t("auth.inviteCodeRequired", "请输入 6 位邀请码。");
  }
  if (bodyText === "invite_code_invalid" || bodyText === "invalid_invite_code_format") {
    return t("auth.inviteCodeInvalid", "邀请码无效，请检查是否为正确的 6 位大写字母或数字。");
  }
  if (bodyText === "invite_code_expired") {
    return t("auth.inviteCodeExpired", "该邀请码已过期。");
  }
  if (bodyText === "invite_code_exhausted") {
    return t("auth.inviteCodeExhausted", "该邀请码可用次数已耗尽。");
  }
  if (bodyText === "invite_code_exists") {
    return t("account.inviteCodeExists", "该邀请码已存在，请更换其他邀请码。");
  }
  if (bodyText === "passwordless_cannot_disable") {
    return t("account.mfa.passwordlessLockedHint", "当前为无密码账号，不可停用无密码登录；如需停用请先增加密码。");
  }
  if (bodyText === "cannot_remove_last_mfa_without_password") {
    return t("account.mfa.cannotRemoveLastWithoutPassword", "无密码账号至少需要保留一种多因素认证方式（通行密钥或 TOTP），请先增加密码后再操作。");
  }
  if (bodyText === "password_leaked") {
    return t("auth.passwordLeaked", "Your password has been leaked.");
  }
  if (
    bodyText === "jwt_secret_preset" ||
    bodyText.includes("jwt_secret_preset") ||
    bodyText.includes("is a documentation placeholder")
  ) {
    return t("auth.jwtSecretPreset", "检测到正在使用预设的 JWT_SECRET，请在环境变量中修改并替换为自定义安全密钥后重新部署。");
  }
  if (bodyText.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(bodyText) as {
        error?: string;
        isDbMissing?: boolean;
        isJwtSecretMissing?: boolean;
        message?: string;
      };
      if (parsed.error === "configuration_error") {
        if (parsed.isJwtSecretMissing) {
          return t("auth.jwtSecretMissing", "缺少 JWT_SECRET，请在环境变量或 .dev.vars 中配置安全密钥。");
        }
        if (parsed.message) {
          return parsed.message;
        }
      }
      if (parsed.message && typeof parsed.message === "string") {
        if (parsed.message === "Invalid TOTP code") {
          return t("auth.invalidTotp", "Invalid TOTP verification code.");
        }
        return parsed.message;
      }
    } catch {
      // Fall through to plain-text error matching
    }
  }

  if (
    bodyText === "jwt_secret_missing" ||
    bodyText.includes("jwt_secret_missing") ||
    bodyText.includes('"isJwtSecretMissing":true') ||
    bodyText.includes('"isJwtSecretMissing": true') ||
    bodyText.includes("JWT_SECRET is missing") ||
    bodyText.includes("JWT_SECRET secret variable")
  ) {
    return t("auth.jwtSecretMissing", "缺少 JWT_SECRET，请在环境变量或 .dev.vars 中配置安全密钥。");
  }
  if (bodyText === "jwt_secret_invalid") {
    return t("auth.jwtSecretInvalid", "JWT_SECRET 密钥格式无效，请检查配置。");
  }

  // If bodyText is short and doesn't contain HTML markup, return it directly
  if (bodyText && bodyText.length < 200 && !bodyText.includes("<") && !bodyText.includes(">")) {
    return bodyText;
  }

  return t("auth.authFailed", "Authentication failed, please check your username or password.");
}
