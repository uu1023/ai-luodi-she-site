import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getDB } from "@/lib/db";
import {
  verifyPassword,
  createSession,
  COOKIE,
  getSessionCookieOptions,
} from "@/lib/auth";
import {
  LOGIN_RATE_LIMIT,
  checkRateLimit,
  clearRateLimit,
  getClientIp,
  recordRateLimitAttempt,
} from "@/lib/rate-limit";

export async function POST(req: Request) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "请求格式错误" }, { status: 400 });
  }

  const rawEmail = typeof body?.email === "string" ? body.email.trim() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  const emailKey = rawEmail.toLowerCase();
  const ip = getClientIp(req);

  const db = getDB();
  const buckets = [
    { scope: "login_ip", key: ip },
    ...(emailKey ? [{ scope: "login_email", key: emailKey }] : []),
  ];

  const rateLimit = checkRateLimit(db, buckets, LOGIN_RATE_LIMIT);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        error: "登录尝试过于频繁，请稍后再试",
        retryAfter: rateLimit.retryAfterSeconds,
      },
      {
        status: 429,
        headers: { "Retry-After": String(rateLimit.retryAfterSeconds) },
      }
    );
  }

  const user = rawEmail
    ? ((db
        .prepare("SELECT * FROM users WHERE email = ?")
        .get(rawEmail) as any) ||
        (db
          .prepare("SELECT * FROM users WHERE lower(email) = ?")
          .get(emailKey) as any))
    : null;

  if (!user || !user.password || !verifyPassword(password, user.password)) {
    recordRateLimitAttempt(db, buckets);
    return NextResponse.json({ error: "邮箱或密码错误" }, { status: 401 });
  }

  if (emailKey) {
    clearRateLimit(db, "login_email", emailKey);
  }

  const token = createSession(user.id);
  cookies().set(COOKIE, token, getSessionCookieOptions());
  return NextResponse.json({ ok: true, role: user.role });
}
