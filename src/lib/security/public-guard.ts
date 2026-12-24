import { createHash } from "node:crypto";
import { headers } from "next/headers";
import type { SupabaseClient } from "@supabase/supabase-js";

// 公開フォーム（見積依頼・掲載外商品の問合せ）の共通ガード。
// 入力の正規化・上限チェックと、IP / メール単位のレート制限を行う。

export const LIMITS = {
  companyName: 100,
  contactName: 50,
  email: 254,
  phone: 30,
  desiredDelivery: 50,
  message: 2000,
  productName: 200,
  items: 50,
  quantity: 9999,
} as const;

// 外部に返すエラーは中身を出さない（DB のエラー文などを漏らさない）
export const GENERIC_ERROR =
  "送信できませんでした。お手数ですが、時間をおいて再度お試しください。";
export const RATE_LIMIT_ERROR =
  "短時間に多数の送信があったため受付を一時停止しています。時間をおいて再度お試しください。";

const EMAIL_RE = /^[^\s@"'<>()\\,;:]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
const PHONE_RE = /^[0-9０-９+＋\-－ー()（）\s]{8,30}$/;

/** 制御文字（改行・タブ以外）を除去し、前後空白を削る */
export function cleanText(value: unknown, max: number, { multiline = false } = {}): string {
  const s = typeof value === "string" ? value : "";
  const stripped = multiline
    ? s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    : s.replace(/[\u0000-\u001F\u007F]/g, " ");
  return stripped.trim().slice(0, max);
}

export function isValidEmail(email: string): boolean {
  return email.length <= LIMITS.email && EMAIL_RE.test(email);
}

export function isValidPhone(phone: string): boolean {
  return PHONE_RE.test(phone);
}

/** 生 IP は保存しない。サーバー秘密値で塩を振ったハッシュだけを使う */
export function clientIpHash(): string {
  const h = headers();
  const ip =
    h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || "unknown";
  const salt = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  return createHash("sha256").update(`ip:${salt}:${ip}`).digest("hex").slice(0, 32);
}

const IP_WINDOW_MS = 10 * 60 * 1000;
const IP_MAX = 5; // 10 分あたり
const EMAIL_WINDOW_MS = 60 * 60 * 1000;
const EMAIL_MAX = 5; // 1 時間あたり

export async function isRateLimited(
  supabase: SupabaseClient,
  action: string,
  ipHash: string,
  email: string,
): Promise<boolean> {
  const ipSince = new Date(Date.now() - IP_WINDOW_MS).toISOString();
  const emailSince = new Date(Date.now() - EMAIL_WINDOW_MS).toISOString();

  const [byIp, byEmail] = await Promise.all([
    supabase
      .from("audit_logs")
      .select("id", { count: "exact", head: true })
      .eq("action", action)
      .eq("ip_address", ipHash)
      .gte("created_at", ipSince),
    supabase
      .from("inquiries")
      .select("id", { count: "exact", head: true })
      .ilike("email", email.replace(/[\\%_]/g, (c) => `\\${c}`))
      .gte("created_at", emailSince),
  ]);

  return (byIp.count ?? 0) >= IP_MAX || (byEmail.count ?? 0) >= EMAIL_MAX;
}

/** レート制限の計数用。個人情報は残さず、受付番号と IP ハッシュだけを記録する */
export async function recordPublicSubmission(
  supabase: SupabaseClient,
  action: string,
  ipHash: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const { error } = await supabase.from("audit_logs").insert({
    action,
    resource_type: "inquiry",
    payload,
    ip_address: ipHash,
    risk_level: "low",
  });
  if (error) console.error("[public-guard] audit insert failed", error.message);
}
