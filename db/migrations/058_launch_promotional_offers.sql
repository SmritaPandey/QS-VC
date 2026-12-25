-- Time-boxed promotional offers stored in PostgreSQL so they can be audited,
-- adjusted without redeploying, and automatically deleted when expired.
CREATE TABLE IF NOT EXISTS public.promotional_offers (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    discount_percent SMALLINT NOT NULL CHECK (discount_percent BETWEEN 1 AND 90),
    first_time_only BOOLEAN NOT NULL DEFAULT FALSE,
    applies_to_plans TEXT[] NOT NULL DEFAULT ARRAY['basic', 'starter', 'pro', 'business'],
    applies_to_billing TEXT[] NOT NULL DEFAULT ARRAY['one_month', 'monthly', 'annual', 'annual_prepaid'],
    intro_cycles SMALLINT CHECK (intro_cycles IS NULL OR intro_cycles BETWEEN 1 AND 12),
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (ends_at > starts_at)
);

ALTER TABLE public.promotional_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promotional_offers FORCE ROW LEVEL SECURITY;
CREATE POLICY promotional_offers_read_auth ON public.promotional_offers
    FOR SELECT TO qsvc_auth_service USING (true);
CREATE POLICY promotional_offers_delete_expired_migration ON public.promotional_offers
    FOR DELETE TO CURRENT_USER USING (ends_at <= NOW());
GRANT SELECT ON public.promotional_offers TO qsvc_auth_service;

-- Track the exact applied offer snapshot on each checkout row for receipts and audit.
-- Historical snapshots remain intact even after the expired offer row is purged.
ALTER TABLE public.payment_subscriptions
    ADD COLUMN IF NOT EXISTS applied_offer_id TEXT,
    ADD COLUMN IF NOT EXISTS applied_offer_label TEXT,
    ADD COLUMN IF NOT EXISTS applied_discount_percent SMALLINT
        CHECK (applied_discount_percent IS NULL OR applied_discount_percent BETWEEN 1 AND 90);

-- Seed QS-VC Launch Offer (Dec 2026 till April 2027: active through 2027-03-31 23:59:59 IST).
-- Automatically purged from public.promotional_offers once NOW() >= ends_at.
INSERT INTO public.promotional_offers (
    id, label, discount_percent, first_time_only,
    applies_to_plans, applies_to_billing, intro_cycles,
    starts_at, ends_at, is_active
) VALUES
(
    'qsvc-launch-2026-2027',
    'QS-VC Launch Offer — 10% off',
    10,
    FALSE,
    ARRAY['basic', 'starter', 'pro', 'business'],
    ARRAY['one_month', 'monthly', 'annual', 'annual_prepaid'],
    3,
    '2026-12-01T00:00:00+05:30',
    '2027-04-01T00:00:00+05:30',
    TRUE
),
(
    'qsvc-first-month-20-launch',
    'First-time 1-month offer — 20% off',
    20,
    TRUE,
    ARRAY['basic', 'starter', 'pro', 'business'],
    ARRAY['one_month'],
    1,
    '2026-12-01T00:00:00+05:30',
    '2027-04-01T00:00:00+05:30',
    TRUE
)
ON CONFLICT (id) DO NOTHING;

-- Returns only currently valid offers (never serves expired offers even before cleanup runs).
CREATE OR REPLACE FUNCTION public.qsvc_active_promotional_offers()
RETURNS TABLE (
    id TEXT,
    label TEXT,
    discount_percent SMALLINT,
    first_time_only BOOLEAN,
    applies_to_plans TEXT[],
    applies_to_billing TEXT[],
    intro_cycles SMALLINT,
    starts_at TIMESTAMPTZ,
    ends_at TIMESTAMPTZ
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
    SELECT o.id, o.label, o.discount_percent, o.first_time_only,
           o.applies_to_plans, o.applies_to_billing, o.intro_cycles,
           o.starts_at, o.ends_at
    FROM public.promotional_offers o
    WHERE o.is_active = TRUE
      AND o.starts_at <= NOW()
      AND o.ends_at > NOW()
    ORDER BY o.discount_percent DESC, o.first_time_only DESC, o.id ASC
$$;
REVOKE ALL ON FUNCTION public.qsvc_active_promotional_offers() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qsvc_active_promotional_offers() TO qsvc_auth_service;

-- Permanently deletes expired promotional offers from the database.
CREATE OR REPLACE FUNCTION public.qsvc_purge_expired_promotional_offers()
RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
    deleted_count INTEGER;
BEGIN
    DELETE FROM public.promotional_offers
    WHERE ends_at <= NOW();
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$;
REVOKE ALL ON FUNCTION public.qsvc_purge_expired_promotional_offers() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qsvc_purge_expired_promotional_offers() TO qsvc_auth_service;
