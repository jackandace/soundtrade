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

export type SubmitContactArgs = {
  companyName: string;
  contactName: string;
  email: string;
  phone: string;
  productName: string;
  quantity: string;
  message: string;
};

export type SubmitContactResult =
  | { ok: true; inquiryNumber: string; mailSent: boolean }
  | { ok: false; error: string };

// 見積依頼と同じ枠でレート制限する（どちらのフォームでも合計で数える）
const ACTION = "public.inquiry_submit";

export async function submitContact(
  args: SubmitContactArgs,
): Promise<SubmitContactResult> {
  const companyName = cleanText(args?.companyName, LIMITS.companyName);
  const contactName = cleanText(args?.contactName, LIMITS.contactName);
  const email = cleanText(args?.email, LIMITS.email).toLowerCase();
  const phone = cleanText(args?.phone, LIMITS.phone);
  const productName = cleanText(args?.productName, LIMITS.productName) || "（商品名未記入）";
  const message = cleanText(args?.message, LIMITS.message, { multiline: true });

  if (!companyName || !contactName || !email || !phone || !message) {
    return { ok: false, error: "必須項目が未入力です" };
  }
  if (!isValidEmail(email)) {
    return { ok: false, error: "メールアドレスの形式が正しくありません" };
  }
  if (!isValidPhone(phone)) {
    return { ok: false, error: "電話番号の形式が正しくありません" };
  }

  // 希望数量は任意。空なら 1 扱い。
  let quantity = 1;
  const rawQty = cleanText(args?.quantity, 20);
  if (rawQty !== "") {
    const n = Number(rawQty.replace(/,/g, ""));
    if (Number.isFinite(n) && n >= 1) quantity = Math.min(Math.floor(n), LIMITS.quantity);
  }

  try {
    const supabase = createAdminClient();
    const ipHash = clientIpHash();

    if (await isRateLimited(supabase, ACTION, ipHash, email)) {
      return { ok: false, error: RATE_LIMIT_ERROR };
    }

    // ブロック中の顧客 / ドメインは記録だけして通知しない（見積依頼と同じ扱い）
    const domain = email.split("@")[1] ?? "";
    const [{ data: customer }, { data: blockedDomain }] = await Promise.all([
      supabase.from("customers").select("id, is_blocked").eq("email", email).maybeSingle(),
      supabase.from("blocked_domains").select("id").eq("domain", domain).maybeSingle(),
    ]);
    const isBlocked = customer?.is_blocked === true || Boolean(blockedDomain);

    const { data: numberData, error: numErr } = await supabase.rpc(
      "generate_inquiry_number",
    );
    if (numErr || !numberData) {
      console.error("[contact] number failed", numErr?.message);
      return { ok: false, error: GENERIC_ERROR };
    }
    const inquiryNumber = String(numberData);

    // 掲載外商品の問合せであることが分かるよう message に印を付けて保存
    const decoratedMessage = `【掲載外商品のお問い合わせ】\n${message}`;

    const { data: inquiry, error: insErr } = await supabase
      .from("inquiries")
      .insert({
        inquiry_number: inquiryNumber,
        customer_id: customer?.id ?? null,
        company_name: companyName,
        contact_name: contactName,
        email,
        phone,
        desired_delivery: "未定 / 相談したい",
        message: decoratedMessage,
        status: isBlocked ? "archived" : "new",
      })
      .select("id, inquiry_number")
      .single();

    if (insErr || !inquiry) {
      console.error("[contact] insert failed", insErr?.message);
      return { ok: false, error: GENERIC_ERROR };
    }

    // 商品明細は自由記述 1 件（product_handle は null）
    const { error: itemErr } = await supabase.from("inquiry_items").insert({
      inquiry_id: inquiry.id,
      product_name: productName,
      product_handle: null,
      quantity,
    });
    if (itemErr) {
      console.error("[contact] item insert failed", itemErr.message);
      return { ok: false, error: GENERIC_ERROR };
    }

    await recordPublicSubmission(supabase, ACTION, ipHash, {
      inquiry_number: inquiry.inquiry_number,
      blocked: isBlocked,
      kind: "contact",
    });

    if (isBlocked) {
      return { ok: true, inquiryNumber: inquiry.inquiry_number, mailSent: true };
    }

    const summary = {
      inquiryNumber: inquiry.inquiry_number,
      companyName,
      contactName,
      email,
      phone,
      desiredDelivery: "未定 / 相談したい",
      message: decoratedMessage,
      items: [{ handle: "—", productName, quantity }],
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
    console.error("[contact] unexpected", (e as Error).message);
    return { ok: false, error: GENERIC_ERROR };
  }
}
