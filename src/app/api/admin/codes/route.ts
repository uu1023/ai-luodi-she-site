import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getDB } from "@/lib/db";
import { getUserBySession, COOKIE } from "@/lib/auth";
import { generateRedeemCode } from "@/lib/redeem-codes";

function admin() {
  const token = cookies().get(COOKIE)?.value;
  const u = getUserBySession(token);
  if (!u || u.role !== "admin") return null;
  return u;
}

export async function GET() {
  if (!admin()) return NextResponse.json({ error: "无权限" }, { status: 401 });
  const db = getDB();
  const codes = db.prepare("SELECT * FROM redeem_codes ORDER BY id DESC").all();
  const stats = db
    .prepare(
      "SELECT COUNT(*) total, SUM(status='used') used, SUM(status='unsold') unsold, SUM(status='sold') sold FROM redeem_codes"
    )
    .get() as any;
  return NextResponse.json({ codes, stats });
}

export async function POST(req: Request) {
  if (!admin()) return NextResponse.json({ error: "无权限" }, { status: 401 });
  let b: any;
  try {
    b = await req.json();
  } catch {
    return NextResponse.json({ error: "请求格式错误" }, { status: 400 });
  }
  const n = Math.max(1, Math.min(Math.floor(Number(b?.count) || 1), 100));
  const db = getDB();
  const ins = db.prepare(
    "INSERT OR IGNORE INTO redeem_codes (code, status, plan) VALUES (?, 'unsold', 'lifetime')"
  );
  let generated = 0;
  while (generated < n) {
    const info = ins.run(generateRedeemCode());
    if (Number(info?.changes ?? 0) > 0) generated++;
  }
  return NextResponse.json({ ok: true, generated });
}
