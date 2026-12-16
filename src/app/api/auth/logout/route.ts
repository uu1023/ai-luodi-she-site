import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  destroySession,
  COOKIE,
  getClearSessionCookieOptions,
} from "@/lib/auth";

export async function POST() {
  const token = cookies().get(COOKIE)?.value;
  if (token) destroySession(token);
  cookies().set(COOKIE, "", getClearSessionCookieOptions());
  return NextResponse.json({ ok: true });
}
