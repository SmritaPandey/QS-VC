-- Migration 053: Easy Business & Enterprise member onboarding, safe unauthenticated invitation preview,
-- cross-tenant lookup helper, seat-checked atomic claims, and tenant-aligned member seat activation.

CREATE INDEX IF NOT EXISTS idx_biz_invites_pending_email
    ON public.business_workspace_invitations (lower(email), created_at DESC)
    WHERE accepted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ent_invites_pending_email
    ON public.enterprise_workspace_invitations (lower(email), created_at DESC)
    WHERE accepted_at IS NULL;

CREATE OR REPLACE FUNCTION public.qsvc_mask_email(p_email text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
    v_clean text := lower(btrim(COALESCE(p_email, '')));
    v_at integer;
    v_local text;
    v_domain text;
BEGIN
    v_at := position('@' IN v_clean);
    IF v_at <= 1 OR v_at = length(v_clean) THEN
        RETURN '***';
    END IF;
    v_local := substr(v_clean, 1, v_at - 1);
    v_domain := substr(v_clean, v_at + 1);
    IF length(v_local) <= 1 THEN
        RETURN '*@' || v_domain;
    END IF;
    IF length(v_local) = 2 THEN
        RETURN substr(v_local, 1, 1) || '*@' || v_domain;
    END IF;
    RETURN substr(v_local, 1, 2) || '***@' || v_domain;
END;
$$;

-- Safe public/hybrid preview helper: accepts proof token hash + optional signed-in viewer email.
-- Never returns raw target email addresses to anonymous callers.
CREATE OR REPLACE FUNCTION public.qsvc_preview_workspace_invitation(
    p_kind text,
    p_token_hash text,
    p_viewer_email text DEFAULT NULL
)
RETURNS TABLE (
    status text,
    kind text,
    workspace_name text,
    tenant_slug text,
    plan text,
    role text,
    department text,
    deployment_mode text,
    masked_email text,
    matches_viewer boolean,
    sso_required boolean,
    account_exists boolean,
    expires_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    inv RECORD;
    v_status text;
    v_masked text;
    v_matches boolean;
    v_exists boolean;
    v_sso boolean;
    v_active_seats integer;
BEGIN
    IF p_token_hash IS NULL OR btrim(p_token_hash) = '' THEN
        RETURN QUERY SELECT 'not_found'::text, p_kind, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::boolean, false, false, NULL::timestamptz;
        RETURN;
    END IF;

    IF p_kind = 'business' THEN
        SELECT bwi.id, bwi.workspace_id, bwi.tenant_id, bwi.email, bwi.role, bwi.department,
               bwi.accepted_at, bwi.expires_at,
               bw.name AS workspace_name, bw.plan AS plan, bw.seat_limit, bw.is_active AS ws_active,
               t.slug AS tenant_slug, t.is_active AS tenant_active
        INTO inv
        FROM public.business_workspace_invitations bwi
        JOIN public.business_workspaces bw ON bw.id = bwi.workspace_id
        JOIN public.tenants t ON t.id = bwi.tenant_id
        WHERE bwi.token_hash = p_token_hash
        LIMIT 1;

        IF NOT FOUND THEN
            RETURN QUERY SELECT 'not_found'::text, 'business'::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::boolean, false, false, NULL::timestamptz;
            RETURN;
        END IF;

        v_masked := public.qsvc_mask_email(inv.email);
        v_matches := CASE
            WHEN p_viewer_email IS NULL OR btrim(p_viewer_email) = '' THEN NULL
            ELSE lower(inv.email) = lower(btrim(p_viewer_email))
        END;
        SELECT EXISTS(
            SELECT 1 FROM public.users u WHERE lower(u.email) = lower(inv.email) AND u.is_active = true
        ) INTO v_exists;
        SELECT EXISTS(
            SELECT 1 FROM public.sso_connections sc
            WHERE sc.enforce_sso = true AND sc.verified_at IS NOT NULL
              AND (sc.tenant_id = inv.tenant_id OR sc.domain = split_part(lower(inv.email), '@', 2))
        ) INTO v_sso;

        IF inv.accepted_at IS NOT NULL THEN
            v_status := 'claimed';
        ELSIF inv.expires_at <= NOW() THEN
            v_status := 'expired';
        ELSIF NOT inv.ws_active OR NOT inv.tenant_active THEN
            v_status := 'inactive';
        ELSE
            v_status := 'valid';
            IF inv.role <> 'owner' THEN
                SELECT count(*)::integer INTO v_active_seats
                FROM public.business_workspace_members bm
                WHERE bm.workspace_id = inv.workspace_id AND bm.status = 'active';
                IF v_active_seats >= inv.seat_limit THEN
                    v_status := 'seat_limit_reached';
                END IF;
            END IF;
        END IF;

        RETURN QUERY SELECT
            v_status,
            'business'::text,
            inv.workspace_name::text,
            inv.tenant_slug::text,
            inv.plan::text,
            inv.role::text,
            inv.department::text,
            'cloud'::text,
            v_masked,
            v_matches,
            COALESCE(v_sso, false),
            COALESCE(v_exists, false),
            inv.expires_at;
        RETURN;
    END IF;

    IF p_kind = 'enterprise' THEN
        SELECT ewi.id, ewi.tenant_id, ewi.email, ewi.role, ewi.department,
               ewi.accepted_at, ewi.expires_at,
               t.name AS workspace_name, t.slug AS tenant_slug, t.is_active AS tenant_active,
               ew.plan AS plan, ew.seat_limit, ew.deployment_mode
        INTO inv
        FROM public.enterprise_workspace_invitations ewi
        JOIN public.tenants t ON t.id = ewi.tenant_id
        LEFT JOIN public.enterprise_workspaces ew ON ew.tenant_id = ewi.tenant_id
        WHERE ewi.token_hash = p_token_hash
        LIMIT 1;

        IF NOT FOUND THEN
            RETURN QUERY SELECT 'not_found'::text, 'enterprise'::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::boolean, false, false, NULL::timestamptz;
            RETURN;
        END IF;

        v_masked := public.qsvc_mask_email(inv.email);
        v_matches := CASE
            WHEN p_viewer_email IS NULL OR btrim(p_viewer_email) = '' THEN NULL
            ELSE lower(inv.email) = lower(btrim(p_viewer_email))
        END;
        SELECT EXISTS(
            SELECT 1 FROM public.users u WHERE lower(u.email) = lower(inv.email) AND u.is_active = true
        ) INTO v_exists;
        SELECT EXISTS(
            SELECT 1 FROM public.sso_connections sc
            WHERE sc.enforce_sso = true AND sc.verified_at IS NOT NULL
              AND (sc.tenant_id = inv.tenant_id OR sc.domain = split_part(lower(inv.email), '@', 2))
        ) INTO v_sso;

        IF inv.accepted_at IS NOT NULL THEN
            v_status := 'claimed';
        ELSIF inv.expires_at <= NOW() THEN
            v_status := 'expired';
        ELSIF NOT inv.tenant_active THEN
            v_status := 'inactive';
        ELSE
            v_status := 'valid';
            IF inv.role <> 'owner' AND inv.seat_limit IS NOT NULL THEN
                SELECT count(*)::integer INTO v_active_seats
                FROM public.users u
                WHERE u.tenant_id = inv.tenant_id
                  AND u.is_active = true
                  AND u.enterprise_workspace_role IS NOT NULL
                  AND lower(u.email) <> lower(inv.email);
                IF v_active_seats >= inv.seat_limit THEN
                    v_status := 'seat_limit_reached';
                END IF;
            END IF;
        END IF;

        RETURN QUERY SELECT
            v_status,
            'enterprise'::text,
            inv.workspace_name::text,
            inv.tenant_slug::text,
            COALESCE(inv.plan, 'enterprise')::text,
            COALESCE(inv.role, 'member')::text,
            inv.department::text,
            COALESCE(inv.deployment_mode, 'cloud')::text,
            v_masked,
            v_matches,
            COALESCE(v_sso, false),
            COALESCE(v_exists, false),
            inv.expires_at;
        RETURN;
    END IF;

    RETURN QUERY SELECT 'not_found'::text, p_kind, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::boolean, false, false, NULL::timestamptz;
END;
$$;

-- Safe directory/onboarding helper: lets authenticated workspace admins check if an invited
-- address already has an active QS-VC account and what tenant/workspace status it holds.
CREATE OR REPLACE FUNCTION public.qsvc_lookup_active_user_by_email(p_email text)
RETURNS TABLE (
    user_id uuid,
    tenant_id uuid,
    tenant_slug text,
    tenant_plan text,
    is_active boolean,
    subscription_plan text,
    enterprise_status text,
    enterprise_workspace_role text,
    business_workspace_id uuid
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT u.id AS user_id,
           u.tenant_id,
           t.slug::text AS tenant_slug,
           t.plan::text AS tenant_plan,
           u.is_active,
           u.subscription_plan::text,
           u.enterprise_status::text,
           u.enterprise_workspace_role::text,
           (
               SELECT bm.workspace_id
               FROM public.business_workspace_members bm
               WHERE bm.user_id = u.id AND bm.status = 'active'
               LIMIT 1
           ) AS business_workspace_id
    FROM public.users u
    JOIN public.tenants t ON t.id = u.tenant_id
    WHERE lower(u.email) = lower(btrim(COALESCE(p_email, '')))
    LIMIT 1;
$$;

-- Upgraded atomic claim for Business invitations:
-- - Aligns tenant_id to workspace tenant (for non-enterprise-approved accounts) so RLS & dashboards immediately resolve.
-- - Applies workspace subscription_plan + expiry for ALL claimed roles (owner, admin, manager, member).
-- - Allows previously deactivated members from another workspace to join cleanly.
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
    usr RECORD;
    ws_tenant_active boolean;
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
    SELECT is_active INTO ws_tenant_active FROM public.tenants WHERE id = inv.tenant_id;
    IF NOT FOUND OR NOT ws.is_active OR NOT COALESCE(ws_tenant_active, false) THEN
        RETURN QUERY SELECT 'inactive'::text, inv.workspace_id, inv.tenant_id, NULL::text, NULL::text, NULL::text;
        RETURN;
    END IF;

    SELECT id, tenant_id, subscription_plan, enterprise_status
    INTO usr
    FROM public.users
    WHERE id = p_user_id
      AND lower(email) = lower(btrim(p_email))
      AND is_active = true
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'user_mismatch'::text, ws.id, ws.tenant_id, ws.name, ws.plan, inv.role;
        RETURN;
    END IF;

    SELECT bm.workspace_id INTO existing_ws
    FROM public.business_workspace_members bm
    WHERE bm.user_id = p_user_id AND bm.status = 'active'
    LIMIT 1;
    IF existing_ws IS NOT NULL AND existing_ws <> ws.id THEN
        RETURN QUERY SELECT 'conflict_other_workspace'::text, existing_ws, ws.tenant_id, ws.name, ws.plan, inv.role;
        RETURN;
    END IF;

    DELETE FROM public.business_workspace_members bm
    WHERE bm.user_id = p_user_id AND bm.workspace_id <> ws.id AND bm.status <> 'active';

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
    END IF;

    UPDATE public.users
    SET tenant_id = CASE
            WHEN COALESCE(enterprise_status, '') = 'enterprise_approved' THEN tenant_id
            ELSE ws.tenant_id
        END,
        subscription_plan = CASE
            WHEN subscription_plan = 'enterprise' THEN subscription_plan
            ELSE ws.plan
        END,
        subscription_expires_at = COALESCE(ws.plan_expires_at, subscription_expires_at),
        updated_at = NOW()
    WHERE id = p_user_id;

    INSERT INTO public.business_workspace_members (workspace_id, tenant_id, user_id, role, department, status, added_by)
    VALUES (ws.id, ws.tenant_id, p_user_id, inv.role, inv.department, 'active', inv.invited_by)
    ON CONFLICT (workspace_id, user_id) DO UPDATE
    SET tenant_id = EXCLUDED.tenant_id,
        role = CASE WHEN business_workspace_members.role = 'owner' THEN 'owner' ELSE EXCLUDED.role END,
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

-- Upgraded atomic claim for Enterprise invitations:
-- - Locks enterprise_workspaces and enforces seat_limit at claim time for non-owner roles.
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
    active_count integer;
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

    SELECT deployment_mode, seat_limit
    INTO ew
    FROM public.enterprise_workspaces
    WHERE enterprise_workspaces.tenant_id = inv.tenant_id
    FOR UPDATE;

    IF COALESCE(inv.role, 'member') <> 'owner' AND ew.seat_limit IS NOT NULL THEN
        SELECT count(*)::integer INTO active_count
        FROM public.users u
        WHERE u.tenant_id = inv.tenant_id
          AND u.is_active = true
          AND u.enterprise_workspace_role IS NOT NULL
          AND u.id <> p_user_id;
        IF active_count >= ew.seat_limit THEN
            RETURN QUERY SELECT 'seat_limit_reached'::text, inv.tenant_id, t.slug::text, t.name::text, inv.role, COALESCE(ew.deployment_mode, 'cloud');
            RETURN;
        END IF;
    END IF;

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
        RETURN QUERY SELECT 'user_mismatch'::text, inv.tenant_id, t.slug::text, t.name::text, inv.role, COALESCE(ew.deployment_mode, 'cloud');
        RETURN;
    END IF;

    UPDATE public.enterprise_workspace_invitations
    SET accepted_at = NOW(), accepted_user_id = p_user_id
    WHERE id = inv.id;

    INSERT INTO public.enterprise_workspace_audit (tenant_id, actor_id, target_user_id, target_email, action, details)
    VALUES (
        inv.tenant_id,
        p_user_id,
        p_user_id,
        inv.email,
        'invitation_accepted',
        jsonb_build_object('role', inv.role, 'department', inv.department)
    );

    RETURN QUERY SELECT 'claimed'::text, inv.tenant_id, t.slug::text, t.name::text, COALESCE(inv.role, 'member'), COALESCE(ew.deployment_mode, 'cloud');
END;
$$;

REVOKE ALL ON FUNCTION public.qsvc_mask_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_preview_workspace_invitation(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_lookup_active_user_by_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_claim_business_invitation(uuid, text, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_claim_enterprise_invitation(uuid, text, uuid, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.qsvc_mask_email(text) TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_preview_workspace_invitation(text, text, text) TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_lookup_active_user_by_email(text) TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_claim_business_invitation(uuid, text, uuid, text) TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_claim_enterprise_invitation(uuid, text, uuid, text) TO qsvc_auth_service;
