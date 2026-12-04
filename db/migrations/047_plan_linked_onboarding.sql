-- Migration 047: Plan-linked workspace onboarding, pending-owner Business teams,
-- unified claim flows, and admin plan assignment with RLS preservation.

-- 1. Allow business_plus in users.subscription_plan for synchronized team owners.
ALTER TABLE public.users
    DROP CONSTRAINT IF EXISTS users_subscription_plan_check,
    ADD CONSTRAINT users_subscription_plan_check CHECK (
        subscription_plan IS NULL OR subscription_plan IN (
            'basic', 'starter', 'pro', 'business', 'business_plus', 'enterprise',
            'basic_trial', 'starter_trial', 'pro_trial', 'business_trial'
        )
    );

-- 2. Evolve business_workspaces so teams can be pre-provisioned for unregistered
--    owners (pending_owner_email) AND linked directly to billing/checkout records.
ALTER TABLE public.business_workspaces
    ALTER COLUMN owner_user_id DROP NOT NULL;

ALTER TABLE public.business_workspaces
    ADD COLUMN IF NOT EXISTS pending_owner_email text,
    ADD COLUMN IF NOT EXISTS payment_subscription_id uuid REFERENCES public.payment_subscriptions(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS billing_source text NOT NULL DEFAULT 'manual',
    ADD COLUMN IF NOT EXISTS plan_expires_at timestamptz;

ALTER TABLE public.business_workspaces
    DROP CONSTRAINT IF EXISTS business_workspaces_billing_source_check,
    ADD CONSTRAINT business_workspaces_billing_source_check
        CHECK (billing_source IN ('manual', 'checkout', 'admin'));

ALTER TABLE public.business_workspaces
    DROP CONSTRAINT IF EXISTS business_workspaces_owner_or_pending_check,
    ADD CONSTRAINT business_workspaces_owner_or_pending_check
        CHECK (owner_user_id IS NOT NULL OR NULLIF(btrim(COALESCE(pending_owner_email, '')), '') IS NOT NULL);

CREATE UNIQUE INDEX IF NOT EXISTS idx_business_workspaces_pending_owner_email
    ON public.business_workspaces (lower(pending_owner_email))
    WHERE pending_owner_email IS NOT NULL;

-- Expand business_workspace_invitations role check to allow owner invites.
DO $$
DECLARE
    con text;
BEGIN
    SELECT c.conname INTO con
    FROM pg_constraint c
    WHERE c.conrelid = 'public.business_workspace_invitations'::regclass
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%role%';
    IF con IS NOT NULL THEN
        EXECUTE format('ALTER TABLE public.business_workspace_invitations DROP CONSTRAINT %I', con);
    END IF;
END $$;

ALTER TABLE public.business_workspace_invitations
    ADD CONSTRAINT business_workspace_invitations_role_check
        CHECK (role IN ('owner', 'admin', 'manager', 'member'));

-- 3. Track provenance & primary owner contact on enterprise_workspaces.
ALTER TABLE public.enterprise_workspaces
    ADD COLUMN IF NOT EXISTS billing_source text NOT NULL DEFAULT 'manual',
    ADD COLUMN IF NOT EXISTS payment_subscription_id uuid REFERENCES public.payment_subscriptions(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS primary_owner_email text;

ALTER TABLE public.enterprise_workspaces
    DROP CONSTRAINT IF EXISTS enterprise_workspaces_billing_source_check,
    ADD CONSTRAINT enterprise_workspaces_billing_source_check
        CHECK (billing_source IN ('manual', 'checkout', 'admin'));

-- 4. Update platform directory & listing SECURITY DEFINER helpers.
DROP FUNCTION IF EXISTS public.qsvc_platform_list_enterprises();
CREATE FUNCTION public.qsvc_platform_list_enterprises()
RETURNS TABLE (
    tenant_id uuid,
    slug text,
    name text,
    is_active boolean,
    deployment_mode text,
    plan text,
    seat_limit integer,
    data_residency_region text,
    counterpart_origin text,
    license_expires_at timestamptz,
    agent_version text,
    last_heartbeat_at timestamptz,
    feature_flags jsonb,
    policies jsonb,
    active_members bigint,
    total_members bigint,
    admin_count bigint,
    created_at timestamptz,
    billing_source text,
    primary_owner_email text,
    pending_invitations bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT
        t.id AS tenant_id,
        t.slug::text,
        t.name::text,
        t.is_active,
        ew.deployment_mode,
        ew.plan,
        ew.seat_limit,
        ew.data_residency_region,
        ew.counterpart_origin,
        ew.license_expires_at,
        ew.agent_version,
        ew.last_heartbeat_at,
        ew.feature_flags,
        ew.policies,
        count(DISTINCT u.id) FILTER (WHERE u.is_active AND u.enterprise_workspace_role IS NOT NULL) AS active_members,
        count(DISTINCT u.id) FILTER (WHERE u.enterprise_workspace_role IS NOT NULL) AS total_members,
        count(DISTINCT u.id) FILTER (WHERE u.is_active AND u.enterprise_workspace_role IN ('owner', 'admin')) AS admin_count,
        t.created_at,
        ew.billing_source,
        ew.primary_owner_email,
        count(DISTINCT ewi.id) FILTER (WHERE ewi.accepted_at IS NULL AND ewi.expires_at > NOW()) AS pending_invitations
    FROM public.tenants t
    JOIN public.enterprise_workspaces ew ON ew.tenant_id = t.id
    LEFT JOIN public.users u ON u.tenant_id = t.id
    LEFT JOIN public.enterprise_workspace_invitations ewi ON ewi.tenant_id = t.id
    GROUP BY t.id, t.slug, t.name, t.is_active, ew.deployment_mode, ew.plan, ew.seat_limit,
             ew.data_residency_region, ew.counterpart_origin, ew.license_expires_at,
             ew.agent_version, ew.last_heartbeat_at, ew.feature_flags, ew.policies, t.created_at,
             ew.billing_source, ew.primary_owner_email
    ORDER BY t.created_at DESC;
$$;

DROP FUNCTION IF EXISTS public.qsvc_platform_list_business_workspaces();
CREATE FUNCTION public.qsvc_platform_list_business_workspaces()
RETURNS TABLE (
    id uuid,
    tenant_id uuid,
    owner_user_id uuid,
    owner_email text,
    owner_name text,
    name text,
    plan text,
    seat_limit integer,
    is_active boolean,
    active_members bigint,
    total_members bigint,
    pending_invitations bigint,
    created_at timestamptz,
    owner_pending boolean,
    pending_owner_email text,
    billing_source text,
    payment_subscription_id uuid,
    plan_expires_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT
        bw.id,
        bw.tenant_id,
        bw.owner_user_id,
        COALESCE(owner.email, bw.pending_owner_email)::text AS owner_email,
        COALESCE(owner.display_name, bw.pending_owner_email)::text AS owner_name,
        bw.name,
        bw.plan,
        bw.seat_limit,
        bw.is_active,
        count(DISTINCT bm.user_id) FILTER (WHERE bm.status = 'active') AS active_members,
        count(DISTINCT bm.user_id) AS total_members,
        count(DISTINCT bi.id) FILTER (WHERE bi.accepted_at IS NULL AND bi.expires_at > NOW()) AS pending_invitations,
        bw.created_at,
        (bw.owner_user_id IS NULL) AS owner_pending,
        bw.pending_owner_email,
        bw.billing_source,
        bw.payment_subscription_id,
        bw.plan_expires_at
    FROM public.business_workspaces bw
    LEFT JOIN public.users owner ON owner.id = bw.owner_user_id
    LEFT JOIN public.business_workspace_members bm ON bm.workspace_id = bw.id
    LEFT JOIN public.business_workspace_invitations bi ON bi.workspace_id = bw.id
    GROUP BY bw.id, bw.tenant_id, bw.owner_user_id, owner.email, owner.display_name,
             bw.pending_owner_email, bw.name, bw.plan, bw.seat_limit, bw.is_active,
             bw.created_at, bw.billing_source, bw.payment_subscription_id, bw.plan_expires_at
    ORDER BY bw.created_at DESC;
$$;

CREATE OR REPLACE FUNCTION public.qsvc_platform_admin_user_directory(
    p_limit INTEGER,
    p_offset INTEGER,
    p_search TEXT,
    p_plan TEXT,
    p_role TEXT
)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    WITH enriched AS (
        SELECT
            u.id,
            u.email,
            u.display_name,
            u.phone_number,
            u.tenant_id,
            t.name AS tenant_name,
            u.enterprise_workspace_role,
            u.enterprise_status,
            bw.id AS business_workspace_id,
            bw.name AS business_workspace_name,
            bwm.role AS business_workspace_role,
            CASE WHEN u.role = 'admin' THEN 'admin'
                 WHEN u.role = 'guest' THEN 'guest'
                 ELSE 'user' END AS role,
            CASE
                WHEN u.role = 'admin' THEN 'admin'
                WHEN u.subscription_plan IN ('basic_trial', 'starter_trial', 'pro_trial', 'business_trial') AND u.trial_ends_at <= now() THEN 'trial_expired'
                WHEN u.subscription_plan IN ('basic_trial', 'starter_trial', 'pro_trial', 'business_trial') THEN u.subscription_plan
                WHEN u.subscription_plan IN ('basic', 'starter', 'pro', 'business', 'business_plus') AND u.subscription_expires_at <= now() THEN 'paid_expired'
                WHEN u.subscription_plan = 'business_plus' THEN 'business'
                WHEN u.subscription_plan IN ('basic', 'starter', 'pro', 'business') THEN u.subscription_plan
                WHEN u.subscription_plan = 'enterprise' OR lower(t.plan) = 'enterprise' THEN 'enterprise'
                WHEN bw.id IS NOT NULL AND bw.is_active THEN
                    CASE WHEN bw.plan = 'business_plus' THEN 'business' ELSE bw.plan END
                WHEN lower(t.plan) IN ('basic', 'starter', 'pro', 'business') THEN lower(t.plan)
                ELSE 'guest'
            END AS plan,
            CASE
                WHEN u.role = 'admin' THEN 'administrator'
                WHEN u.subscription_plan IN ('basic_trial', 'starter_trial', 'pro_trial', 'business_trial') AND u.trial_ends_at <= now() THEN 'trial_expired'
                WHEN u.subscription_plan IN ('basic_trial', 'starter_trial', 'pro_trial', 'business_trial') THEN 'trial_active'
                WHEN u.subscription_plan IN ('basic', 'starter', 'pro', 'business', 'business_plus') AND u.subscription_expires_at <= now() THEN 'paid_expired'
                WHEN u.subscription_plan IN ('basic', 'starter', 'pro', 'business', 'business_plus') THEN 'paid_active'
                WHEN u.subscription_plan = 'enterprise' OR lower(t.plan) = 'enterprise' THEN COALESCE(u.enterprise_status, 'enterprise_pending')
                WHEN bw.id IS NOT NULL AND bw.is_active THEN 'team_member'
                ELSE 'free'
            END AS plan_status,
            CASE
                WHEN billing.provider IS NOT NULL THEN 'checkout'
                WHEN bw.id IS NOT NULL AND bw.billing_source = 'checkout' THEN 'checkout'
                WHEN bw.id IS NOT NULL AND u.subscription_plan IS NULL THEN 'workspace_team'
                WHEN u.subscription_plan IS NOT NULL THEN 'admin_assigned'
                ELSE 'free'
            END AS plan_source,
            u.is_active,
            u.created_at,
            u.last_login_at,
            (SELECT count(*) FROM public.meetings m WHERE m.host_id = u.id) AS meeting_count,
            billing.provider AS billing_provider,
            billing.status AS billing_status,
            COALESCE(billing.current_period_end, u.subscription_expires_at, bw.plan_expires_at) AS subscription_ends_at,
            billing.total_amount AS billing_amount,
            billing.currency AS billing_currency
        FROM public.users u
        JOIN public.tenants t ON t.id = u.tenant_id
        LEFT JOIN public.business_workspace_members bwm ON bwm.user_id = u.id AND bwm.status = 'active'
        LEFT JOIN public.business_workspaces bw ON bw.id = bwm.workspace_id
        LEFT JOIN LATERAL (
            SELECT ps.provider, ps.status, ps.current_period_end, ps.total_amount, ps.currency
            FROM public.payment_subscriptions ps
            WHERE ps.tenant_id = u.tenant_id AND ps.user_id = u.id
            ORDER BY ps.created_at DESC
            LIMIT 1
        ) billing ON true
    ),
    filtered AS (
        SELECT * FROM enriched e
        WHERE (NULLIF(p_search, '') IS NULL OR e.email ILIKE '%' || p_search || '%' OR e.display_name ILIKE '%' || p_search || '%' OR COALESCE(e.phone_number, '') ILIKE '%' || p_search || '%')
          AND (p_plan IS NULL OR e.plan = p_plan)
          AND (p_role IS NULL OR e.role = p_role)
    ),
    plan_counts AS (
        SELECT plan, count(*)::BIGINT AS count FROM enriched GROUP BY plan
    )
    SELECT jsonb_build_object(
        'totalUsers', (SELECT count(*)::BIGINT FROM enriched),
        'total', (SELECT count(*)::BIGINT FROM filtered),
        'planCounts', COALESCE((SELECT jsonb_object_agg(plan, count) FROM plan_counts), '{}'::JSONB),
        'users', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'id', page.id,
                'email', page.email,
                'displayName', page.display_name,
                'phoneNumber', page.phone_number,
                'tenantId', page.tenant_id,
                'tenantName', page.tenant_name,
                'enterpriseRole', page.enterprise_workspace_role,
                'enterpriseStatus', page.enterprise_status,
                'businessWorkspaceId', page.business_workspace_id,
                'businessWorkspaceName', page.business_workspace_name,
                'businessWorkspaceRole', page.business_workspace_role,
                'role', page.role,
                'plan', page.plan,
                'planStatus', page.plan_status,
                'planSource', page.plan_source,
                'billingProvider', page.billing_provider,
                'billingStatus', page.billing_status,
                'subscriptionEndsAt', page.subscription_ends_at,
                'billingAmount', page.billing_amount::TEXT,
                'billingCurrency', page.billing_currency,
                'createdAt', page.created_at,
                'lastLogin', page.last_login_at,
                'meetingCount', page.meeting_count,
                'status', CASE WHEN page.is_active THEN 'active' ELSE 'suspended' END
            ) ORDER BY page.created_at DESC)
            FROM (
                SELECT * FROM filtered
                ORDER BY created_at DESC
                LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 100))
                OFFSET GREATEST(COALESCE(p_offset, 0), 0)
            ) page
        ), '[]'::JSONB)
    )
$$;

-- 5. Cross-tenant membership & pending-invite discovery under FORCE RLS.
CREATE OR REPLACE FUNCTION public.qsvc_user_business_membership(p_user_id uuid)
RETURNS TABLE (
    workspace_id uuid,
    tenant_id uuid,
    workspace_name text,
    plan text,
    seat_limit integer,
    role text,
    status text,
    department text,
    billing_source text,
    plan_expires_at timestamptz,
    is_active boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT
        bw.id AS workspace_id,
        bw.tenant_id,
        bw.name AS workspace_name,
        bw.plan,
        bw.seat_limit,
        bm.role,
        bm.status,
        bm.department,
        bw.billing_source,
        bw.plan_expires_at,
        bw.is_active
    FROM public.business_workspace_members bm
    JOIN public.business_workspaces bw ON bw.id = bm.workspace_id
    WHERE bm.user_id = p_user_id
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.qsvc_pending_workspace_invitations_for_email(p_email text)
RETURNS TABLE (
    kind text,
    invitation_id uuid,
    tenant_id uuid,
    workspace_id uuid,
    workspace_name text,
    tenant_slug text,
    plan text,
    role text,
    department text,
    deployment_mode text,
    expires_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT * FROM (
        SELECT
            'enterprise'::text AS kind,
            ewi.id AS invitation_id,
            ewi.tenant_id,
            NULL::uuid AS workspace_id,
            t.name::text AS workspace_name,
            t.slug::text AS tenant_slug,
            ew.plan::text AS plan,
            ewi.role::text AS role,
            ewi.department::text AS department,
            ew.deployment_mode::text AS deployment_mode,
            ewi.expires_at
        FROM public.enterprise_workspace_invitations ewi
        JOIN public.tenants t ON t.id = ewi.tenant_id
        LEFT JOIN public.enterprise_workspaces ew ON ew.tenant_id = ewi.tenant_id
        WHERE lower(ewi.email) = lower(btrim(p_email))
          AND ewi.accepted_at IS NULL
          AND ewi.expires_at > NOW()
          AND t.is_active = true

        UNION ALL

        SELECT
            'business'::text AS kind,
            bwi.id AS invitation_id,
            bwi.tenant_id,
            bwi.workspace_id,
            bw.name::text AS workspace_name,
            NULL::text AS tenant_slug,
            bw.plan::text AS plan,
            bwi.role::text AS role,
            bwi.department::text AS department,
            'cloud'::text AS deployment_mode,
            bwi.expires_at
        FROM public.business_workspace_invitations bwi
        JOIN public.business_workspaces bw ON bw.id = bwi.workspace_id
        WHERE lower(bwi.email) = lower(btrim(p_email))
          AND bwi.accepted_at IS NULL
          AND bwi.expires_at > NOW()
          AND bw.is_active = true
    ) combined
    ORDER BY expires_at ASC;
$$;

-- 6. Atomic SECURITY DEFINER claim functions (email or token) respecting seats & RLS.
CREATE OR REPLACE FUNCTION public.qsvc_claim_business_invitation(
    p_user_id uuid,
    p_email text,
    p_invitation_id uuid DEFAULT NULL,
    p_token_hash text DEFAULT NULL
)
RETURNS TABLE (
    status text,
    workspace_id uuid,
    tenant_id uuid,
    workspace_name text,
    plan text,
    role text
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    inv RECORD;
    ws RECORD;
    existing_ws uuid;
    active_count integer;
BEGIN
    SELECT bwi.id, bwi.workspace_id, bwi.tenant_id, bwi.email, bwi.role, bwi.department, bwi.invited_by
    INTO inv
    FROM public.business_workspace_invitations bwi
    WHERE bwi.accepted_at IS NULL
      AND bwi.expires_at > NOW()
      AND lower(bwi.email) = lower(btrim(p_email))
      AND (p_token_hash IS NULL OR bwi.token_hash = p_token_hash)
      AND (p_invitation_id IS NULL OR bwi.id = p_invitation_id)
    ORDER BY bwi.created_at DESC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text;
        RETURN;
    END IF;

    SELECT * INTO ws FROM public.business_workspaces bw WHERE bw.id = inv.workspace_id FOR UPDATE;
    IF NOT FOUND OR NOT ws.is_active THEN
        RETURN QUERY SELECT 'inactive'::text, inv.workspace_id, inv.tenant_id, NULL::text, NULL::text, NULL::text;
        RETURN;
    END IF;

    SELECT bm.workspace_id INTO existing_ws
    FROM public.business_workspace_members bm
    WHERE bm.user_id = p_user_id
    LIMIT 1;
    IF existing_ws IS NOT NULL AND existing_ws <> ws.id THEN
        RETURN QUERY SELECT 'conflict_other_workspace'::text, existing_ws, ws.tenant_id, ws.name, ws.plan, inv.role;
        RETURN;
    END IF;

    IF inv.role <> 'owner' THEN
        SELECT count(*)::integer INTO active_count
        FROM public.business_workspace_members bm
        WHERE bm.workspace_id = ws.id AND bm.status = 'active' AND bm.user_id <> p_user_id;
        IF active_count >= ws.seat_limit THEN
            RETURN QUERY SELECT 'seat_limit_reached'::text, ws.id, ws.tenant_id, ws.name, ws.plan, inv.role;
            RETURN;
        END IF;
    END IF;

    IF inv.role = 'owner' THEN
        UPDATE public.business_workspaces
        SET owner_user_id = p_user_id,
            pending_owner_email = NULL,
            updated_at = NOW()
        WHERE id = ws.id;

        UPDATE public.users
        SET subscription_plan = CASE WHEN subscription_plan = 'enterprise' THEN subscription_plan ELSE ws.plan END,
            subscription_expires_at = COALESCE(ws.plan_expires_at, subscription_expires_at),
            updated_at = NOW()
        WHERE id = p_user_id;
    END IF;

    INSERT INTO public.business_workspace_members (workspace_id, tenant_id, user_id, role, department, status, added_by)
    VALUES (ws.id, ws.tenant_id, p_user_id, inv.role, inv.department, 'active', inv.invited_by)
    ON CONFLICT (workspace_id, user_id) DO UPDATE
    SET role = CASE WHEN business_workspace_members.role = 'owner' THEN 'owner' ELSE EXCLUDED.role END,
        department = COALESCE(EXCLUDED.department, business_workspace_members.department),
        status = 'active',
        updated_at = NOW();

    UPDATE public.business_workspace_invitations
    SET accepted_at = NOW(), accepted_user_id = p_user_id
    WHERE id = inv.id;

    INSERT INTO public.business_workspace_audit (workspace_id, tenant_id, actor_id, target_user_id, action, details)
    VALUES (
        ws.id,
        ws.tenant_id,
        p_user_id,
        p_user_id,
        CASE WHEN inv.role = 'owner' THEN 'owner_claimed' ELSE 'member_joined' END,
        jsonb_build_object('role', inv.role, 'department', inv.department)
    );

    RETURN QUERY SELECT 'claimed'::text, ws.id, ws.tenant_id, ws.name, ws.plan, inv.role;
END;
$$;

CREATE OR REPLACE FUNCTION public.qsvc_claim_enterprise_invitation(
    p_user_id uuid,
    p_email text,
    p_invitation_id uuid DEFAULT NULL,
    p_token_hash text DEFAULT NULL
)
RETURNS TABLE (
    status text,
    tenant_id uuid,
    tenant_slug text,
    workspace_name text,
    role text,
    deployment_mode text
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    inv RECORD;
    t RECORD;
    ew RECORD;
BEGIN
    SELECT ewi.id, ewi.tenant_id, ewi.email, ewi.role, ewi.department
    INTO inv
    FROM public.enterprise_workspace_invitations ewi
    WHERE ewi.accepted_at IS NULL
      AND ewi.expires_at > NOW()
      AND lower(ewi.email) = lower(btrim(p_email))
      AND (p_token_hash IS NULL OR ewi.token_hash = p_token_hash)
      AND (p_invitation_id IS NULL OR ewi.id = p_invitation_id)
    ORDER BY ewi.created_at DESC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text;
        RETURN;
    END IF;

    SELECT id, slug, name, is_active INTO t FROM public.tenants WHERE id = inv.tenant_id;
    IF NOT FOUND OR NOT t.is_active THEN
        RETURN QUERY SELECT 'inactive'::text, inv.tenant_id, NULL::text, NULL::text, NULL::text, NULL::text;
        RETURN;
    END IF;

    SELECT deployment_mode INTO ew FROM public.enterprise_workspaces WHERE enterprise_workspaces.tenant_id = inv.tenant_id;

    UPDATE public.users
    SET tenant_id = inv.tenant_id,
        subscription_plan = 'enterprise',
        enterprise_status = 'enterprise_approved',
        enterprise_approved_at = COALESCE(enterprise_approved_at, NOW()),
        enterprise_workspace_role = COALESCE(inv.role, 'member'),
        department = COALESCE(inv.department, department),
        is_active = true,
        updated_at = NOW()
    WHERE id = p_user_id
      AND lower(email) = lower(btrim(p_email));

    IF NOT FOUND THEN
        RETURN QUERY SELECT 'user_mismatch'::text, inv.tenant_id, t.slug::text, t.name::text, inv.role, ew.deployment_mode;
        RETURN;
    END IF;

    UPDATE public.enterprise_workspace_invitations
    SET accepted_at = NOW(), accepted_user_id = p_user_id
    WHERE id = inv.id;

    INSERT INTO public.enterprise_workspace_audit (tenant_id, actor_id, target_user_id, action, details)
    VALUES (
        inv.tenant_id,
        p_user_id,
        p_user_id,
        'invitation_accepted',
        jsonb_build_object('role', inv.role, 'department', inv.department)
    );

    RETURN QUERY SELECT 'claimed'::text, inv.tenant_id, t.slug::text, t.name::text, COALESCE(inv.role, 'member'), COALESCE(ew.deployment_mode, 'cloud');
END;
$$;

-- 7. Atomic Super Admin Plan + Workspace Linking helper for Accounts directory.
CREATE OR REPLACE FUNCTION public.qsvc_admin_assign_user_plan(
    p_actor_id uuid,
    p_target_user_id uuid,
    p_plan text,
    p_seat_limit integer DEFAULT NULL,
    p_team_name text DEFAULT NULL,
    p_tenant_id uuid DEFAULT NULL,
    p_expires_days integer DEFAULT 365
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    u RECORD;
    ws_id uuid;
    seats integer;
    expires timestamptz;
    trial_end timestamptz;
    ws_name text;
    ent RECORD;
BEGIN
    SELECT id, tenant_id, email, display_name, enterprise_workspace_role INTO u
    FROM public.users
    WHERE id = p_target_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'error', 'User not found', 'status', 404);
    END IF;

    IF p_plan = 'free' THEN
        UPDATE public.users
        SET subscription_plan = NULL,
            trial_ends_at = NULL,
            subscription_expires_at = NULL,
            enterprise_status = NULL,
            updated_at = NOW()
        WHERE id = u.id;
        RETURN jsonb_build_object('ok', true, 'userId', u.id, 'email', u.email, 'plan', 'guest', 'tenantId', u.tenant_id);
    END IF;

    IF p_plan IN ('basic', 'starter', 'pro') THEN
        expires := NOW() + make_interval(days => GREATEST(1, LEAST(COALESCE(p_expires_days, 365), 3650)));
        UPDATE public.users
        SET subscription_plan = p_plan,
            trial_ends_at = NULL,
            subscription_expires_at = expires,
            updated_at = NOW()
        WHERE id = u.id;
        RETURN jsonb_build_object('ok', true, 'userId', u.id, 'email', u.email, 'plan', p_plan, 'expiresAt', expires, 'tenantId', u.tenant_id);
    END IF;

    IF p_plan IN ('business_trial', 'business', 'business_plus') THEN
        seats := COALESCE(p_seat_limit, CASE WHEN p_plan = 'business_trial' THEN 5 WHEN p_plan = 'business_plus' THEN 100 ELSE 25 END);
        seats := GREATEST(1, LEAST(seats, 500));
        IF p_plan = 'business_trial' THEN
            trial_end := NOW() + interval '14 days';
            expires := NULL;
        ELSE
            trial_end := NULL;
            expires := NOW() + make_interval(days => GREATEST(1, LEAST(COALESCE(p_expires_days, 365), 3650)));
        END IF;

        UPDATE public.users
        SET subscription_plan = p_plan,
            trial_ends_at = trial_end,
            subscription_expires_at = expires,
            updated_at = NOW()
        WHERE id = u.id;

        ws_name := COALESCE(NULLIF(btrim(p_team_name), ''), u.display_name || ' Team');

        SELECT id INTO ws_id FROM public.business_workspaces WHERE owner_user_id = u.id LIMIT 1;
        IF ws_id IS NULL THEN
            SELECT id INTO ws_id FROM public.business_workspaces WHERE lower(pending_owner_email) = lower(u.email) LIMIT 1;
        END IF;

        IF ws_id IS NULL THEN
            INSERT INTO public.business_workspaces (
                tenant_id, owner_user_id, pending_owner_email, name, plan, seat_limit, billing_source, plan_expires_at, created_by
            ) VALUES (
                u.tenant_id, u.id, NULL, ws_name, p_plan, seats, 'admin', COALESCE(expires, trial_end), p_actor_id
            )
            RETURNING id INTO ws_id;
        ELSE
            UPDATE public.business_workspaces
            SET owner_user_id = u.id,
                pending_owner_email = NULL,
                plan = p_plan,
                seat_limit = GREATEST(seat_limit, seats),
                is_active = true,
                billing_source = CASE WHEN billing_source = 'checkout' THEN 'checkout' ELSE 'admin' END,
                plan_expires_at = COALESCE(expires, trial_end, plan_expires_at),
                updated_at = NOW()
            WHERE id = ws_id;
        END IF;

        INSERT INTO public.business_workspace_members (workspace_id, tenant_id, user_id, role, status, added_by)
        VALUES (ws_id, u.tenant_id, u.id, 'owner', 'active', p_actor_id)
        ON CONFLICT (workspace_id, user_id) DO UPDATE
        SET role = 'owner', status = 'active', updated_at = NOW();

        INSERT INTO public.business_workspace_audit (workspace_id, tenant_id, actor_id, target_user_id, action, details)
        VALUES (ws_id, u.tenant_id, p_actor_id, u.id, 'admin_plan_linked', jsonb_build_object('plan', p_plan, 'seatLimit', seats));

        RETURN jsonb_build_object(
            'ok', true, 'userId', u.id, 'email', u.email, 'plan', p_plan,
            'workspaceId', ws_id, 'tenantId', u.tenant_id, 'seatLimit', seats
        );
    END IF;

    IF p_plan = 'enterprise' THEN
        IF p_tenant_id IS NOT NULL THEN
            SELECT id, is_active INTO ent FROM public.tenants WHERE id = p_tenant_id;
            IF NOT FOUND OR NOT ent.is_active THEN
                RETURN jsonb_build_object('ok', false, 'error', 'Enterprise tenant not found or inactive', 'status', 404);
            END IF;
        END IF;

        UPDATE public.users
        SET tenant_id = COALESCE(p_tenant_id, tenant_id),
            subscription_plan = 'enterprise',
            enterprise_status = 'enterprise_approved',
            enterprise_approved_at = COALESCE(enterprise_approved_at, NOW()),
            enterprise_approved_by = COALESCE(enterprise_approved_by, p_actor_id),
            enterprise_workspace_role = COALESCE(NULLIF(enterprise_workspace_role, ''), CASE WHEN p_tenant_id IS NOT NULL THEN 'admin' ELSE NULL END),
            updated_at = NOW()
        WHERE id = u.id;

        IF p_tenant_id IS NOT NULL THEN
            INSERT INTO public.enterprise_workspace_audit (tenant_id, actor_id, target_user_id, action, details)
            VALUES (p_tenant_id, p_actor_id, u.id, 'admin_plan_linked', jsonb_build_object('plan', 'enterprise'));
        END IF;

        RETURN jsonb_build_object(
            'ok', true, 'userId', u.id, 'email', u.email, 'plan', 'enterprise',
            'tenantId', COALESCE(p_tenant_id, u.tenant_id)
        );
    END IF;

    RETURN jsonb_build_object('ok', false, 'error', 'Unsupported plan requested', 'status', 400);
END;
$$;

REVOKE ALL ON FUNCTION public.qsvc_platform_list_enterprises() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_platform_list_business_workspaces() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_platform_admin_user_directory(INTEGER, INTEGER, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_user_business_membership(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_pending_workspace_invitations_for_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_claim_business_invitation(uuid, text, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_claim_enterprise_invitation(uuid, text, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_admin_assign_user_plan(uuid, uuid, text, integer, text, uuid, integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.qsvc_platform_list_enterprises() TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_platform_list_business_workspaces() TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_platform_admin_user_directory(INTEGER, INTEGER, TEXT, TEXT, TEXT) TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_user_business_membership(uuid) TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_pending_workspace_invitations_for_email(text) TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_claim_business_invitation(uuid, text, uuid, text) TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_claim_enterprise_invitation(uuid, text, uuid, text) TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_admin_assign_user_plan(uuid, uuid, text, integer, text, uuid, integer) TO qsvc_auth_service;
