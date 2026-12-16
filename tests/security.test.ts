import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  bootstrapAdminFromEnv,
  validateAdminPassword,
} from "@/lib/admin-bootstrap";
import {
  createSession,
  getClearSessionCookieOptions,
  getSessionCookieOptions,
  verifyPassword,
} from "@/lib/auth";
import { getDB, resetDB, seed } from "@/lib/db";
import {
  LOGIN_RATE_LIMIT,
  REDEEM_RATE_LIMIT,
  checkRateLimit,
  clearRateLimit,
  consumeRateLimit,
  getClientIp,
  recordRateLimitAttempt,
} from "@/lib/rate-limit";
import {
  REDEEM_CODE_ALPHABET,
  REDEEM_CODE_PREFIX,
  REDEEM_CODE_RANDOM_LENGTH,
  generateRedeemCode,
} from "@/lib/redeem-codes";

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ailuodishe-sec-test-"));
  tempDirs.push(dir);
  return path.join(dir, "app.db");
}

function makeSilentLogger() {
  const warnings: string[] = [];
  const infos: string[] = [];
  return {
    warnings,
    infos,
    logger: {
      warn: (msg: string) => warnings.push(String(msg)),
      info: (msg: string) => infos.push(String(msg)),
    },
  };
}

afterEach(() => {
  resetDB();
  delete process.env.DATABASE_PATH;
  delete process.env.ADMIN_BOOTSTRAP_EMAIL;
  delete process.env.ADMIN_BOOTSTRAP_PASSWORD;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("P0-1: Safe admin bootstrap (fail-closed)", () => {
  it("creates NO admin when bootstrap env vars are absent", () => {
    process.env.DATABASE_PATH = createTempDbPath();
    const db = getDB();
    const admins = db
      .prepare("SELECT * FROM users WHERE role = 'admin'")
      .all() as any[];
    const allUsers = db.prepare("SELECT * FROM users").all() as any[];

    assert.equal(admins.length, 0);
    assert.equal(allUsers.length, 0);
  });

  it("creates NO admin when only one of email/password is provided", () => {
    process.env.DATABASE_PATH = createTempDbPath();
    process.env.ADMIN_BOOTSTRAP_EMAIL = "owner@example.com";
    const db = getDB();

    const admins = db
      .prepare("SELECT * FROM users WHERE role = 'admin'")
      .all() as any[];
    assert.equal(admins.length, 0);
  });

  it("rejects weak bootstrap passwords (<12 chars, common words, single class)", () => {
    const weakCases = [
      "admin123",
      "Short1!a",
      "12345678901",
      "123456789012",
      "admin12345678",
      "password123456",
      "aaaaaaaaaaaa",
      "abcdefghijkl",
      "owner@example.com",
      "   short12   ",
    ];

    for (const pw of weakCases) {
      const check = validateAdminPassword(pw, "owner@example.com");
      assert.equal(check.valid, false, `Expected weak password "${pw}" to be rejected`);
    }

    process.env.DATABASE_PATH = createTempDbPath();
    const db = getDB();
    const { warnings, logger } = makeSilentLogger();

    const res = bootstrapAdminFromEnv(
      db,
      {
        ADMIN_BOOTSTRAP_EMAIL: "owner@example.com",
        ADMIN_BOOTSTRAP_PASSWORD: "short123",
      },
      logger
    );

    assert.equal(res.created, false);
    assert.equal(res.reason, "weak_password");
    assert.ok(warnings.length > 0);
    assert.equal(
      (db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'admin'").get() as any).c,
      0
    );
  });

  it("creates an admin account when strong bootstrap env vars are provided", () => {
    const strongPass = "S3cure-Admin-Passphrase-2026!";
    process.env.DATABASE_PATH = createTempDbPath();
    process.env.ADMIN_BOOTSTRAP_EMAIL = "Owner@Example.com";
    process.env.ADMIN_BOOTSTRAP_PASSWORD = strongPass;

    const db = getDB();
    const admin = db
      .prepare("SELECT * FROM users WHERE role = 'admin'")
      .get() as any;

    assert.ok(admin);
    assert.equal(admin.email, "owner@example.com");
    assert.equal(admin.role, "admin");
    assert.equal(admin.isPaid, 1);
    assert.notEqual(admin.password, strongPass);
    assert.equal(verifyPassword(strongPass, admin.password), true);
    assert.equal(verifyPassword("wrong-password", admin.password), false);

    // Re-seeding does not duplicate or overwrite existing admin
    const { logger } = makeSilentLogger();
    const second = bootstrapAdminFromEnv(
      db,
      {
        ADMIN_BOOTSTRAP_EMAIL: "other@example.com",
        ADMIN_BOOTSTRAP_PASSWORD: "Another-Strong-Password-2026!",
      },
      logger
    );
    assert.equal(second.created, false);
    assert.equal(second.reason, "already_exists");
    assert.equal(
      (db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'admin'").get() as any).c,
      1
    );
  });
});

describe("P0-1 & P2-1: Sliding-window rate limiting for login & redeem", () => {
  it("triggers rate limit after 10 failed login attempts and returns Retry-After", () => {
    process.env.DATABASE_PATH = createTempDbPath();
    const db = getDB();
    const t0 = 1_700_000_000_000;
    const buckets = [
      { scope: "login_ip", key: "203.0.113.10" },
      { scope: "login_email", key: "owner@example.com" },
    ];

    for (let i = 0; i < LOGIN_RATE_LIMIT.maxAttempts; i++) {
      const status = checkRateLimit(db, buckets, LOGIN_RATE_LIMIT, t0 + i * 1000);
      assert.equal(status.allowed, true, `Attempt ${i + 1} should be allowed`);
      recordRateLimitAttempt(db, buckets, t0 + i * 1000);
    }

    const blocked = checkRateLimit(
      db,
      buckets,
      LOGIN_RATE_LIMIT,
      t0 + 10_000
    );
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.remaining, 0);
    assert.ok(blocked.retryAfterSeconds >= 1);
    assert.ok(blocked.retryAfterSeconds <= Math.ceil(LOGIN_RATE_LIMIT.windowMs / 1000));

    // Distributed attack from a different IP targeting the same email is still blocked
    const diffIpSameEmail = checkRateLimit(
      db,
      [
        { scope: "login_ip", key: "198.51.100.22" },
        { scope: "login_email", key: "owner@example.com" },
      ],
      LOGIN_RATE_LIMIT,
      t0 + 11_000
    );
    assert.equal(diffIpSameEmail.allowed, false);

    // Same IP trying a different email is still blocked
    const sameIpDiffEmail = checkRateLimit(
      db,
      [
        { scope: "login_ip", key: "203.0.113.10" },
        { scope: "login_email", key: "other@example.com" },
      ],
      LOGIN_RATE_LIMIT,
      t0 + 11_000
    );
    assert.equal(sameIpDiffEmail.allowed, false);

    // Different IP & different email is unaffected
    const unrelated = checkRateLimit(
      db,
      [
        { scope: "login_ip", key: "198.51.100.99" },
        { scope: "login_email", key: "clean@example.com" },
      ],
      LOGIN_RATE_LIMIT,
      t0 + 11_000
    );
    assert.equal(unrelated.allowed, true);

    // After sliding window expires, requests are allowed again
    const afterWindow = checkRateLimit(
      db,
      buckets,
      LOGIN_RATE_LIMIT,
      t0 + LOGIN_RATE_LIMIT.windowMs + 1000
    );
    assert.equal(afterWindow.allowed, true);
  });

  it("clears per-email bucket on successful login", () => {
    process.env.DATABASE_PATH = createTempDbPath();
    const db = getDB();
    const t0 = 1_700_000_000_000;
    const emailBucket = [{ scope: "login_email", key: "user@example.com" }];

    for (let i = 0; i < LOGIN_RATE_LIMIT.maxAttempts; i++) {
      recordRateLimitAttempt(db, emailBucket, t0 + i * 100);
    }
    assert.equal(
      checkRateLimit(db, emailBucket, LOGIN_RATE_LIMIT, t0 + 2000).allowed,
      false
    );

    clearRateLimit(db, "login_email", "user@example.com");
    assert.equal(
      checkRateLimit(db, emailBucket, LOGIN_RATE_LIMIT, t0 + 2000).allowed,
      true
    );
  });

  it("enforces sliding-window rate limit on redeem attempts", () => {
    process.env.DATABASE_PATH = createTempDbPath();
    const db = getDB();
    const t0 = 1_700_000_000_000;
    const buckets = [
      { scope: "redeem_ip", key: "203.0.113.55" },
      { scope: "redeem_user", key: "42" },
    ];

    for (let i = 0; i < REDEEM_RATE_LIMIT.maxAttempts; i++) {
      const r = consumeRateLimit(db, buckets, REDEEM_RATE_LIMIT, t0 + i * 500);
      assert.equal(r.allowed, true);
    }

    const blocked = consumeRateLimit(db, buckets, REDEEM_RATE_LIMIT, t0 + 6000);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds >= 1);
  });

  it("extracts client IP safely from proxy headers", () => {
    assert.equal(
      getClientIp(new Request("http://localhost", { headers: { "cf-connecting-ip": "1.2.3.4" } })),
      "1.2.3.4"
    );
    assert.equal(
      getClientIp(
        new Request("http://localhost", {
          headers: { "x-forwarded-for": "5.6.7.8, 10.0.0.1" },
        })
      ),
      "5.6.7.8"
    );
    assert.equal(getClientIp(new Request("http://localhost")), "unknown");
  });
});

describe("P2-1: Cookie Secure flag & cryptographic redeem codes", () => {
  it("sets secure cookie flag in production and omits it in non-production", () => {
    const originalEnv = process.env.NODE_ENV;
    try {
      (process.env as any).NODE_ENV = "production";
      const prodOpts = getSessionCookieOptions();
      assert.equal(prodOpts.secure, true);
      assert.equal(prodOpts.httpOnly, true);
      assert.equal(prodOpts.sameSite, "lax");
      assert.equal(prodOpts.path, "/");

      const prodClear = getClearSessionCookieOptions();
      assert.equal(prodClear.secure, true);
      assert.equal(prodClear.maxAge, 0);

      (process.env as any).NODE_ENV = "development";
      const devOpts = getSessionCookieOptions();
      assert.equal(devOpts.secure, false);
    } finally {
      (process.env as any).NODE_ENV = originalEnv;
    }
  });

  it("generates cryptographically strong redeem codes with >=10 random chars and LEARN68- prefix", () => {
    assert.ok(REDEEM_CODE_RANDOM_LENGTH >= 10);
    const alphabetSet = new Set(REDEEM_CODE_ALPHABET.split(""));
    const generated = new Set<string>();

    for (let i = 0; i < 200; i++) {
      const code = generateRedeemCode();
      assert.ok(code.startsWith(REDEEM_CODE_PREFIX));
      const suffix = code.slice(REDEEM_CODE_PREFIX.length);
      assert.equal(suffix.length, REDEEM_CODE_RANDOM_LENGTH);
      assert.ok(suffix.length >= 10);
      for (const ch of suffix) {
        assert.ok(alphabetSet.has(ch), `Unexpected char ${ch} in ${code}`);
      }
      generated.add(code);
    }

    assert.equal(generated.size, 200);
    assert.throws(() => generateRedeemCode(6));
    assert.throws(() => generateRedeemCode(9));
  });

  it("seeds 20 strong redeem codes idempotently without duplicating on re-seed", () => {
    process.env.DATABASE_PATH = createTempDbPath();
    const db = getDB();
    const codes = db.prepare("SELECT code FROM redeem_codes").all() as Array<{
      code: string;
    }>;

    assert.equal(codes.length, 20);
    for (const row of codes) {
      assert.ok(row.code.startsWith(REDEEM_CODE_PREFIX));
      const suffix = row.code.slice(REDEEM_CODE_PREFIX.length);
      assert.ok(
        suffix.length >= 10,
        `Seeded redeem code too short: ${row.code}`
      );
    }

    // Re-running seed() must not add another 20 codes
    const { logger } = makeSilentLogger();
    seed(db, {}, logger);
    const after = db.prepare("SELECT COUNT(*) c FROM redeem_codes").get() as any;
    assert.equal(after.c, 20);
  });
});

describe("CLI script: scripts/set-admin.mjs", () => {
  const scriptPath = path.resolve(process.cwd(), "scripts", "set-admin.mjs");

  it("rejects weak passwords and fails closed", () => {
    const dbPath = createTempDbPath();
    const res = spawnSync(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        DATABASE_PATH: dbPath,
        ADMIN_BOOTSTRAP_EMAIL: "owner@example.com",
        ADMIN_BOOTSTRAP_PASSWORD: "weak",
      },
      encoding: "utf8",
    });

    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /rejected/i);
  });

  it("creates/rotates admin password, revokes sessions, and never prints password", () => {
    const dbPath = createTempDbPath();
    const initialPw = "Initial-Strong-Admin-2026!";
    const rotatedPw = "Rotated-Strong-Admin-2026#";

    const out1 = execFileSync(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        DATABASE_PATH: dbPath,
        ADMIN_BOOTSTRAP_EMAIL: "owner@example.com",
        ADMIN_BOOTSTRAP_PASSWORD: initialPw,
      },
      encoding: "utf8",
    });
    assert.equal(out1.includes(initialPw), false);

    process.env.DATABASE_PATH = dbPath;
    const db = getDB();
    const admin = db
      .prepare("SELECT * FROM users WHERE email = 'owner@example.com'")
      .get() as any;
    assert.ok(admin);
    assert.equal(admin.role, "admin");
    assert.equal(verifyPassword(initialPw, admin.password), true);

    // Create an active session, then rotate password and verify session is revoked
    const token = createSession(admin.id);
    assert.ok(
      db.prepare("SELECT token FROM sessions WHERE token = ?").get(token)
    );
    resetDB();

    const out2 = execFileSync(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        DATABASE_PATH: dbPath,
        ADMIN_BOOTSTRAP_EMAIL: "owner@example.com",
        ADMIN_BOOTSTRAP_PASSWORD: rotatedPw,
      },
      encoding: "utf8",
    });
    assert.equal(out2.includes(rotatedPw), false);
    assert.match(out2, /revoked 1 active session/i);

    const db2 = getDB();
    const updated = db2
      .prepare("SELECT * FROM users WHERE email = 'owner@example.com'")
      .get() as any;
    assert.equal(verifyPassword(rotatedPw, updated.password), true);
    assert.equal(verifyPassword(initialPw, updated.password), false);
    assert.equal(
      db2.prepare("SELECT COUNT(*) c FROM sessions WHERE userId = ?").get(admin.id).c,
      0
    );
  });
});
