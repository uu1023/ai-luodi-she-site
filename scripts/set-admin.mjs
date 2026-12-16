#!/usr/bin/env node
/**
 * Create or rotate an admin account password in the SQLite database.
 *
 * Usage:
 *   ADMIN_BOOTSTRAP_EMAIL=owner@example.com \
 *   ADMIN_BOOTSTRAP_PASSWORD='<strong-password-12+-chars>' \
 *   node scripts/set-admin.mjs
 *
 * Optional env:
 *   DATABASE_PATH=/path/to/app.db (defaults to ./data/app.db)
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { createRequire } from "module";

const MIN_LEN = 12;
const COMMON_WEAK_PASSWORDS = new Set([
  "admin123",
  "admin1234",
  "admin12345",
  "admin123456",
  "admin1234567",
  "admin12345678",
  "admin123456789",
  "administrator",
  "administrator1",
  "administrator123",
  "password",
  "password123",
  "password1234",
  "password12345",
  "password123456",
  "qwerty123456",
  "qwertyuiop12",
  "123456789012",
  "1234567890123",
  "000000000000",
  "111111111111",
  "letmein12345",
  "welcome12345",
  "changeme1234",
  "iloveyou1234",
  "rootpassword",
  "defaultadmin",
  "admin@site.local",
]);
const WEAK_ALPHA_BASES = new Set([
  "admin",
  "administrator",
  "password",
  "passwd",
  "qwerty",
  "qwertyuiop",
  "letmein",
  "welcome",
  "changeme",
  "default",
  "root",
  "secret",
  "test",
  "demo",
]);

function validateEmail(raw) {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function validatePassword(pw, email) {
  if (typeof pw !== "string" || pw.length < MIN_LEN || pw.trim().length < MIN_LEN) {
    return `password must be at least ${MIN_LEN} characters`;
  }
  const lower = pw.trim().toLowerCase();
  if (email && lower === email) return "password must not match email";
  if (COMMON_WEAK_PASSWORDS.has(lower)) return "password is a common weak password";
  if (lower.includes("admin123") || lower.includes("password123")) {
    return "password contains a banned weak pattern";
  }
  const alphaOnly = lower.replace(/[^a-z]/g, "");
  if (alphaOnly.length > 0 && WEAK_ALPHA_BASES.has(alphaOnly)) {
    return "password is based on a common weak word";
  }
  if (/^(.)\1+$/.test(pw)) return "password must not be a single repeated character";
  const classes = [
    /[a-z]/.test(pw),
    /[A-Z]/.test(pw),
    /[0-9]/.test(pw),
    /[^a-zA-Z0-9]/.test(pw),
  ].filter(Boolean).length;
  if (classes < 2) {
    return "password must include at least 2 character classes";
  }
  return null;
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(pw, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function openDb(dbPath) {
  const req = createRequire(import.meta.url);
  try {
    const BetterSqlite3 = req("better-sqlite3");
    const db = new BetterSqlite3(dbPath);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    return db;
  } catch {
    const nodeSqlite = req("node:sqlite");
    const db = new nodeSqlite.DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    return db;
  }
}

function main() {
  const email = validateEmail(process.env.ADMIN_BOOTSTRAP_EMAIL);
  const password = process.env.ADMIN_BOOTSTRAP_PASSWORD;

  if (!email) {
    console.error("Error: ADMIN_BOOTSTRAP_EMAIL must be a valid email address.");
    process.exit(1);
  }
  const pwErr = validatePassword(password, email);
  if (pwErr) {
    console.error(`Error: ADMIN_BOOTSTRAP_PASSWORD rejected (${pwErr}).`);
    process.exit(1);
  }

  const dbPath =
    process.env.DATABASE_PATH || path.join(process.cwd(), "data", "app.db");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = openDb(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      password TEXT,
      isPaid INTEGER DEFAULT 0,
      paidAt TEXT,
      redeemedCode TEXT,
      role TEXT DEFAULT 'user',
      createdAt TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      userId INTEGER NOT NULL,
      expiresAt TEXT NOT NULL
    );
  `);

  const hashed = hashPassword(password);
  const existing = db
    .prepare("SELECT id, email FROM users WHERE lower(email) = ?")
    .get(email);

  if (existing) {
    db.prepare(
      "UPDATE users SET password = ?, isPaid = 1, role = 'admin' WHERE id = ?"
    ).run(hashed, existing.id);
    const revoked = db
      .prepare("DELETE FROM sessions WHERE userId = ?")
      .run(existing.id);
    console.log(
      `Rotated admin password for ${email} (revoked ${Number(revoked?.changes ?? 0)} active session(s)).`
    );
  } else {
    db.prepare(
      "INSERT INTO users (email, password, isPaid, role) VALUES (?, ?, 1, 'admin')"
    ).run(email, hashed);
    console.log(`Created admin account for ${email}.`);
  }

  if (email !== "admin@site.local") {
    const legacy = db
      .prepare("SELECT id FROM users WHERE lower(email) = 'admin@site.local'")
      .get();
    if (legacy) {
      console.warn(
        "Warning: legacy admin@site.local account still exists in the database. Consider removing or rotating it."
      );
    }
  }

  if (typeof db.close === "function") db.close();
}

main();
