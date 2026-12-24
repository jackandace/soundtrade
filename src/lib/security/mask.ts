// 個人情報の表示用マスキング（「モザイク」）。
// 一覧画面や閲覧権限の低いロールでは常にこれを通して表示する。
// 例:
//   maskEmail("taro.yamada@example.co.jp") → "ta*********@e******.co.jp"
//   maskPhone("090-1234-5678")             → "090-****-5678"
//   maskName("山田 太郎")                   → "山＊＊＊"

function stars(n: number, ch = "*"): string {
  return ch.repeat(Math.max(1, n));
}

export function maskEmail(email: string | null | undefined): string {
  if (!email) return "—";
  const at = email.indexOf("@");
  if (at <= 0) return stars(email.length);
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const keepLocal = local.length <= 2 ? 1 : 2;
  const maskedLocal = local.slice(0, keepLocal) + stars(local.length - keepLocal);

  // ドメインは先頭1文字と公開サフィックス（最後の1〜2ラベル）だけ残す
  const labels = domain.split(".");
  const suffixCount = labels.length >= 3 && (labels.at(-2) ?? "").length <= 3 ? 2 : 1;
  const suffix = labels.slice(-suffixCount).join(".");
  const head = labels.slice(0, -suffixCount).join(".");
  const maskedHead = head ? head.slice(0, 1) + stars(head.length - 1) : "";
  return `${maskedLocal}@${maskedHead}${maskedHead ? "." : ""}${suffix}`;
}

export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return "—";
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 7) return stars(phone.length);
  // 先頭3桁と末尾4桁以外の数字を伏せる（区切り文字は残す）
  let seen = 0;
  return phone.replace(/\d/g, (d) => {
    seen++;
    return seen <= 3 || seen > digits.length - 4 ? d : "*";
  });
}

export function maskName(name: string | null | undefined): string {
  if (!name) return "—";
  const chars = Array.from(name.replace(/\s+/g, ""));
  if (chars.length === 0) return "—";
  return chars[0] + stars(Math.min(Math.max(chars.length - 1, 2), 4), "＊");
}

/** 個人情報をそのまま見せてよいロールか（それ以外は詳細画面でもマスク） */
export function canViewPii(role: string): boolean {
  return role === "super_admin" || role === "admin";
}
