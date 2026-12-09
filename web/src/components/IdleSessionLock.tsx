import React, { useState, useEffect, useRef } from "react";
import { lockSession, e2ee, localDb } from "../services";
import type { UserInfo } from "../services";
import { AuthView } from "./AuthView";
import type { ThemeMode } from "../hooks/useTheme";

/**
 * Properties for the IdleSessionLock component.
 */
interface IdleSessionLockProps {
  /** Current logged in user info. */
  currentUser: UserInfo | null;
  /** Function invoked to log out and terminate current session. */
  handleLogout: () => Promise<void>;
  /** Callback triggered when user successfully enters PIN and unlocks session. */
  onUnlock?: () => void;
  /** Active UI theme mode. */
  theme?: ThemeMode;
  /** Callback to update the active UI theme mode. */
  setTheme?: (theme: ThemeMode) => void;
  /** Child application components to render when session is unlocked. */
  children: React.ReactNode;
}

/**
 * IdleSessionLock manages inactivity tracking and pauses the session when idle.
 * When locked, it renders the unified AuthView in lock screen mode with ScrollingIntro.
 *
 * @param props - Component props containing user details and child nodes.
 * @returns React elements representing the locked AuthView or children.
 */
export const IdleSessionLock: React.FC<IdleSessionLockProps> = ({
  currentUser,
  handleLogout,
  onUnlock,
  theme,
  setTheme,
  children,
}): React.ReactElement => {
  const [isLocked, setIsLocked] = useState<boolean>(() => {
    return sessionStorage.getItem("dns_worker_session_locked") === "true";
  });

  const lastActivityRef = useRef<number>(0);

  // Read configurations from currentUser (backend single source of truth)
  const timeoutMinutes = currentUser?.session_lock_timeout ?? 15;
  const isPinSet = !!currentUser?.pin_enabled;
  const isLockEnabled = isPinSet;

  // Synchronize E2EE idle residency TTL with session lock policy (or session lifetime when PIN lock is disabled)
  useEffect(() => {
    if (!currentUser) return;
    const e2eeIdleMs = isPinSet
      ? (timeoutMinutes * 60 + 30) * 1000
      : 24 * 60 * 60 * 1000;
    e2ee.setIdleTtlMs(e2eeIdleMs);
  }, [currentUser, isPinSet, timeoutMinutes]);

  // Listen to user activity to reset inactivity timer & keep Web Worker E2EE key alive while active
  useEffect(() => {
    if (isLocked || !currentUser) return;

    lastActivityRef.current = Date.now();
    const resetTimer = (): void => {
      lastActivityRef.current = Date.now();
      e2ee.touchActivity(false);
    };
    const handleVisibility = (): void => {
      if (document.visibilityState === "visible") {
        lastActivityRef.current = Date.now();
        e2ee.touchActivity(true);
      }
    };

    const events = ["mousemove", "mousedown", "keypress", "scroll", "touchstart", "click", "focus"];
    events.forEach((event) => {
      window.addEventListener(event, resetTimer);
    });
    document.addEventListener("visibilitychange", handleVisibility);

    // Inactivity check loop (only locks screen when PIN lock is configured)
    const interval = isLockEnabled && isPinSet
      ? setInterval(async () => {
          const inactiveMs = Date.now() - lastActivityRef.current;
          const timeoutMs = timeoutMinutes * 60 * 1000;
          if (inactiveMs >= timeoutMs) {
            e2ee.clearStorage();
            void localDb.clearEphemeralPlaintext();
            setIsLocked(true);
            sessionStorage.setItem("dns_worker_session_locked", "true");
            window.dispatchEvent(new CustomEvent("dns_worker_lock_changed", { detail: { locked: true } }));
            try {
              await lockSession();
            } catch (e) {
              console.warn("Failed to lock session on backend", e);
            }
          }
        }, 10000)
      : null;

    return () => {
      events.forEach((event) => {
        window.removeEventListener(event, resetTimer);
      });
      document.removeEventListener("visibilitychange", handleVisibility);
      if (interval !== null) {
        clearInterval(interval);
      }
    };
  }, [isLockEnabled, isPinSet, isLocked, timeoutMinutes, currentUser]);

  // Listen to the session_paused custom event from interceptor
  useEffect(() => {
    const handlePaused = (): void => {
      e2ee.clearStorage();
      void localDb.clearEphemeralPlaintext();
      setIsLocked(true);
      sessionStorage.setItem("dns_worker_session_locked", "true");
      window.dispatchEvent(new CustomEvent("dns_worker_lock_changed", { detail: { locked: true } }));
    };

    window.addEventListener("session_paused", handlePaused);
    return () => {
      window.removeEventListener("session_paused", handlePaused);
    };
  }, []);

  const handleUnlockSuccess = (): void => {
    setIsLocked(false);
    sessionStorage.removeItem("dns_worker_session_locked");
    window.dispatchEvent(new CustomEvent("dns_worker_lock_changed", { detail: { locked: false } }));
    lastActivityRef.current = Date.now();
    if (onUnlock) {
      onUnlock();
    }
  };

  if (isLocked) {
    return (
      <div className="fixed inset-0 z-1500 bg-white dark:bg-gray-950">
        <AuthView
          isLocked={true}
          currentUser={currentUser}
          onUnlock={handleUnlockSuccess}
          handleLogout={handleLogout}
          theme={theme}
          setTheme={setTheme}
        />
      </div>
    );
  }

  return <>{children}</>;
};
