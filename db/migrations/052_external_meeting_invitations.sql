-- ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
-- 052_external_meeting_invitations.sql
-- Support email & cross-organisation external meeting invitations,
-- per-invite verification tokens, and cross-tenant participant lookup.
-- ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

ALTER TABLE public.meeting_invitations
    ADD COLUMN IF NOT EXISTS invitee_email VARCHAR(255),
    ADD COLUMN IF NOT EXISTS invitee_display_name VARCHAR(255),
    ADD COLUMN IF NOT EXISTS is_external BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS invite_token_hash VARCHAR(128);

CREATE UNIQUE INDEX IF NOT EXISTS uq_meeting_invitations_email
    ON public.meeting_invitations (meeting_id, lower(invitee_email))
    WHERE invitee_email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_invitations_email
    ON public.meeting_invitations (lower(invitee_email))
    WHERE invitee_email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_invitations_token_hash
    ON public.meeting_invitations (invite_token_hash)
    WHERE invite_token_hash IS NOT NULL;

-- Resolve an active registered QS-VC user across organisations by email.
CREATE OR REPLACE FUNCTION public.qsvc_lookup_invitee_by_email(p_email text)
RETURNS TABLE (
    id uuid,
    tenant_id uuid,
    email varchar,
    display_name varchar,
    is_active boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT u.id, u.tenant_id, u.email, u.display_name, u.is_active
    FROM public.users u
    JOIN public.tenants t ON t.id = u.tenant_id
    WHERE lower(u.email) = lower(btrim(p_email))
      AND u.is_active = TRUE
      AND t.is_active = TRUE
    ORDER BY u.created_at ASC
    LIMIT 1;
$$;

-- List all pending invitations for a signed-in user across their user ID and email
-- (including cross-organisation external meeting invitations).
CREATE OR REPLACE FUNCTION public.qsvc_pending_invitations_for_user(
    p_user_id uuid,
    p_email text DEFAULT NULL
)
RETURNS TABLE (
    id uuid,
    "assignedRole" varchar,
    status varchar,
    "createdAt" timestamptz,
    "expiresAt" timestamptz,
    "meetingCode" varchar,
    "meetingTitle" varchar,
    "scheduledStart" timestamptz,
    "scheduledEnd" timestamptz,
    "hostName" varchar,
    "isExternal" boolean,
    "inviteeEmail" varchar
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT
        i.id,
        i.assigned_role,
        i.invitation_status,
        i.created_at,
        i.expires_at,
        m.meeting_code,
        m.title,
        m.scheduled_start,
        m.scheduled_end,
        u.display_name,
        i.is_external,
        COALESCE(i.invitee_email, iu.email)::varchar
    FROM public.meeting_invitations i
    JOIN public.meetings m ON m.id = i.meeting_id
    JOIN public.users u ON u.id = i.inviter_id
    LEFT JOIN public.users iu ON iu.id = i.invitee_user_id
    WHERE (
        i.invitee_user_id = p_user_id
        OR (
            p_email IS NOT NULL
            AND btrim(p_email) <> ''
            AND lower(i.invitee_email) = lower(btrim(p_email))
        )
    )
      AND i.invitation_status = 'pending'
      AND (i.expires_at IS NULL OR i.expires_at > NOW())
      AND m.status NOT IN ('ended', 'cancelled')
    ORDER BY i.created_at DESC;
$$;

-- Accept or decline an invitation, including cross-tenant or newly signed-up email invitees.
CREATE OR REPLACE FUNCTION public.qsvc_respond_meeting_invitation(
    p_meeting_code text,
    p_invitation_id uuid,
    p_user_id uuid,
    p_user_email text,
    p_action text
)
RETURNS TABLE (
    found boolean,
    allowed boolean,
    current_status varchar,
    next_status varchar
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    inv RECORD;
    target_status varchar;
BEGIN
    IF p_action NOT IN ('accept', 'decline') THEN
        RETURN QUERY SELECT FALSE, FALSE, NULL::varchar, NULL::varchar;
        RETURN;
    END IF;

    target_status := CASE WHEN p_action = 'accept' THEN 'accepted' ELSE 'declined' END;

    SELECT i.id, i.invitee_user_id, i.invitee_email, i.invitation_status, i.meeting_id, m.tenant_id, m.title, m.host_id
    INTO inv
    FROM public.meeting_invitations i
    JOIN public.meetings m ON m.id = i.meeting_id
    WHERE i.id = p_invitation_id
      AND m.meeting_code = upper(btrim(p_meeting_code))
    FOR UPDATE OF i;

    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, FALSE, NULL::varchar, NULL::varchar;
        RETURN;
    END IF;

    IF NOT (
        inv.invitee_user_id = p_user_id
        OR (
            p_user_email IS NOT NULL
            AND btrim(p_user_email) <> ''
            AND inv.invitee_email IS NOT NULL
            AND lower(inv.invitee_email) = lower(btrim(p_user_email))
        )
    ) THEN
        RETURN QUERY SELECT TRUE, FALSE, inv.invitation_status, NULL::varchar;
        RETURN;
    END IF;

    IF inv.invitation_status = 'revoked' THEN
        RETURN QUERY SELECT TRUE, TRUE, inv.invitation_status, inv.invitation_status;
        RETURN;
    END IF;

    UPDATE public.meeting_invitations
    SET invitation_status = target_status,
        responded_at = NOW(),
        invitee_user_id = COALESCE(invitee_user_id, p_user_id)
    WHERE id = inv.id;

    UPDATE public.user_notifications
    SET is_read = TRUE
    WHERE related_invitation_id = inv.id;

    RETURN QUERY SELECT TRUE, TRUE, inv.invitation_status, target_status::varchar;
END $$;

-- Verify user / email / per-invite token invitation access across tenants for join & preview.
CREATE OR REPLACE FUNCTION public.qsvc_verify_meeting_invitation_access(
    p_meeting_code text,
    p_user_id uuid DEFAULT NULL,
    p_user_email text DEFAULT NULL,
    p_invite_token_hash text DEFAULT NULL
)
RETURNS TABLE (
    invitation_id uuid,
    assigned_role varchar,
    invitation_status varchar,
    is_external boolean,
    invitee_email varchar,
    meeting_tenant_id uuid
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT
        i.id,
        i.assigned_role,
        i.invitation_status,
        i.is_external,
        COALESCE(i.invitee_email, u.email)::varchar,
        m.tenant_id
    FROM public.meeting_invitations i
    JOIN public.meetings m ON m.id = i.meeting_id
    LEFT JOIN public.users u ON u.id = i.invitee_user_id
    WHERE m.meeting_code = upper(btrim(p_meeting_code))
      AND i.invitation_status IN ('pending', 'accepted')
      AND (i.expires_at IS NULL OR i.expires_at > NOW())
      AND (
          (p_invite_token_hash IS NOT NULL AND i.invite_token_hash = p_invite_token_hash)
          OR (p_user_id IS NOT NULL AND i.invitee_user_id = p_user_id)
          OR (
              p_user_email IS NOT NULL
              AND btrim(p_user_email) <> ''
              AND (lower(i.invitee_email) = lower(btrim(p_user_email)) OR lower(u.email) = lower(btrim(p_user_email)))
          )
      )
    ORDER BY i.created_at DESC
    LIMIT 1;
$$;

-- Return a meeting's invitations along with meeting tenant context for authorized viewers.
CREATE OR REPLACE FUNCTION public.qsvc_list_meeting_invitations_by_code(
    p_meeting_code text
)
RETURNS TABLE (
    meeting_id uuid,
    meeting_tenant_id uuid,
    host_id uuid,
    id uuid,
    invitee_user_id uuid,
    invite_type varchar,
    assigned_role varchar,
    status varchar,
    is_external boolean,
    created_at timestamptz,
    responded_at timestamptz,
    display_name varchar,
    email varchar,
    avatar_url text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT
        m.id AS meeting_id,
        m.tenant_id AS meeting_tenant_id,
        m.host_id,
        i.id,
        i.invitee_user_id,
        i.invite_type,
        i.assigned_role,
        i.invitation_status AS status,
        i.is_external,
        i.created_at,
        i.responded_at,
        COALESCE(u.display_name, i.invitee_display_name, split_part(i.invitee_email, '@', 1))::varchar AS display_name,
        COALESCE(i.invitee_email, u.email)::varchar AS email,
        u.avatar_url
    FROM public.meetings m
    JOIN public.meeting_invitations i ON i.meeting_id = m.id
    LEFT JOIN public.users u ON u.id = i.invitee_user_id
    WHERE m.meeting_code = upper(btrim(p_meeting_code))
    ORDER BY i.created_at DESC;
$$;

-- Helper for signaling/meeting to check a meeting's tenant_id alongside code without tenant context.
CREATE OR REPLACE FUNCTION public.qsvc_meeting_tenant_id(p_meeting_code text)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT m.tenant_id
    FROM public.meetings m
    WHERE m.meeting_code = upper(btrim(p_meeting_code))
    LIMIT 1;
$$;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qsvc_meeting_service') THEN
        REVOKE ALL ON FUNCTION public.qsvc_lookup_invitee_by_email(text) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.qsvc_lookup_invitee_by_email(text) TO qsvc_meeting_service;

        REVOKE ALL ON FUNCTION public.qsvc_pending_invitations_for_user(uuid, text) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.qsvc_pending_invitations_for_user(uuid, text) TO qsvc_meeting_service;

        REVOKE ALL ON FUNCTION public.qsvc_respond_meeting_invitation(text, uuid, uuid, text, text) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.qsvc_respond_meeting_invitation(text, uuid, uuid, text, text) TO qsvc_meeting_service;

        REVOKE ALL ON FUNCTION public.qsvc_verify_meeting_invitation_access(text, uuid, text, text) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.qsvc_verify_meeting_invitation_access(text, uuid, text, text) TO qsvc_meeting_service;

        REVOKE ALL ON FUNCTION public.qsvc_list_meeting_invitations_by_code(text) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.qsvc_list_meeting_invitations_by_code(text) TO qsvc_meeting_service;

        REVOKE ALL ON FUNCTION public.qsvc_meeting_tenant_id(text) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.qsvc_meeting_tenant_id(text) TO qsvc_meeting_service;
    END IF;
END $$;
