import { zeroizeBuffers } from "../memory";

/**
 * Checks a plaintext password against context-specific/repetitive patterns and
 * the Have I Been Pwned k-Anonymity range API (NIST SP 800-63B-4 § 3.1.1.2).
 * Fails open if the HIBP API is unreachable so air-gapped or offline environments are not blocked.
 *
 * @param password - Raw plaintext password before client-side PBKDF2 hashing.
 * @param username - Optional username to detect context-specific reuse.
 * @returns Check result indicating whether the password was flagged and why.
 */
export async function checkPasswordBreached(
  password: string,
  username?: string
): Promise<{ breached: boolean; reason?: "breached" | "context_specific" | "repetitive" }> {
  const normalized = password.normalize("NFC");

  // Reject single-character repetition (e.g. "aaaaaaaaaaaa")
  if (/^(.)\1+$/u.test(normalized)) {
    return { breached: true, reason: "repetitive" };
  }

  // Reject passwords containing the username (>= 4 chars)
  if (username && username.trim().length >= 4) {
    if (normalized.toLowerCase().includes(username.trim().toLowerCase())) {
      return { breached: true, reason: "context_specific" };
    }
  }

  try {
    const encodedPassword = new TextEncoder().encode(normalized);
    let hashBuffer: ArrayBuffer | null = null;
    let prefix = "";
    let suffix = "";
    try {
      hashBuffer = await crypto.subtle.digest("SHA-1", encodedPassword);
      const sha1Hex = Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase();

      prefix = sha1Hex.slice(0, 5);
      suffix = sha1Hex.slice(5);
    } finally {
      zeroizeBuffers(encodedPassword, hashBuffer);
    }

    const res = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { "Add-Padding": "true" },
      signal: AbortSignal.timeout(3000)
    });

    if (!res.ok) {
      return { breached: false };
    }

    const body = await res.text();
    const lines = body.split(/\r?\n/);
    for (const line of lines) {
      const [lineSuffix, countStr] = line.split(":");
      if (lineSuffix === suffix && Number(countStr) > 0) {
        return { breached: true, reason: "breached" };
      }
    }
  } catch {
    // Fail-open on network/timeout errors to preserve availability
  }

  return { breached: false };
}

/**
 * Checks if a response or its text content indicates a password breach/leak
 * (either returned explicitly from backend API or caught/blocked by custom WAF rules).
 *
 * @param res - The fetch Response object.
 * @param bodyText - The raw response body text.
 * @returns True if a password leak warning is detected.
 */
export function isPasswordLeaked(res: Response, bodyText: string): boolean {
  if (bodyText === "password_leaked") return true;
  if (res.status === 403 && (bodyText.includes("password_leaked") || bodyText.includes("password breached"))) {
    return true;
  }
  return false;
}
