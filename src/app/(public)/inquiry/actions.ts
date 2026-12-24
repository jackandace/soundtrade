"use server";

import { createAdminClient } from "@/lib/supabase/server";
import {
  sendInquiryConfirmation,
  sendInquiryNotification,
} from "@/lib/email/inquiry";
import { getAdminEmails } from "@/lib/email/client";
import {
  GENERIC_ERROR,
  LIMITS,
  RATE_LIMIT_ERROR,
  cleanText,
  clientIpHash,
  isRateLimited,
  isValidEmail,
  isValidPhone,
  recordPublicSubmission,
} from "@/lib/security/public-guard";

export type SubmitInquiryArgs = {
  companyName: string;
  contactName: string;
  email: string;
  phone: string;
  desiredDelivery: string;
  message: string;
  items: Array<{ handle: string; productName: string; quantity: number }>;
};

export type SubmitInquiryResult =
  | { ok: true; inquiryNumber: string; mailSent: boolean }
  | { ok: false; error: string };

const ACTION = "public.inquiry_submit";

export async function submitInquiry(
  args: SubmitInquiryArgs,
): Promise<SubmitInquiryResult> {
  // ---- 入力の正規化・検証（Server Action は誰でも直接 POST できる前提で扱う） ----
  const companyName = cleanText(args?.companyName, LIMITS.companyName);
  const contactName = cleanText(args?.contactName, LIMITS.contactName);
  const email = cleanText(args?.email, LIMITS.email).toLowerCase();
  const phone = cleanText(args?.phone, LIMITS.phone);
  const desiredDelivery = cleanText(args?.desiredDelivery, LIMITS.desiredDelivery);
  const message = cleanText(args?.message, LIMITS.message, { multiline: true });
  const rawItems = Array.isArray(args?.items) ? args.items : [];

  if (rawItems.length === 0) {
    return { ok: false, error: "カートが空です" };
  }
  if (rawItems.length > LIMITS.items) {
    return { ok: false, error: `一度に依頼できるのは ${LIMITS.items} 商品までです` };
  }
  if (!companyName || !contactName || !email || !phone) {
    return { ok: false, error: "必須項目が未入力です" };
  }
  if (!isValidEmail(email)) {
    return { ok: false, error: "メールアドレスの形式が正しくありません" };
  }
  if (!isValidPhone(phone)) {
    return { ok: false, error: "電話番号の形式が正しくありません" };
  }

  // 同じ商品をまとめ、数量を 1〜上限に丸める
  const qtyByHandle = new Map<string, number>();
  for (const it of rawItems) {
    const handle = cleanText(it?.handle, 200);
    const q = Math.floor(Number(it?.quantity));
    if (!handle || !Number.isFinite(q) || q < 1) continue;
    qtyByHandle.set(handle, Math.min((qtyByHandle.get(handle) ?? 0) + q, LIMITS.quantity));
  }
  if (qtyByHandle.size === 0) {
    return { ok: false, error: "依頼する商品が正しくありません" };
  }

  try {
    const supabase = createAdminClient();
    const ipHash = clientIpHash();

    if (await isRateLimited(supabase, ACTION, ipHash, email)) {
      return { ok: false, error: RATE_LIMIT_ERROR };
    }

    // 商品名はクライアントの申告ではなく DB の公開中商品から引く
    // （任意の文言をメールに載せて送らせる悪用を防ぐ）
    const { data: products } = await supabase
      .from("products")
      .select("handle, product_name")
      .in("handle", Array.from(qtyByHandle.keys()))
      .eq("status", "active");
    const items = (products ?? []).map((p) => ({
      handle: p.handle as string,
      productName: p.product_name as string,
      quantity: qtyByHandle.get(p.handle as string) ?? 1,
    }));
    if (items.length === 0) {
      return { ok: false, error: "依頼する商品が見つかりません。カートの内容をご確認ください" };
    }

    // ---- 顧客の名寄せ（メール単位）＋ブロック判定 ----
    // 公開フォームからは既存顧客の登録情報（会社名・氏名・電話）を上書きしない。
    // 他人のメールアドレスを使って顧客マスタを書き換えられるのを防ぐため、件数と日時だけ更新。
    const domain = email.split("@")[1] ?? "";
    const nowIso = new Date().toISOString();
    let customerId: string | null = null;
    let isBlocked = false;

    const { data: existingCustomer } = await supabase
      .from("customers")
      .select("id, is_blocked, inquiry_count")
      .eq("email", email)
      .maybeSingle();

    if (existingCustomer) {
      customerId = existingCustomer.id;
      isBlocked = existingCustomer.is_blocked === true;
      await supabase
        .from("customers")
        .update({
          inquiry_count: (existingCustomer.inquiry_count ?? 0) + 1,
          last_inquiry_at: nowIso,
          updated_at: nowIso,
        })
        .eq("id", existingCustomer.id);
    } else {
      const { data: createdCustomer } = await supabase
        .from("customers")
        .insert({
          email,
          company_name: companyName,
          contact_name: contactName,
          phone,
          inquiry_count: 1,
          last_inquiry_at: nowIso,
        })
        .select("id")
        .single();
      customerId = createdCustomer?.id ?? null;
    }

    if (!isBlocked && domain) {
      const { data: bd } = await supabase
        .from("blocked_domains")
        .select("id")
        .eq("domain", domain)
        .maybeSingle();
      if (bd) isBlocked = true;
    }

    const { data: numberData, error: numErr } = await supabase.rpc(
      "generate_inquiry_number",
    );
    if (numErr || !numberData) {
      console.error("[inquiry] number failed", numErr?.message);
      return { ok: false, error: GENERIC_ERROR };
    }
    const inquiryNumber = String(numberData);

    const { data: inquiry, error: insErr } = await supabase
      .from("inquiries")
      .insert({
        inquiry_number: inquiryNumber,
        customer_id: customerId,
        company_name: companyName,
        contact_name: contactName,
        email,
        phone,
        desired_delivery: desiredDelivery || null,
        message: message || null,
        status: isBlocked ? "archived" : "new",
      })
      .select("id, inquiry_number")
      .single();

    if (insErr || !inquiry) {
      console.error("[inquiry] insert failed", insErr?.message);
      return { ok: false, error: GENERIC_ERROR };
    }

    const { error: itemsErr } = await supabase.from("inquiry_items").insert(
      items.map((item) => ({
        inquiry_id: inquiry.id,
        product_name: item.productName,
        product_handle: item.handle,
        quantity: item.quantity,
      })),
    );
    if (itemsErr) {
      console.error("[inquiry] items insert failed", itemsErr.message);
      return { ok: false, error: GENERIC_ERROR };
    }

    await recordPublicSubmission(supabase, ACTION, ipHash, {
      inquiry_number: inquiry.inquiry_number,
      blocked: isBlocked,
    });

    // ブロック対象はメールを送らない（記録は archived で残す・送信者には気付かせない）
    if (isBlocked) {
      return { ok: true, inquiryNumber: inquiry.inquiry_number, mailSent: true };
    }

    const summary = {
      inquiryNumber: inquiry.inquiry_number,
      companyName,
      contactName,
      email,
      phone,
      desiredDelivery,
      message,
      items,
    };

    const adminEmails = await getAdminEmails(async () => {
      const { data } = await supabase
        .from("admin_users")
        .select("email")
        .in("role", ["super_admin", "admin"])
        .eq("is_active", true);
      return (data ?? [])
        .map((r) => r.email)
        .filter((e): e is string => typeof e === "string" && e.length > 0);
    });

    const [confirm, notify] = await Promise.all([
      sendInquiryConfirmation(summary),
      sendInquiryNotification(summary, adminEmails),
    ]);

    return {
      ok: true,
      inquiryNumber: inquiry.inquiry_number,
      mailSent: confirm.ok || notify.ok,
    };
  } catch (e) {
    console.error("[inquiry] unexpected", (e as Error).message);
    return { ok: false, error: GENERIC_ERROR };
  }
}
