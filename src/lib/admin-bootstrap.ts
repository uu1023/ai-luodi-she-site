import { hashPassword } from "./auth";

export const MIN_ADMIN_PASSWORD_LENGTH = 12;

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

export interface PasswordValidationResult {
  valid: boolean;
  reason?: string;
}

export function validateBootstrapEmail(email: unknown): string | null {
  if (typeof email !== "string") return null;
  const normalized = email.trim().toLowerCase();
  if (!normalized || normalized.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) return null;
  return normalized;
}

export function validateAdminPassword(
  password: unknown,
  email?: string
): PasswordValidationResult {
  if (typeof password !== "string") {
    return { valid: false, reason: "password must be a string" };
  }
  if (password.length < MIN_ADMIN_PASSWORD_LENGTH || password.trim().length < MIN_ADMIN_PASSWORD_LENGTH) {
    return {
      valid: false,
      reason: `password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters`,
    };
  }

  const lower = password.trim().toLowerCase();
  if (email && lower === email.trim().toLowerCase()) {
    return { valid: false, reason: "password must not match email" };
  }

  if (COMMON_WEAK_PASSWORDS.has(lower)) {
    return { valid: false, reason: "password is a common weak password" };
  }

  if (lower.includes("admin123") || lower.includes("password123")) {
    return { valid: false, reason: "password contains a banned weak pattern" };
  }

  const alphaOnly = lower.replace(/[^a-z]/g, "");
  if (alphaOnly.length > 0 && WEAK_ALPHA_BASES.has(alphaOnly)) {
    return { valid: false, reason: "password is based on a common weak word" };
  }

  if (/^(.)\1+$/.test(password)) {
    return { valid: false, reason: "password must not be a single repeated character" };
  }

  const classes = [
    /[a-z]/.test(password),
    /[A-Z]/.test(password),
    /[0-9]/.test(password),
    /[^a-zA-Z0-9]/.test(password),
  ].filter(Boolean).length;

  if (classes < 2) {
    return {
      valid: false,
      reason: "password must include at least 2 character classes (lowercase, uppercase, digits, symbols)",
    };
  }

  return { valid: true };
}

export interface AdminBootstrapResult {
  created: boolean;
  reason: "already_exists" | "missing_env" | "invalid_email" | "weak_password" | "created";
  email?: string;
}

export function bootstrapAdminFromEnv(
  db: any,
  env: Record<string, string | undefined> = process.env,
  logger: Pick<Console, "warn" | "info"> = console
): AdminBootstrapResult {
  const adminCount = (
    db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'admin'").get() as any
  ).c;
  if (adminCount > 0) {
    return { created: false, reason: "already_exists" };
  }

  const rawEmail = env.ADMIN_BOOTSTRAP_EMAIL;
  const rawPassword = env.ADMIN_BOOTSTRAP_PASSWORD;

  if (!rawEmail?.trim() || !rawPassword) {
    logger.warn(
      "[auth] No admin account exists and ADMIN_BOOTSTRAP_EMAIL / ADMIN_BOOTSTRAP_PASSWORD are not both configured; skipping default admin creation (fail-closed)."
    );
    return { created: false, reason: "missing_env" };
  }

  const email = validateBootstrapEmail(rawEmail);
  if (!email) {
    logger.warn(
      "[auth] ADMIN_BOOTSTRAP_EMAIL is not a valid email address; skipping admin creation (fail-closed)."
    );
    return { created: false, reason: "invalid_email" };
  }

  const pwCheck = validateAdminPassword(rawPassword, email);
  if (!pwCheck.valid) {
    logger.warn(
      `[auth] ADMIN_BOOTSTRAP_PASSWORD rejected (${pwCheck.reason}); skipping admin creation (fail-closed).`
    );
    return { created: false, reason: "weak_password" };
  }

  const existing = db
    .prepare("SELECT id FROM users WHERE lower(email) = ?")
    .get(email) as any;

  const hashed = hashPassword(rawPassword);
  if (existing) {
    db.prepare(
      "UPDATE users SET password = ?, isPaid = 1, role = 'admin' WHERE id = ?"
    ).run(hashed, existing.id);
  } else {
    db.prepare(
      "INSERT INTO users (email, password, isPaid, role) VALUES (?, ?, 1, 'admin')"
    ).run(email, hashed);
  }

  logger.info(`[auth] Bootstrapped initial admin account for ${email}.`);
  return { created: true, reason: "created", email };
}
