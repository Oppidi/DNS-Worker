import type { AccessPoint, Profile } from "../types";

export interface ProfileFetchOptions {
  signal?: AbortSignal;
  /** Redirects to `/404` on HTTP 404 when true (default for UI views); set false for headless/WebMCP callers. */
  redirectOn404?: boolean;
}

/**
 * 包装 fetch 方法，当请求 Profile 相关接口遇到 404 (不存在或无权限) 时，直接引导前端至 404 界面
 */
export async function profileFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  redirectOn404: boolean = true
): Promise<Response> {
  const res = await fetch(input, init);
  if (res.status === 404 && redirectOn404) {
    window.location.href = "/404";
  }
  return res;
}

const PROFILE_METADATA_TTL_MS = 30_000;

interface CachedResourceEntry<T> {
  data: T;
  expiresAt: number;
}

class TtlResourceCache<T> {
  private readonly cache = new Map<string, CachedResourceEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();

  async getOrFetch(key: string, fetcher: () => Promise<T>): Promise<T> {
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }
    const promise = fetcher()
      .then((data) => {
        this.cache.set(key, { data, expiresAt: Date.now() + PROFILE_METADATA_TTL_MS });
        return data;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, promise);
    return promise;
  }

  invalidate(key?: string): void {
    if (key === undefined) {
      this.cache.clear();
      this.inFlight.clear();
    } else {
      this.cache.delete(key);
      this.inFlight.delete(key);
    }
  }
}

export const profileDetailsCache = new TtlResourceCache<Profile>();
export const profileAccessPointsCache = new TtlResourceCache<AccessPoint[]>();
