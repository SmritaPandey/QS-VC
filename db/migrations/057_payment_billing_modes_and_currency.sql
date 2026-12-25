-- Expand billing_period to support explicit one-time 1-month and 1-year prepaid options,
-- record exact access duration for one-time orders, and persist the customer-selected
-- currency and FX reference snapshot for transparent receipts and audit trails.
ALTER TABLE public.payment_subscriptions
    ALTER COLUMN billing_period TYPE VARCHAR(16),
    DROP CONSTRAINT IF EXISTS payment_subscriptions_billing_period_check,
    ADD CONSTRAINT payment_subscriptions_billing_period_check
        CHECK (billing_period IN ('one_month', 'monthly', 'annual', 'annual_prepaid')),
    ADD COLUMN IF NOT EXISTS duration_days SMALLINT
        CHECK (duration_days IS NULL OR duration_days IN (30, 365)),
    ADD COLUMN IF NOT EXISTS display_currency VARCHAR(3)
        CHECK (display_currency IS NULL OR display_currency = upper(display_currency)),
    ADD COLUMN IF NOT EXISTS fx_rate_to_settlement NUMERIC(18, 8)
        CHECK (fx_rate_to_settlement IS NULL OR fx_rate_to_settlement > 0),
    ADD COLUMN IF NOT EXISTS fx_rate_date DATE,
    ADD COLUMN IF NOT EXISTS selected_currency_total NUMERIC(18, 6)
        CHECK (selected_currency_total IS NULL OR selected_currency_total >= 0);

-- Index for quick order lookups across one-time providers (Razorpay, Cashfree, PayPal).
CREATE UNIQUE INDEX IF NOT EXISTS payment_subscriptions_provider_order_idx
    ON public.payment_subscriptions (provider, provider_order_id)
    WHERE provider_order_id IS NOT NULL;

-- Webhooks for one-time orders arrive without a tenant context. Expose only the
-- local order mapping for one provider-issued order identifier.
CREATE OR REPLACE FUNCTION public.qsvc_payment_order_context(p_provider TEXT, p_provider_order_id TEXT)
RETURNS TABLE (
    id UUID, tenant_id UUID, user_id UUID, plan VARCHAR, billing_period VARCHAR,
    duration_days SMALLINT, status VARCHAR, current_period_end TIMESTAMPTZ,
    currency VARCHAR, total_amount NUMERIC, replaces_subscription_id UUID,
    last_provider_payment_id TEXT
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
    SELECT s.id, s.tenant_id, s.user_id, s.plan, s.billing_period,
           s.duration_days, s.status, s.current_period_end,
           s.currency, s.total_amount, s.replaces_subscription_id,
           s.last_provider_payment_id
    FROM public.payment_subscriptions s
    WHERE s.provider = p_provider
      AND s.provider_order_id = p_provider_order_id
      AND s.billing_mode = 'one_time'
    LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.qsvc_payment_order_context(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qsvc_payment_order_context(TEXT, TEXT) TO qsvc_auth_service;
