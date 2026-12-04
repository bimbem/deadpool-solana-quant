export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtEpochSec: number;
  retryAfterSec: number;
}

interface BucketState {
  count: number;
  windowStartMs: number;
}

export class FixedWindowRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxTrackedKeys: number;
  private readonly buckets: Map<string, BucketState>;

  constructor(maxRequests = 60, windowMs = 60_000, maxTrackedKeys = 4096) {
    this.maxRequests = Math.max(1, maxRequests);
    this.windowMs = Math.max(1000, windowMs);
    this.maxTrackedKeys = Math.max(32, maxTrackedKeys);
    this.buckets = new Map();
  }

  check(clientKey: string, nowMs = Date.now(), limitOverride?: number): RateLimitResult {
    const effectiveLimit =
      limitOverride !== undefined && Number.isFinite(limitOverride) && limitOverride >= 1
        ? Math.floor(limitOverride)
        : this.maxRequests;
    const normalizedKey = clientKey.trim() || 'anonymous';
    const existing = this.buckets.get(normalizedKey);

    if (!existing || nowMs - existing.windowStartMs >= this.windowMs) {
      if (existing) {
        this.buckets.delete(normalizedKey);
      } else if (this.buckets.size >= this.maxTrackedKeys) {
        this.evictStaleOrOldest(nowMs);
      }
      this.buckets.set(normalizedKey, { count: 1, windowStartMs: nowMs });
      return {
        allowed: true,
        limit: effectiveLimit,
        remaining: Math.max(0, effectiveLimit - 1),
        resetAtEpochSec: Math.ceil((nowMs + this.windowMs) / 1000),
        retryAfterSec: 0,
      };
    }

    const resetAtMs = existing.windowStartMs + this.windowMs;
    const resetAtEpochSec = Math.ceil(resetAtMs / 1000);

    if (existing.count >= effectiveLimit) {
      return {
        allowed: false,
        limit: effectiveLimit,
        remaining: 0,
        resetAtEpochSec,
        retryAfterSec: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
      };
    }

    existing.count += 1;
    // Refresh insertion order
    this.buckets.delete(normalizedKey);
    this.buckets.set(normalizedKey, existing);

    return {
      allowed: true,
      limit: effectiveLimit,
      remaining: Math.max(0, effectiveLimit - existing.count),
      resetAtEpochSec,
      retryAfterSec: 0,
    };
  }

  private evictStaleOrOldest(nowMs: number): void {
    for (const [key, state] of this.buckets.entries()) {
      if (nowMs - state.windowStartMs >= this.windowMs) {
        this.buckets.delete(key);
      }
      if (this.buckets.size < this.maxTrackedKeys) {
        return;
      }
    }
    const oldest = this.buckets.keys().next().value;
    if (oldest !== undefined) {
      this.buckets.delete(oldest);
    }
  }
}

export function extractClientIp(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip');
  if (cfIp) return cfIp.trim();
  const fwd = request.headers.get('x-forwarded-for');
  if (fwd) return fwd.split(',')[0].trim();
  const realIp = request.headers.get('x-real-ip');
  if (realIp) return realIp.trim();
  return '127.0.0.1';
}
