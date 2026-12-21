export interface RateLimitDecision {
    allowed: boolean;
    remaining: number;
    retryAfterMs: number;
}

/** Sliding 60-second window rate limiter for per-app capability grants and notifications. */
export class SlidingWindowRateLimiter {
    private readonly buckets = new Map<string, number[]>();
    private readonly windowMs: number;

    constructor(windowMs = 60_000) {
        this.windowMs = windowMs;
    }

    checkAndConsume(
        key: string,
        maxPerWindow: number,
        nowMs = Date.now(),
    ): RateLimitDecision {
        const cutoff = nowMs - this.windowMs;
        const timestamps = (this.buckets.get(key) ?? []).filter((t) => t > cutoff);

        if (timestamps.length >= maxPerWindow) {
            const oldest = timestamps[0];
            this.buckets.set(key, timestamps);
            return {
                allowed: false,
                remaining: 0,
                retryAfterMs: Math.max(0, oldest + this.windowMs - nowMs),
            };
        }

        timestamps.push(nowMs);
        this.buckets.set(key, timestamps);
        return {
            allowed: true,
            remaining: maxPerWindow - timestamps.length,
            retryAfterMs: 0,
        };
    }

    reset(key?: string): void {
        if (key === undefined) {
            this.buckets.clear();
        } else {
            this.buckets.delete(key);
        }
    }
}
