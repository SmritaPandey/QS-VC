-- Enterprise multi-mode tenant governance, RBAC/departments, and Business team workspaces with seat limits.

-- 1. Expand users with department + full RBAC workspace roles (owner, admin, manager, member).
ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS department text;

DO $$
DECLARE
    constraint_record record;
BEGIN
    FOR constraint_record IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.users'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%enterprise_workspace_role%'
    LOOP
        EXECUTE format('ALTER TABLE public.users DROP CONSTRAINT %I', constraint_record.conname);
    END LOOP;
END $$;

ALTER TABLE public.users
    ADD CONSTRAINT users_enterprise_workspace_role_check
    CHECK (enterprise_workspace_role IS NULL OR enterprise_workspace_role IN ('owner', 'admin', 'manager', 'member'));

-- 2. Extend enterprise_workspaces with Mode A/B/C governance fields (residency, flags, expiry, pairing token, policies).
DO $$
DECLARE
    constraint_record record;
BEGIN
    FOR constraint_record IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.enterprise_workspaces'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%counterpart_origin%'
    LOOP
        EXECUTE format('ALTER TABLE public.enterprise_workspaces DROP CONSTRAINT %I', constraint_record.conname);
    END LOOP;
END $$;

ALTER TABLE public.enterprise_workspaces
    ADD COLUMN IF NOT EXISTS plan text NOT NULL DEFAULT 'enterprise',
    ADD COLUMN IF NOT EXISTS data_residency_region text NOT NULL DEFAULT 'in-mum',
    ADD COLUMN IF NOT EXISTS feature_flags jsonb NOT NULL DEFAULT '{"recording":true,"aiNotes":true,"analyticsExport":true,"scimSync":false,"e2ee":true,"externalGuests":true}'::jsonb,
    ADD COLUMN IF NOT EXISTS license_expires_at timestamptz,
    ADD COLUMN IF NOT EXISTS pairing_token_hash text,
    ADD COLUMN IF NOT EXISTS pairing_token_expires_at timestamptz,
    ADD COLUMN IF NOT EXISTS agent_version text,
    ADD COLUMN IF NOT EXISTS last_heartbeat_at timestamptz,
    ADD COLUMN IF NOT EXISTS policies jsonb NOT NULL DEFAULT '{"allowExternalGuests":true,"requireWaitingRoom":false,"retentionDays":365,"allowedDomains":[],"defaultRecordingRule":"host_only"}'::jsonb,
    ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT NOW();

ALTER TABLE public.enterprise_workspaces
    ADD CONSTRAINT enterprise_workspaces_counterpart_mode_check
    CHECK (deployment_mode = 'hybrid' OR counterpart_origin IS NULL);

ALTER TABLE public.enterprise_workspace_invitations
    ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'member' CHECK (kind IN ('owner', 'member')),
    ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'member',
    ADD COLUMN IF NOT EXISTS department text,
    ADD COLUMN IF NOT EXISTS batch_id uuid,
    ADD COLUMN IF NOT EXISTS invited_by uuid REFERENCES public.users(id),
    ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS accepted_at timestamptz,
    ADD COLUMN IF NOT EXISTS accepted_user_id uuid REFERENCES public.users(id);

ALTER TABLE public.enterprise_workspace_audit
    ADD COLUMN IF NOT EXISTS target_user_id uuid REFERENCES public.users(id),
    ADD COLUMN IF NOT EXISTS details jsonb NOT NULL DEFAULT '{}'::jsonb;

GRANT INSERT (name, slug, plan, max_participants, max_duration_min, storage_quota_gb, is_active),
      UPDATE (name, plan, is_active, updated_at) ON public.tenants TO qsvc_auth_service;

GRANT UPDATE (
    deployment_mode, plan, seat_limit, data_residency_region, counterpart_origin,
    feature_flags, license_expires_at, pairing_token_hash, pairing_token_expires_at,
    agent_version, last_heartbeat_at, policies, updated_at
) ON public.enterprise_workspaces TO qsvc_auth_service;

DO $$
DECLARE
    constraint_record record;
BEGIN
    FOR constraint_record IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.enterprise_workspace_invitations'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%role%'
    LOOP
        EXECUTE format('ALTER TABLE public.enterprise_workspace_invitations DROP CONSTRAINT %I', constraint_record.conname);
    END LOOP;
END $$;

ALTER TABLE public.enterprise_workspace_invitations
    ADD CONSTRAINT enterprise_workspace_invitations_role_check
    CHECK (role IN ('owner', 'admin', 'manager', 'member'));

-- 3. Enterprise departments / groups with permissions & tenant RLS.
CREATE TABLE IF NOT EXISTS public.enterprise_groups (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
    permissions jsonb NOT NULL DEFAULT '{"canRecord":true,"canCreateExternalMeetings":true,"canExportReports":false}'::jsonb,
    created_by uuid REFERENCES public.users(id),
    created_at timestamptz NOT NULL DEFAULT NOW(),
    updated_at timestamptz NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, name)
);

ALTER TABLE public.enterprise_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_groups FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS enterprise_groups_tenant ON public.enterprise_groups;
CREATE POLICY enterprise_groups_tenant ON public.enterprise_groups TO qsvc_auth_service
    USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

REVOKE ALL ON public.enterprise_groups FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.enterprise_groups TO qsvc_auth_service;

-- 4. Business plan team workspaces (distinct from enterprise_workspaces; seat-enforced by plan).
CREATE TABLE IF NOT EXISTS public.business_workspaces (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    owner_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    name text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 120),
    plan text NOT NULL DEFAULT 'business' CHECK (plan IN ('business', 'business_trial', 'business_plus')),
    seat_limit integer NOT NULL DEFAULT 25 CHECK (seat_limit BETWEEN 1 AND 500),
    settings jsonb NOT NULL DEFAULT '{"allowRecording":true,"allowAiNotes":true,"defaultWaitingRoom":false}'::jsonb,
    is_active boolean NOT NULL DEFAULT true,
    created_by uuid REFERENCES public.users(id),
    created_at timestamptz NOT NULL DEFAULT NOW(),
    updated_at timestamptz NOT NULL DEFAULT NOW(),
    UNIQUE (owner_user_id)
);

CREATE TABLE IF NOT EXISTS public.business_workspace_members (
    workspace_id uuid NOT NULL REFERENCES public.business_workspaces(id) ON DELETE CASCADE,
    tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'manager', 'member')),
    department text,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deactivated')),
    added_by uuid REFERENCES public.users(id),
    created_at timestamptz NOT NULL DEFAULT NOW(),
    updated_at timestamptz NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, user_id),
    UNIQUE (user_id)
);

CREATE TABLE IF NOT EXISTS public.business_workspace_invitations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.business_workspaces(id) ON DELETE CASCADE,
    tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    email text NOT NULL CHECK (length(btrim(email)) BETWEEN 3 AND 255),
    role text NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'manager', 'member')),
    department text,
    token_hash text NOT NULL UNIQUE,
    invited_by uuid NOT NULL REFERENCES public.users(id),
    created_at timestamptz NOT NULL DEFAULT NOW(),
    expires_at timestamptz NOT NULL,
    accepted_at timestamptz,
    accepted_user_id uuid REFERENCES public.users(id)
);

CREATE INDEX IF NOT EXISTS business_workspace_invitations_pending
    ON public.business_workspace_invitations(workspace_id, lower(email))
    WHERE accepted_at IS NULL;

CREATE TABLE IF NOT EXISTS public.business_workspace_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES public.business_workspaces(id) ON DELETE CASCADE,
    tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    actor_id uuid REFERENCES public.users(id),
    target_user_id uuid REFERENCES public.users(id),
    action text NOT NULL,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT NOW()
);

ALTER TABLE public.business_workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_workspaces FORCE ROW LEVEL SECURITY;
ALTER TABLE public.business_workspace_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_workspace_members FORCE ROW LEVEL SECURITY;
ALTER TABLE public.business_workspace_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_workspace_invitations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.business_workspace_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_workspace_audit FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS business_workspaces_tenant ON public.business_workspaces;
CREATE POLICY business_workspaces_tenant ON public.business_workspaces TO qsvc_auth_service
    USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

DROP POLICY IF EXISTS business_workspace_members_tenant ON public.business_workspace_members;
CREATE POLICY business_workspace_members_tenant ON public.business_workspace_members TO qsvc_auth_service
    USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

DROP POLICY IF EXISTS business_workspace_invitations_tenant ON public.business_workspace_invitations;
CREATE POLICY business_workspace_invitations_tenant ON public.business_workspace_invitations TO qsvc_auth_service
    USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

DROP POLICY IF EXISTS business_workspace_audit_tenant ON public.business_workspace_audit;
CREATE POLICY business_workspace_audit_tenant ON public.business_workspace_audit TO qsvc_auth_service
    USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

REVOKE ALL ON public.business_workspaces, public.business_workspace_members, public.business_workspace_invitations, public.business_workspace_audit FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.business_workspaces, public.business_workspace_members, public.business_workspace_invitations TO qsvc_auth_service;
GRANT SELECT, INSERT ON public.business_workspace_audit TO qsvc_auth_service;

-- 5. SECURITY DEFINER directory helpers for Platform Super Admin cross-tenant governance.
-- Only granted to qsvc_auth_service after checking isPlatformAdmin(caller).
CREATE OR REPLACE FUNCTION public.qsvc_platform_list_enterprises()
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
    created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT
        t.id AS tenant_id,
        t.slug,
        t.name,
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
        count(u.id) FILTER (WHERE u.is_active AND u.enterprise_workspace_role IS NOT NULL) AS active_members,
        count(u.id) FILTER (WHERE u.enterprise_workspace_role IS NOT NULL) AS total_members,
        count(u.id) FILTER (WHERE u.is_active AND u.enterprise_workspace_role IN ('owner', 'admin')) AS admin_count,
        t.created_at
    FROM public.tenants t
    JOIN public.enterprise_workspaces ew ON ew.tenant_id = t.id
    LEFT JOIN public.users u ON u.tenant_id = t.id
    GROUP BY t.id, t.slug, t.name, t.is_active, ew.deployment_mode, ew.plan, ew.seat_limit,
             ew.data_residency_region, ew.counterpart_origin, ew.license_expires_at,
             ew.agent_version, ew.last_heartbeat_at, ew.feature_flags, ew.policies, t.created_at
    ORDER BY t.created_at DESC;
$$;

CREATE OR REPLACE FUNCTION public.qsvc_platform_list_business_workspaces()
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
    created_at timestamptz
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
        owner.email AS owner_email,
        owner.display_name AS owner_name,
        bw.name,
        bw.plan,
        bw.seat_limit,
        bw.is_active,
        count(DISTINCT bm.user_id) FILTER (WHERE bm.status = 'active') AS active_members,
        count(DISTINCT bm.user_id) AS total_members,
        count(DISTINCT bi.id) FILTER (WHERE bi.accepted_at IS NULL AND bi.expires_at > NOW()) AS pending_invitations,
        bw.created_at
    FROM public.business_workspaces bw
    JOIN public.users owner ON owner.id = bw.owner_user_id
    LEFT JOIN public.business_workspace_members bm ON bm.workspace_id = bw.id
    LEFT JOIN public.business_workspace_invitations bi ON bi.workspace_id = bw.id
    GROUP BY bw.id, bw.tenant_id, bw.owner_user_id, owner.email, owner.display_name,
             bw.name, bw.plan, bw.seat_limit, bw.is_active, bw.created_at
    ORDER BY bw.created_at DESC;
$$;

REVOKE ALL ON FUNCTION public.qsvc_platform_list_enterprises() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_platform_list_business_workspaces() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qsvc_platform_list_enterprises() TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_platform_list_business_workspaces() TO qsvc_auth_service;

-- 6. Scoped invitation lookup helpers by SHA-256 token_hash under FORCE RLS.
CREATE OR REPLACE FUNCTION public.qsvc_lookup_enterprise_invitation(p_token_hash text)
RETURNS TABLE (
    id uuid,
    tenant_id uuid,
    email text,
    kind text,
    role text,
    department text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT id, tenant_id, email, kind, role, department
    FROM public.enterprise_workspace_invitations
    WHERE token_hash = p_token_hash
      AND accepted_at IS NULL
      AND expires_at > NOW()
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.qsvc_lookup_business_invitation(p_token_hash text)
RETURNS TABLE (
    id uuid,
    workspace_id uuid,
    tenant_id uuid,
    email text,
    role text,
    department text,
    invited_by uuid
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT id, workspace_id, tenant_id, email, role, department, invited_by
    FROM public.business_workspace_invitations
    WHERE token_hash = p_token_hash
      AND accepted_at IS NULL
      AND expires_at > NOW()
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.qsvc_platform_list_business_members(p_workspace_id uuid)
RETURNS TABLE (
    workspace_id uuid,
    tenant_id uuid,
    user_id uuid,
    email text,
    display_name text,
    role text,
    department text,
    status text,
    added_by uuid,
    added_by_email text,
    added_by_name text,
    created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT
        bm.workspace_id,
        bm.tenant_id,
        bm.user_id,
        u.email,
        u.display_name,
        bm.role,
        bm.department,
        bm.status,
        bm.added_by,
        adder.email AS added_by_email,
        adder.display_name AS added_by_name,
        bm.created_at
    FROM public.business_workspace_members bm
    JOIN public.users u ON u.id = bm.user_id
    LEFT JOIN public.users adder ON adder.id = bm.added_by
    WHERE bm.workspace_id = p_workspace_id
    ORDER BY
        CASE bm.role WHEN 'owner' THEN 1 WHEN 'admin' THEN 2 WHEN 'manager' THEN 3 ELSE 4 END,
        bm.status ASC,
        bm.created_at ASC;
$$;

REVOKE ALL ON FUNCTION public.qsvc_lookup_enterprise_invitation(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_lookup_business_invitation(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_platform_list_business_members(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qsvc_lookup_enterprise_invitation(text) TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_lookup_business_invitation(text) TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_platform_list_business_members(uuid) TO qsvc_auth_service;

-- 7. Scoped SECURITY DEFINER analytics aggregators (keeps public.meetings non-selectable by qsvc_auth_service).
CREATE OR REPLACE FUNCTION public.qsvc_business_team_activity(p_tenant_id uuid, p_member_ids uuid[], p_days integer)
RETURNS TABLE (
    host_id uuid,
    day text,
    meetings bigint,
    completed bigint,
    minutes bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT
        m.host_id,
        to_char(COALESCE(m.actual_start, m.scheduled_start, m.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
        count(*)::bigint AS meetings,
        count(*) FILTER (WHERE m.status = 'ended')::bigint AS completed,
        COALESCE(
            SUM(GREATEST(0, ROUND(COALESCE(
                EXTRACT(EPOCH FROM (m.actual_end - m.actual_start)) / 60.0,
                EXTRACT(EPOCH FROM (m.scheduled_end - m.scheduled_start)) / 60.0,
                0
            )))),
            0
        )::bigint AS minutes
    FROM public.meetings m
    WHERE m.tenant_id = p_tenant_id
      AND m.tenant_id = NULLIF(pg_catalog.current_setting('app.current_tenant', true), '')::uuid
      AND m.host_id = ANY(p_member_ids)
      AND m.created_at >= NOW() - (GREATEST(1, LEAST(p_days, 90)) * INTERVAL '1 day')
    GROUP BY m.host_id, 2
    ORDER BY 2 ASC;
$$;

CREATE OR REPLACE FUNCTION public.qsvc_enterprise_department_activity(p_tenant_id uuid, p_days integer)
RETURNS TABLE (
    department text,
    members integer,
    active_members integer,
    hosted_meetings integer,
    total_minutes integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT
        COALESCE(NULLIF(btrim(u.department), ''), 'General') AS department,
        COUNT(DISTINCT u.id)::integer AS members,
        COUNT(DISTINCT u.id) FILTER (WHERE u.is_active)::integer AS active_members,
        COUNT(DISTINCT m.id)::integer AS hosted_meetings,
        COALESCE(
            SUM(GREATEST(0, ROUND(COALESCE(
                EXTRACT(EPOCH FROM (m.actual_end - m.actual_start)) / 60.0,
                EXTRACT(EPOCH FROM (m.scheduled_end - m.scheduled_start)) / 60.0,
                0
            )))),
            0
        )::integer AS total_minutes
    FROM public.users u
    LEFT JOIN public.meetings m
      ON m.tenant_id = u.tenant_id
     AND m.host_id = u.id
     AND m.created_at >= NOW() - (GREATEST(1, LEAST(p_days, 90)) * INTERVAL '1 day')
    WHERE u.tenant_id = p_tenant_id
      AND u.tenant_id = NULLIF(pg_catalog.current_setting('app.current_tenant', true), '')::uuid
      AND u.enterprise_workspace_role IS NOT NULL
    GROUP BY 1
    ORDER BY members DESC, department ASC;
$$;

REVOKE ALL ON FUNCTION public.qsvc_business_team_activity(uuid, uuid[], integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qsvc_enterprise_department_activity(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qsvc_business_team_activity(uuid, uuid[], integer) TO qsvc_auth_service;
GRANT EXECUTE ON FUNCTION public.qsvc_enterprise_department_activity(uuid, integer) TO qsvc_auth_service;
