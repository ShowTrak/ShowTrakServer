// Per-IP throttling of failed authentication attempts: failures are counted over
// a rolling window, and tripping the threshold arms a lockout. The Web UI login
// (./webui-namespace-session) and the SDK handshake (./sdk-namespace-handshake)
// each keep their own throttles and thresholds; only the mechanism is shared.

interface AuthAttemptRecord {
  failures: number;
  windowStart: number;
  lockedUntil: number;
}

interface AuthThrottleLimits {
  /** Failures allowed within the window before lockout. */
  MaxFailures: number;
  /** Rolling window over which failures are counted. */
  WindowMs: number;
  /** Lockout duration once the threshold trips. */
  LockoutMs: number;
}

/**
 * A per-IP failure counter with its own threshold. Each returned throttle owns a
 * private Map, so a device fumbling its PIN can never contribute to locking out
 * an integration presenting an API key, or vice versa.
 */
function CreateAuthThrottle({ MaxFailures, WindowMs, LockoutMs }: AuthThrottleLimits) {
  const Attempts = new Map<string, AuthAttemptRecord>();
  return {
    // How long this IP must wait before another attempt (0 = not limited).
    RetryAfterMs(ip: string, now: number): number {
      const Rec = Attempts.get(ip);
      if (Rec && Rec.lockedUntil > now) return Rec.lockedUntil - now;
      return 0;
    },
    // Record a failure, arming a lockout once too many land inside the window.
    RecordFailure(ip: string, now: number): void {
      let Rec = Attempts.get(ip);
      if (!Rec || now - Rec.windowStart > WindowMs) {
        Rec = { failures: 0, windowStart: now, lockedUntil: 0 };
      }
      Rec.failures += 1;
      if (Rec.failures >= MaxFailures) {
        Rec.lockedUntil = now + LockoutMs;
        Rec.failures = 0;
        Rec.windowStart = now;
      }
      Attempts.set(ip, Rec);
    },
    // Clear an IP's failure record after a success.
    Clear(ip: string): void {
      Attempts.delete(ip);
    },
    // Evict records that are neither locked nor inside their counting window.
    Sweep(now: number): void {
      for (const [Ip, Rec] of Attempts) {
        if (Rec.lockedUntil <= now && now - Rec.windowStart > WindowMs) {
          Attempts.delete(Ip);
        }
      }
    },
  };
}

type AuthThrottle = ReturnType<typeof CreateAuthThrottle>;

export { CreateAuthThrottle };
export type { AuthThrottle };
