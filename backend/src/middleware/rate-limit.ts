import rateLimit from "express-rate-limit";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";

/**
 * Issue #1462: per-route rate limit policies.
 *
 * Every route group is mapped to a named, declarative policy instead of a
 * loose set of module constants. This keeps the limits:
 *
 *   - discoverable: `listRateLimitPolicies()` is the single source of truth
 *     used by docs and tests,
 *   - configurable: each policy reads its window/limit from the environment
 *     so production limits can be tightened without a code deploy,
 *   - auditable: auth, read, write, admin and operational traffic have
 *     deliberately distinct budgets (see docs/rate-limiting-guidance.md).
 *
 * Layering (outermost first), preserved from the original implementation:
 *   1. `global`  — volumetric safety net applied to every request
 *   2. `auth`    — credential-stuffing / replay bursts
 *   3. `admin`   — payments-admin surface
 *   4. `read`    — general reads
 *   5. `write`   — mutations
 *   6. `sse`     — event-stream connection rate
 *
 * Issue #1742: production deployments run multiple backend replicas. The
 * default process-local store would multiply every limit by replica count, so
 * a shared store is used when configured. In-memory remains for tests/single
 * process. Sensitive routes fail closed when the shared store is unavailable.
 */

export type RateLimitPolicyName =
  | "global"
  | "read"
  | "write"
  | "admin"
  | "auth"
  | "analytics"
  | "sse";

export type RateLimitStoreKind = "memory" | "database";

export interface RateLimitPolicy {
  name: RateLimitPolicyName;
  /** Human-readable summary surfaced by docs and the policy-listing helper. */
  description: string;
  /** Length of the rate-limit window, in milliseconds. */
  windowMs: number;
  /** Maximum requests permitted per window, per client identity. */
  limit: number;
  /** Environment variables that override `windowMs` / `limit`. */
  env: {
    windowMs: string;
    limit: string;
  };
  /**
   * When true, a shared-store outage rejects the request instead of falling
   * back to the process-local counter (fail closed).
   */
  failClosed: boolean;
}

/**
 * Reads a strictly-positive integer from the environment. Unset, empty,
 * non-numeric, zero and negative values all fall back to `fallback` so a bad
 * override can never *disable* rate limiting (a zero/negative limit would).
 */
function readPositiveInt(envVar: string, fallback: number): number {
  const raw = process.env[envVar];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_AUTH_WINDOW_MS = 5 * 60 * 1000;

/**
 * Shared-store key namespace. Kept in one place so operators can monitor and
 * flush rate-limit keys without hunting through route code.
 */
export const RATE_LIMIT_KEY_NAMESPACE =
  process.env.RATE_LIMIT_KEY_NAMESPACE ?? "ratelimit";

export const RATE_LIMIT_STORE_KIND: RateLimitStoreKind =
  process.env.RATE_LIMIT_STORE === "database" ? "database" : "memory";

/**
 * Resolved policy table. Values reflect the environment at import time;
 * callers that need to reflect over the effective configuration should use
 * `listRateLimitPolicies()` rather than re-reading `process.env`.
 */
export const RATE_LIMIT_POLICIES: Record<RateLimitPolicyName, RateLimitPolicy> = {
  global: {
    name: "global",
    description: "Volumetric safety net applied to every request.",
    windowMs: readPositiveInt("RATE_LIMIT_WINDOW_MS", DEFAULT_WINDOW_MS),
    limit: readPositiveInt("RATE_LIMIT_GLOBAL_MAX", 500),
    env: { windowMs: "RATE_LIMIT_WINDOW_MS", limit: "RATE_LIMIT_GLOBAL_MAX" },
    failClosed: false,
  },
  read: {
    name: "read",
    description: "General read endpoints (GET on resource collections).",
    windowMs: readPositiveInt("RATE_LIMIT_WINDOW_MS", DEFAULT_WINDOW_MS),
    limit: readPositiveInt("RATE_LIMIT_MAX", 100),
    env: { windowMs: "RATE_LIMIT_WINDOW_MS", limit: "RATE_LIMIT_MAX" },
    failClosed: false,
  },
  write: {
    name: "write",
    description: "Mutation endpoints (create/update/delete).",
    windowMs: readPositiveInt("RATE_LIMIT_WINDOW_MS", DEFAULT_WINDOW_MS),
    limit: readPositiveInt("RATE_LIMIT_WRITE_MAX", 30),
    env: { windowMs: "RATE_LIMIT_WINDOW_MS", limit: "RATE_LIMIT_WRITE_MAX" },
    failClosed: true,
  },
  admin: {
    name: "admin",
    description: "Payments-admin endpoints under /splits/admin.",
    windowMs: readPositiveInt("RATE_LIMIT_WINDOW_MS", DEFAULT_WINDOW_MS),
    limit: readPositiveInt("RATE_LIMIT_ADMIN_MAX", 20),
    env: { windowMs: "RATE_LIMIT_WINDOW_MS", limit: "RATE_LIMIT_ADMIN_MAX" },
    failClosed: true,
  },
  auth: {
    name: "auth",
    description: "Auth / wallet endpoints (credential-stuffing protection).",
    windowMs: readPositiveInt("RATE_LIMIT_AUTH_WINDOW_MS", DEFAULT_AUTH_WINDOW_MS),
    limit: readPositiveInt("RATE_LIMIT_AUTH_MAX", 10),
    env: { windowMs: "RATE_LIMIT_AUTH_WINDOW_MS", limit: "RATE_LIMIT_AUTH_MAX" },
    failClosed: true,
  },
  analytics: {
    name: "analytics",
    description: "Authenticated creator analytics aggregation queries.",
    windowMs: readPositiveInt("RATE_LIMIT_ANALYTICS_WINDOW_MS", DEFAULT_WINDOW_MS),
    limit: readPositiveInt("RATE_LIMIT_ANALYTICS_MAX", 20),
    env: {
      windowMs: "RATE_LIMIT_ANALYTICS_WINDOW_MS",
      limit: "RATE_LIMIT_ANALYTICS_MAX",
    },
    failClosed: false,
  },
  sse: {
    name: "sse",
    description: "Server-Sent Events connection rate.",
    windowMs: readPositiveInt("RATE_LIMIT_WINDOW_MS", DEFAULT_WINDOW_MS),
    limit: readPositiveInt("RATE_LIMIT_SSE_MAX", 20),
    env: { windowMs: "RATE_LIMIT_WINDOW_MS", limit: "RATE_LIMIT_SSE_MAX" },
    failClosed: true,
  },
};

/** Returns the resolved policy for a route group. */
export function getRateLimitPolicy(name: RateLimitPolicyName): RateLimitPolicy {
  return RATE_LIMIT_POLICIES[name];
}

/** Returns every resolved policy, for docs and contract tests. */
export function listRateLimitPolicies(): RateLimitPolicy[] {
  return Object.values(RATE_LIMIT_POLICIES);
}

function rateLimitHandler(_req: Request, res: Response) {
  return res.status(429).json({
    error: "rate_limited",
    code: "RATE_LIMITED",
    message: "Too many requests. Please try again later.",
    retryAfter: res.getHeader("Retry-After"),
    requestId: res.locals.requestId as string | undefined,
  });
}

type RateLimitOptions = Parameters<typeof rateLimit>[0];

/** Minimal store contract used by express-rate-limit. */
export interface SharedRateLimitStore {
  init(options: {
    windowMs: number;
    prefix?: string;
  }): void;
  increment(key: string): Promise<{ totalHits: number; resetTime: Date | undefined }>;
  decrement(key: string): Promise<void>;
  resetKey(key: string): Promise<void>;
  localKeys?: boolean;
  shutdown?: () => Promise<void>;
}

/**
 * Process-local store. Used for tests and single-instance deployments.
 * Keys are namespaced and expire with the policy window.
 */
export class MemoryRateLimitStore implements SharedRateLimitStore {
  private windowMs = 0;
  private prefix = RATE_LIMIT_KEY_NAMESPACE;
  private buckets = new Map<string, { hits: number; resetTimeMs: number }>();

  init(options: { windowMs: number; prefix?: string }): void {
    this.windowMs = options.windowMs;
    if (options.prefix) this.prefix = options.prefix;
  }

  private bucket(key: string) {
    const scoped = `${this.prefix}:${key}`;
    const now = Date.now();
    const existing = this.buckets.get(scoped);
    if (!existing || existing.resetTimeMs <= now) {
      const fresh = { hits: 0, resetTimeMs: now + this.windowMs };
      this.buckets.set(scoped, fresh);
      return fresh;
    }
    return existing;
  }

  async increment(key: string) {
    const bucket = this.bucket(key);
    bucket.hits += 1;
    return {
      totalHits: bucket.hits,
      resetTime: new Date(bucket.resetTimeMs),
    };
  }

  async decrement(key: string): Promise<void> {
    const bucket = this.bucket(key);
    bucket.hits = Math.max(0, bucket.hits - 1);
  }

  async resetKey(key: string): Promise<void> {
    this.buckets.delete(`${this.prefix}:${key}`);
  }

  get localKeys(): boolean {
    return true;
  }
}

interface RateLimitCountRow {
  hits: number;
  reset_at: string | Date;
}

/**
 * Database-backed shared store so horizontally scaled replicas enforce one
 * budget per client identity (Issue #1742). Counters live in the existing
 * key/value service-state table so no extra runtime dependency is required.
 */
export class DatabaseRateLimitStore implements SharedRateLimitStore {
  private windowMs = 0;
  private prefix = RATE_LIMIT_KEY_NAMESPACE;

  init(options: { windowMs: number; prefix?: string }): void {
    this.windowMs = options.windowMs;
    if (options.prefix) this.prefix = options.prefix;
  }

  private scopedKey(key: string): string {
    return `${this.prefix}:${key}`;
  }

  private async ensureTable(): Promise<void> {
    // Lazy DDL so importing this module never touches the database.
    const { getDataSource } = await import("./database.js");
    await getDataSource().query(`
      CREATE TABLE IF NOT EXISTS rate_limit_counters (
        key TEXT PRIMARY KEY,
        hits INTEGER NOT NULL DEFAULT 0,
        reset_at TIMESTAMPTZ NOT NULL
      )
    `);
  }

  async increment(key: string) {
    await this.ensureTable();
    const { getDataSource } = await import("./database.js");
    const scoped = this.scopedKey(key);
    const rows = await getDataSource().query(
      `
      INSERT INTO rate_limit_counters AS c (key, hits, reset_at)
      VALUES ($1, 1, now() + ($2 || ' milliseconds')::interval)
      ON CONFLICT (key) DO UPDATE SET
        hits = CASE
          WHEN c.reset_at <= now() THEN 1
          ELSE c.hits + 1
        END,
        reset_at = CASE
          WHEN c.reset_at <= now() THEN now() + ($2 || ' milliseconds')::interval
          ELSE c.reset_at
        END
      RETURNING hits, reset_at
      `,
      [scoped, String(this.windowMs)]
    ) as RateLimitCountRow[];
    const row = rows[0];
    return {
      totalHits: Number(row?.hits ?? 1),
      resetTime: row?.reset_at ? new Date(row.reset_at) : undefined,
    };
  }

  async decrement(key: string): Promise<void> {
    await this.ensureTable();
    const { getDataSource } = await import("./database.js");
    await getDataSource().query(
      `UPDATE rate_limit_counters SET hits = GREATEST(hits - 1, 0) WHERE key = $1`,
      [this.scopedKey(key)]
    );
  }

  async resetKey(key: string): Promise<void> {
    await this.ensureTable();
    const { getDataSource } = await import("./database.js");
    await getDataSource().query(`DELETE FROM rate_limit_counters WHERE key = $1`, [
      this.scopedKey(key),
    ]);
  }

  get localKeys(): boolean {
    return false;
  }
}

/** Singleton shared store selected by `RATE_LIMIT_STORE`. */
export function createRateLimitStore(
  kind: RateLimitStoreKind = RATE_LIMIT_STORE_KIND
): SharedRateLimitStore {
  return kind === "database" ? new DatabaseRateLimitStore() : new MemoryRateLimitStore();
}

const sharedStore = createRateLimitStore();

/**
 * express-rate-limit store adapter. On shared-store failure the behavior
 * depends on the policy: sensitive routes fail closed (429), others fall back
 * to a conservative process-local counter so a store blip cannot disable
 * limits entirely.
 */
class FailClosedAwareStore {
  private memoryFallback = new MemoryRateLimitStore();
  private policy: RateLimitPolicy;
  private windowMs = 0;
  private prefix = RATE_LIMIT_KEY_NAMESPACE;

  constructor(policy: RateLimitPolicy) {
    this.policy = policy;
  }

  init(options: { windowMs: number; prefix?: string }): void {
    this.windowMs = options.windowMs;
    if (options.prefix) this.prefix = options.prefix;
    sharedStore.init({ windowMs: this.windowMs, prefix: this.prefix });
    this.memoryFallback.init({ windowMs: this.windowMs, prefix: this.prefix });
  }

  async increment(key: string) {
    try {
      return await sharedStore.increment(key);
    } catch (err) {
      if (this.policy.failClosed) {
        // Conservative denial: treat the request as over-limit so sensitive
        // routes cannot be multiplied across replicas during a store outage.
        return {
          totalHits: this.policy.limit + 1,
          resetTime: new Date(Date.now() + this.windowMs),
        };
      }
      return this.memoryFallback.increment(key);
    }
  }

  async decrement(key: string): Promise<void> {
    try {
      await sharedStore.decrement(key);
    } catch {
      await this.memoryFallback.decrement(key).catch(() => undefined);
    }
  }

  async resetKey(key: string): Promise<void> {
    try {
      await sharedStore.resetKey(key);
    } catch {
      await this.memoryFallback.resetKey(key).catch(() => undefined);
    }
  }
}

function createLimiter(
  policy: RateLimitPolicy,
  overrides: Partial<RateLimitOptions> = {},
) {
  return rateLimit({
    windowMs: policy.windowMs,
    limit: policy.limit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: rateLimitHandler,
    // Preserve per-policy windows and client identity; callers may override
    // `keyGenerator` for trusted-proxy setups.
    store: new FailClosedAwareStore(policy) as never,
    ...overrides,
  });
}

/**
 * Global safety-net limiter — applied to EVERY route.
 * Protects the process from catastrophic volumetric floods.
 */
export const globalLimiter = createLimiter(RATE_LIMIT_POLICIES.global, {
  // Skip well-known health check calls from internal monitors.
  skip: (req) => req.path === "/health" && req.method === "GET",
});

/** General read endpoints. */
export const readLimiter = createLimiter(RATE_LIMIT_POLICIES.read);

/** Write / mutation endpoints. */
export const writeLimiter = createLimiter(RATE_LIMIT_POLICIES.write);

/** Admin endpoints. */
export const adminLimiter = createLimiter(RATE_LIMIT_POLICIES.admin);

/** Auth / wallet endpoints — strict burst cap against credential stuffing. */
export const authLimiter = createLimiter(RATE_LIMIT_POLICIES.auth);

/** Stricter budget for database and RPC-backed creator aggregations. */
export const creatorAnalyticsLimiter = createLimiter(RATE_LIMIT_POLICIES.analytics);

/** SSE connection limiter — protects event stream endpoints. */
export const sseConnectionLimiter = createLimiter(RATE_LIMIT_POLICIES.sse);
