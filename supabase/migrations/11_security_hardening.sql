-- ============================================================
-- 11 セキュリティ強化（2026-12 外部からの探索を受けての全件見直し）
-- ============================================================
-- 前提: アプリは DB を
--   ・公開サイト      … anon キーで「公開カタログ（商品・カテゴリ等）」の SELECT のみ
--   ・それ以外すべて  … サーバー側の service_role
-- で扱っている（ログインユーザーの JWT で DB を読む箇所は無い）。
-- そこで anon / authenticated に許すのは「公開カタログの SELECT」だけに絞り、
-- 個人情報・管理系テーブルと DB 関数は REST API(/rest/v1) から一切触れない状態にする。
--
-- 何度流しても同じ結果になる（冪等）。Supabase の SQL Editor で実行。
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 1. 全テーブルで RLS を必ず有効化（ポリシー無し = anon/authenticated は不可）
-- ------------------------------------------------------------
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.relname FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.relname);
  END LOOP;
END $$;

-- ------------------------------------------------------------
-- 2. テーブル権限: いったん anon / authenticated から全部はがし、
--    公開カタログの SELECT だけ戻す
-- ------------------------------------------------------------
REVOKE ALL ON ALL TABLES    IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'products', 'variants', 'product_specs', 'product_images',
    'categories', 'makers', 'announcements'
  ]
  LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT ON public.%I TO anon, authenticated', t);
    END IF;
  END LOOP;
END $$;

-- 今後作るテーブル・関数も、既定では anon / authenticated に権限を付けない
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 3. 不要で危険なポリシーを削除
-- ------------------------------------------------------------
-- 公開キーだけで見積依頼を直接 INSERT できてしまう（アプリの入力検証・
-- レート制限・ブロック判定をすべて素通り）。アプリは service_role で書くので不要。
DROP POLICY IF EXISTS public_create_inquiry       ON public.inquiries;
DROP POLICY IF EXISTS public_create_inquiry_items ON public.inquiry_items;

-- 自分の admin_users 行を無条件に UPDATE できる = editor が自分の role を
-- super_admin に書き換えられる（権限昇格）。アプリでは使っていない。
DROP POLICY IF EXISTS admin_users_self_update ON public.admin_users;

-- ------------------------------------------------------------
-- 4. DB 関数: REST API の /rpc から誰でも呼べる状態を塞ぐ
-- ------------------------------------------------------------
-- rollback_to_snapshot / cleanup_old_snapshots / create_product_snapshot は
-- SECURITY DEFINER（所有者権限で動く）かつ内部で権限チェックが無いため、
-- 公開キーだけで「商品データの巻き戻し」「バックアップ削除」が実行できた。
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

-- RLS ポリシー内で使う判定関数だけは authenticated に残す
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['current_admin_role()', 'can_approve_import()', 'can_rollback()']
  LOOP
    IF to_regprocedure('public.' || f) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', f);
    END IF;
  END LOOP;
END $$;

-- SECURITY DEFINER 関数の search_path を固定（スキーマ差し替えによる乗っ取り対策）
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosecdef
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', r.sig);
  END LOOP;
END $$;

-- ------------------------------------------------------------
-- 5. 公開フォームのレート制限用インデックス（audit_logs を IP ハッシュで数える）
-- ------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_audit_action_ip_created
  ON public.audit_logs (action, ip_address, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inquiries_email_created
  ON public.inquiries (lower(email), created_at DESC);

COMMIT;

-- ============================================================
-- 適用後の確認（結果をそのまま共有してください）
-- ============================================================
-- (a) anon / authenticated が持っているテーブル権限 → 公開カタログ7表の SELECT だけなら OK
-- SELECT grantee, table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privs
-- FROM information_schema.role_table_grants
-- WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated')
-- GROUP BY 1, 2 ORDER BY 1, 2;
--
-- (b) anon が実行できる関数 → 0 行なら OK
-- SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
-- WHERE n.nspname = 'public' AND has_function_privilege('anon', p.oid, 'EXECUTE');
--
-- (c) RLS が無効のテーブル → 0 行なら OK
-- SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
-- WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity;
--
-- (d) Storage のポリシー（anon に INSERT/UPDATE/DELETE が無いこと）
-- SELECT policyname, cmd, roles FROM pg_policies WHERE schemaname = 'storage';
-- SELECT id, public FROM storage.buckets;
