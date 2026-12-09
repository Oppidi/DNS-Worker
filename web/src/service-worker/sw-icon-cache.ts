/**
 * sw-icon-cache.ts - Icon Caching Business Logic (TypeScript)
 *
 * This file contains the single responsibility of managing the cache,
 * fetch logic, and prefetching for DuckDuckGo favicon icons, including
 * fallback to an SVG placeholder on 404 errors or network failures.
 */

import {
  DUCKDUCKGO_ICON_PREFIX,
  getDomainIconUrl,
} from "../utils/domainIcon";

export { DUCKDUCKGO_ICON_PREFIX };
export const CACHE_NAME = "dns-worker-icons-v2";

/**
 * Number of days after which a cached icon entry is considered expired and
 * will be purged by cleanExpiredCache(). Entries older than this are deleted;
 * entries between half this value and this value are served stale while a
 * background revalidation is queued (stale-while-revalidate).
 *
 * Reducing this value directly reduces the maximum Cache Storage footprint.
 */
export const ICON_ENTRIES_CACHE_DAYS = 30;

export const ONE_DAY = 24 * 60 * 60 * 1000;
/** Fresh threshold: icons younger than this are served directly without revalidation. */
export const ICON_FRESH_THRESHOLD = Math.floor(ICON_ENTRIES_CACHE_DAYS / 2) * ONE_DAY;
/** Expiry threshold: icons older than this are removed by the cleanup sweep. */
export const ICON_EXPIRY_THRESHOLD = ICON_ENTRIES_CACHE_DAYS * ONE_DAY;

// An elegant, lightweight SVG placeholder showing a generic globe icon
export const PLACEHOLDER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#9ca3af" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>`;

/**
 * Returns a new Response object containing the SVG placeholder.
 */
export function getPlaceholderResponse(): Response {
  return new Response(PLACEHOLDER_SVG, {
    headers: {
      "Content-Type": "image/svg+xml",
      "Cache-Control": "public, max-age=86400"
    }
  });
}

/**
 * Fetches the direct DuckDuckGo icon URL without cookies, Referer, or CORS preflight.
 * DuckDuckGo's icon endpoint does not return `Access-Control-Allow-Origin` headers, so
 * using `no-cors` matches `<img referrerPolicy="no-referrer">` under COEP `credentialless`
 * and prevents browser console CORS errors.
 */
export async function fetchIcon(url: string): Promise<Response> {
  return fetch(url, {
    mode: "no-cors",
    credentials: "omit",
    referrerPolicy: "no-referrer",
  });
}

/**
 * Checks if a given request URL strictly targets the DuckDuckGo `/ip3/` icon origin and path.
 */
export function isIconRequest(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "icons.duckduckgo.com" &&
      parsed.port === "" &&
      !parsed.username &&
      !parsed.password &&
      parsed.pathname.startsWith("/ip3/")
    );
  } catch {
    return false;
  }
}

/**
 * Helper to write a request-response pair along with a timestamp to the cache.
 */
export async function putInCache(cache: Cache, request: Request | string, response: Response): Promise<void> {
  const url = typeof request === "string" ? request : request.url;
  const timestampRequest = new Request(url + "?sw-cached-at");
  const timestampResponse = new Response(Date.now().toString());

  await cache.put(request, response);
  await cache.put(timestampRequest, timestampResponse);
}

/**
 * Helper to get the age of a cached request in milliseconds.
 */
export async function getCacheAge(cache: Cache, request: Request): Promise<number> {
  try {
    const timestampRequest = new Request(request.url + "?sw-cached-at");
    const timestampResponse = await cache.match(timestampRequest);
    if (!timestampResponse) return Infinity;

    const cachedTimeText = await timestampResponse.text();
    const cachedTime = parseInt(cachedTimeText, 10);
    if (isNaN(cachedTime)) return Infinity;

    return Date.now() - cachedTime;
  } catch (err) {
    return Infinity;
  }
}

/**
 * Handles fetching of icon requests with Timed Stale-While-Revalidate policy.
 */
export async function handleIconFetch(event: FetchEvent): Promise<Response> {
  const iconUrl = event.request.url;
  const cache = await caches.open(CACHE_NAME);
  const cachedResponse = await cache.match(iconUrl);

  if (cachedResponse) {
    const age = await getCacheAge(cache, event.request);

    // Fresh cache: return immediately, no network request.
    if (age < ICON_FRESH_THRESHOLD) {
      return cachedResponse;
    }

    // Stale cache (between fresh threshold and expiry): serve immediately,
    // trigger a background revalidation — do NOT cache network failures.
    if (age < ICON_EXPIRY_THRESHOLD) {
      fetchIcon(iconUrl)
        .then((networkResponse) => {
          if (networkResponse && (networkResponse.ok || networkResponse.status === 0)) {
            putInCache(cache, iconUrl, networkResponse);
          }
        })
        .catch(() => {
          /* Ignore background update errors */
        });
      return cachedResponse;
    }
  }

  // Expired or not cached: fetch from network.
  try {
    const networkResponse = await fetchIcon(iconUrl);
    if (networkResponse && (networkResponse.ok || networkResponse.status === 0)) {
      await putInCache(cache, iconUrl, networkResponse.clone());
      return networkResponse;
    }
    return cachedResponse ?? getPlaceholderResponse();
  } catch {
    return cachedResponse ?? getPlaceholderResponse();
  }
}

/**
 * Prefetches and caches a list of domains.
 */
export function handleIconPrefetch(domains: string[] = []): void {
  caches.open(CACHE_NAME).then((cache) => {
    domains.forEach((domain) => {
      const url = getDomainIconUrl(domain);
      if (!url) return;

      cache.match(url).then((res) => {
        if (!res) {
          fetchIcon(url)
            .then((networkResponse) => {
              // Only cache successfully retrieved icons (2xx or opaque no-cors response).
              if (networkResponse && (networkResponse.ok || networkResponse.status === 0)) {
                putInCache(cache, url, networkResponse);
              }
            })
            .catch(() => {
              /* Prefetch failures are silently ignored */
            });
        }
      });
    });
  });
}

/**
 * Iterates through all cached items in CACHE_NAME and deletes any items
 * that have been cached for more than 30 days.
 */
export async function cleanExpiredCache(): Promise<void> {
  try {
    const cache = await caches.open(CACHE_NAME);
    const keys = await cache.keys();
    const now = Date.now();

    const timestampKeys = keys.filter((req) => req.url.includes("?sw-cached-at"));

    for (const tsReq of timestampKeys) {
      const tsRes = await cache.match(tsReq);
      if (tsRes) {
        const cachedTimeText = await tsRes.text();
        const cachedTime = parseInt(cachedTimeText, 10);
        // Delete entries that have exceeded the configured expiry threshold.
        if (!isNaN(cachedTime) && now - cachedTime > ICON_EXPIRY_THRESHOLD) {
          const resourceUrl = tsReq.url.split("?")[0];
          await cache.delete(resourceUrl);
          await cache.delete(tsReq);
        }
      }
    }
  } catch (err) {
    console.error("Failed to execute service worker cache cleanup:", err);
  }
}

/**
 * Cleans up old cache versions that no longer match the current CACHE_NAME.
 */
export async function cleanOldCaches(): Promise<void> {
  try {
    const keys = await caches.keys();
    for (const key of keys) {
      if (key.startsWith("dns-worker-icons-") && key !== CACHE_NAME) {
        await caches.delete(key);
      }
    }
  } catch (err) {
    console.error("Failed to clean up old caches:", err);
  }
}

/**
 * Purges the Service Worker icon cache containing queried DNS domains.
 */
export async function purgeIconsCache(): Promise<void> {
  try {
    await caches.delete(CACHE_NAME);
  } catch (err) {
    console.error("Failed to purge icon cache:", err);
  }
}
