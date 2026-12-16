export interface RateLimitConfig {
  maxAttempts: number;
  windowMs: number;
}

export interface RateLimitBucket {
  scope: string;
  key: string;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

export const LOGIN_RATE_LIMIT: RateLimitConfig = {
  maxAttempts: 10,
  windowMs: 15 * 60 * 1000,
};

export const REDEEM_RATE_LIMIT: RateLimitConfig = {
  maxAttempts: 10,
  windowMs: 15 * 60 * 1000,
};

export function ensureRateLimitTable(db: any): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rate_limit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      key TEXT NOT NULL,
      createdAtMs INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rate_limit_scope_key_ts
      ON rate_limit_events (scope, key, createdAtMs);
  `);
}

export function getClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp.slice(0, 128);

  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 128);

  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first.slice(0, 128);
  }

  return "unknown";
}

function normalizeBuckets(buckets: RateLimitBucket[]): RateLimitBucket[] {
  const seen = new Set<string>();
  const out: RateLimitBucket[] = [];
  for (const b of buckets) {
    const scope = b.scope.trim();
    const key = b.key.trim();
    if (!scope || !key) continue;
    const id = `${scope}\0${key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ scope, key });
  }
  return out;
}

export function checkRateLimit(
  db: any,
  buckets: RateLimitBucket[],
  config: RateLimitConfig,
  nowMs = Date.now()
): RateLimitResult {
  const normalized = normalizeBuckets(buckets);
  const cutoff = nowMs - config.windowMs;

  const pruneStmt = db.prepare(
    "DELETE FROM rate_limit_events WHERE scope = ? AND key = ? AND createdAtMs <= ?"
  );
  const queryStmt = db.prepare(
    "SELECT COUNT(*) AS cnt, MIN(createdAtMs) AS oldest FROM rate_limit_events WHERE scope = ? AND key = ? AND createdAtMs > ?"
  );

  let allowed = true;
  let retryAfterSeconds = 0;
  let remaining = config.maxAttempts;

  for (const { scope, key } of normalized) {
    pruneStmt.run(scope, key, cutoff);
    const row = queryStmt.get(scope, key, cutoff) as {
      cnt: number;
      oldest: number | null;
    };
    const count = Number(row?.cnt ?? 0);
    remaining = Math.min(remaining, Math.max(0, config.maxAttempts - count));

    if (count >= config.maxAttempts) {
      allowed = false;
      const oldest = Number(row?.oldest ?? nowMs);
      const waitMs = Math.max(1000, oldest + config.windowMs - nowMs);
      retryAfterSeconds = Math.max(retryAfterSeconds, Math.ceil(waitMs / 1000));
    }
  }

  return { allowed, retryAfterSeconds, remaining };
}

export function recordRateLimitAttempt(
  db: any,
  buckets: RateLimitBucket[],
  nowMs = Date.now()
): void {
  const normalized = normalizeBuckets(buckets);
  const insertStmt = db.prepare(
    "INSERT INTO rate_limit_events (scope, key, createdAtMs) VALUES (?, ?, ?)"
  );
  for (const { scope, key } of normalized) {
    insertStmt.run(scope, key, nowMs);
  }
}

export function clearRateLimit(db: any, scope: string, key: string): void {
  const s = scope.trim();
  const k = key.trim();
  if (!s || !k) return;
  db.prepare("DELETE FROM rate_limit_events WHERE scope = ? AND key = ?").run(
    s,
    k
  );
}

export function consumeRateLimit(
  db: any,
  buckets: RateLimitBucket[],
  config: RateLimitConfig,
  nowMs = Date.now()
): RateLimitResult {
  const status = checkRateLimit(db, buckets, config, nowMs);
  if (!status.allowed) {
    return status;
  }
  recordRateLimitAttempt(db, buckets, nowMs);
  return {
    allowed: true,
    retryAfterSeconds: 0,
    remaining: Math.max(0, status.remaining - 1),
  };
}
