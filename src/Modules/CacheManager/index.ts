// Generic in-memory cache with TTL + in-flight request deduplication.
//
// Designed for shared use by multiple modules that need to collapse repeated
// work in short windows (for example, concurrent network checks against the
// same host/settings).
import { CreateLogger } from '../Logger';

const Logger = CreateLogger('CacheManager');

// How often a bucket drops its expired entries, at most (see _enforceSize).
const EXPIRED_SWEEP_INTERVAL_MS = 30_000;

interface CacheEntry {
  Value: unknown;
  ExpiresAt: number;
  InFlight: Promise<unknown> | null;
  // When Value was stored (when the work began, until then).
  CreatedAt: number;
  LastTouchedAt: number;
}

interface CacheBucketOptions {
  defaultTtlMs?: number;
  maxEntries?: number;
}

interface GetOrCreateOptions {
  ttlMs?: number;
  cacheErrors?: boolean;
}

class CacheBucket {
  Name: string;
  DefaultTtlMs: number;
  MaxEntries: number;
  Map: Map<string, CacheEntry>;
  LastSweepAt: number;

  constructor(Name: string, Options: CacheBucketOptions = {}) {
    this.Name = String(Name || 'default');
    this.DefaultTtlMs = clampTtl(Options.defaultTtlMs, 1000);
    this.MaxEntries = clampCount(Options.maxEntries, 1000);
    this.Map = new Map();
    this.LastSweepAt = Date.now();
  }

  Get(Key: string): unknown {
    const Entry = this.Map.get(Key);
    if (!Entry) return null;
    if (isExpired(Entry)) {
      this.Map.delete(Key);
      return null;
    }
    Entry.LastTouchedAt = Date.now();
    return Entry.Value;
  }

  Set(Key: string, Value: unknown, TtlMs?: number): unknown {
    const Now = Date.now();
    const ttl = clampTtl(TtlMs, this.DefaultTtlMs);
    this.Map.set(Key, {
      Value,
      ExpiresAt: ttl > 0 ? Now + ttl : 0,
      InFlight: null,
      CreatedAt: Now,
      LastTouchedAt: Now,
    });
    this._enforceSize();
    return Value;
  }

  Delete(Key: string): void {
    this.Map.delete(Key);
  }

  Clear(): void {
    this.Map.clear();
  }

  async GetOrCreate(
    Key: string,
    Factory: () => unknown | Promise<unknown>,
    Options: GetOrCreateOptions = {}
  ): Promise<unknown> {
    const Now = Date.now();
    const Existing = this.Map.get(Key);
    if (Existing) {
      if (!isExpired(Existing) && Existing.Value !== undefined) {
        Existing.LastTouchedAt = Now;
        return Existing.Value;
      }
      if (Existing.InFlight) return Existing.InFlight;
      if (isExpired(Existing)) this.Map.delete(Key);
    }

    const ttl = clampTtl(Options.ttlMs, this.DefaultTtlMs);
    const keepErrors = !!Options.cacheErrors;

    const Entry: CacheEntry = {
      Value: undefined,
      ExpiresAt: 0,
      InFlight: null,
      CreatedAt: Now,
      LastTouchedAt: Now,
    };

    const PromiseInFlight = Promise.resolve()
      .then(Factory)
      .then((Value) => {
        Entry.Value = Value;
        Entry.CreatedAt = Date.now();
        Entry.ExpiresAt = ttl > 0 ? Entry.CreatedAt + ttl : 0;
        Entry.InFlight = null;
        Entry.LastTouchedAt = Date.now();
        if (ttl <= 0) {
          this.Map.delete(Key);
        } else {
          this.Map.set(Key, Entry);
          this._enforceSize();
        }
        return Value;
      })
      .catch((Err) => {
        Entry.InFlight = null;
        if (keepErrors && ttl > 0) {
          Entry.Value = Err;
          Entry.CreatedAt = Date.now();
          Entry.ExpiresAt = Entry.CreatedAt + ttl;
          this.Map.set(Key, Entry);
          this._enforceSize();
        } else {
          this.Map.delete(Key);
        }
        throw Err;
      });

    Entry.InFlight = PromiseInFlight;
    this.Map.set(Key, Entry);
    this._enforceSize();
    return PromiseInFlight;
  }

  _enforceSize(): void {
    // Expired entries used to go only once the bucket passed MaxEntries, so a
    // bucket below it kept every stale value (the run cache: one full probe
    // result, bodies included, per check ever probed, edited checks' old keys
    // too) for the life of the process. Sweep them now and then instead.
    const Now = Date.now();
    if (Now - this.LastSweepAt >= EXPIRED_SWEEP_INTERVAL_MS || Now < this.LastSweepAt) {
      this.LastSweepAt = Now;
      for (const [Key, Entry] of this.Map) {
        if (!Entry.InFlight && isExpired(Entry)) this.Map.delete(Key);
      }
    }
    if (this.Map.size <= this.MaxEntries) return;

    // First pass: evict expired entries.
    for (const [Key, Entry] of this.Map) {
      if (isExpired(Entry)) this.Map.delete(Key);
      if (this.Map.size <= this.MaxEntries) return;
    }

    // Second pass: evict least-recently-touched entries.
    const Entries = Array.from(this.Map.entries()).sort(
      (a, b) => Number(a[1].LastTouchedAt || 0) - Number(b[1].LastTouchedAt || 0)
    );
    const ToRemove = Math.max(0, this.Map.size - this.MaxEntries);
    for (let i = 0; i < ToRemove; i++) {
      this.Map.delete(Entries[i]![0]); // i < ToRemove <= Entries.length
    }
  }
}

function clampTtl(Value: number | undefined, Fallback: number): number {
  if (!Number.isFinite(Value)) return Math.max(0, Fallback | 0);
  return Math.max(0, Number(Value) | 0);
}

function clampCount(Value: number | undefined, Fallback: number): number {
  if (!Number.isFinite(Value)) return Math.max(1, Fallback | 0);
  return Math.max(1, Number(Value) | 0);
}

function isExpired(Entry: CacheEntry | undefined): boolean {
  if (!Entry || Entry.ExpiresAt <= 0) return false;
  const Now = Date.now();
  // Stored in the future: the computer's clock was set back since. Without this
  // the value would stay fresh for as long as the clock was set back.
  return Now > Entry.ExpiresAt || Now < Entry.CreatedAt;
}

const Buckets = new Map<string, CacheBucket>();

export const Manager = {
  GetBucket(Name: string, Options: CacheBucketOptions = {}): CacheBucket {
    const BucketName = String(Name || 'default');
    const Existing = Buckets.get(BucketName);
    if (Existing) return Existing;
    const Bucket = new CacheBucket(BucketName, Options);
    Buckets.set(BucketName, Bucket);
    return Bucket;
  },

  ClearBucket(Name: string): void {
    const BucketName = String(Name || 'default');
    const Bucket = Buckets.get(BucketName);
    if (!Bucket) return;
    Bucket.Clear();
  },

  ClearAll(): void {
    for (const Bucket of Buckets.values()) {
      try {
        Bucket.Clear();
      } catch (Err) {
        Logger.warn('Failed clearing cache bucket', Err);
      }
    }
  },
};
