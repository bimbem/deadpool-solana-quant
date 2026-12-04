/**
 * CoinGecko API TOS §6 restricts caching of returned market data to < 24 hours.
 */
export const MAX_CACHE_TTL_SECONDS = 86_399;

export function clampCacheTtlSeconds(requestedTtlSeconds: number): number {
  if (!Number.isFinite(requestedTtlSeconds) || requestedTtlSeconds <= 0) {
    return 300;
  }
  return Math.min(MAX_CACHE_TTL_SECONDS, Math.max(1, Math.floor(requestedTtlSeconds)));
}

interface CacheEntry<T> {
  value: T;
  expiresAtMs: number;
  ttlSeconds: number;
}

export class InMemoryTtlCache {
  private readonly maxEntries: number;
  private readonly entries: Map<string, CacheEntry<unknown>>;
  private readonly inFlight: Map<string, Promise<unknown>>;

  constructor(maxEntries = 256) {
    this.maxEntries = Math.max(1, maxEntries);
    this.entries = new Map();
    this.inFlight = new Map();
  }

  size(): number {
    return this.entries.size;
  }

  get<T>(key: string, nowMs = Date.now()): { hit: true; value: T; ttlSeconds: number } | { hit: false } {
    const entry = this.entries.get(key);
    if (!entry) {
      return { hit: false };
    }
    if (entry.expiresAtMs <= nowMs) {
      this.entries.delete(key);
      return { hit: false };
    }
    // Refresh insertion order for LRU eviction
    this.entries.delete(key);
    this.entries.set(key, entry);
    return {
      hit: true,
      value: entry.value as T,
      ttlSeconds: entry.ttlSeconds,
    };
  }

  set<T>(key: string, value: T, ttlSeconds: number, nowMs = Date.now()): number {
    const safeTtl = clampCacheTtlSeconds(ttlSeconds);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    this.entries.set(key, {
      value,
      expiresAtMs: nowMs + safeTtl * 1000,
      ttlSeconds: safeTtl,
    });
    return safeTtl;
  }

  async getOrCoalesce<T>(
    key: string,
    ttlSeconds: number,
    fetcher: () => Promise<T>,
    nowMs = Date.now(),
  ): Promise<{ value: T; cacheHit: boolean; ttlSeconds: number }> {
    const cached = this.get<T>(key, nowMs);
    if (cached.hit) {
      return { value: cached.value, cacheHit: true, ttlSeconds: cached.ttlSeconds };
    }

    const pending = this.inFlight.get(key) as Promise<T> | undefined;
    if (pending) {
      const value = await pending;
      return { value, cacheHit: true, ttlSeconds: clampCacheTtlSeconds(ttlSeconds) };
    }

    const safeTtl = clampCacheTtlSeconds(ttlSeconds);
    const promise = fetcher()
      .then((value) => {
        this.set(key, value, safeTtl, Date.now());
        return value;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    const value = await promise;
    return { value, cacheHit: false, ttlSeconds: safeTtl };
  }
}
