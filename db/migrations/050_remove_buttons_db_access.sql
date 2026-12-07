-- Database grants and helpers for permanent remove/delete and user suspension actions.

GRANT DELETE ON public.meetings, public.webinar_registrations TO qsvc_meeting_service;
GRANT DELETE ON public.users TO qsvc_auth_service;

-- Platform Super Admin account lifecycle control: suspend, reactivate, or permanently delete a user.
CREATE OR REPLACE FUNCTION public.qsvc_platform_manage_user(
    p_actor_id uuid,
    p_target_user_id uuid,
    p_action text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    u RECORD;
BEGIN
    IF p_action NOT IN ('suspend', 'reactivate', 'delete') THEN
        RETURN jsonb_build_object('ok', false, 'error', 'Unsupported account action.', 'status', 400);
    END IF;
    IF p_actor_id = p_target_user_id THEN
        RETURN jsonb_build_object('ok', false, 'error', 'You cannot suspend or remove your own signed-in administrator account.', 'status', 409);
    END IF;

    SELECT id, email, role, is_active, tenant_id
    INTO u
    FROM public.users
    WHERE id = p_target_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'error', 'User not found.', 'status', 404);
    END IF;

    IF u.role = 'admin' THEN
        RETURN jsonb_build_object('ok', false, 'error', 'Platform administrator accounts cannot be suspended or removed from this directory.', 'status', 409);
    END IF;

    IF p_action = 'suspend' THEN
        UPDATE public.users
        SET is_active = false,
            preferences = COALESCE(preferences, '{}'::jsonb) - '_authSessionId' - '_authSessionIds',
            updated_at = NOW()
        WHERE id = u.id;
        RETURN jsonb_build_object('ok', true, 'userId', u.id, 'email', u.email, 'status', 'suspended');
    END IF;

    IF p_action = 'reactivate' THEN
        UPDATE public.users
        SET is_active = true,
            updated_at = NOW()
        WHERE id = u.id;
        RETURN jsonb_build_object('ok', true, 'userId', u.id, 'email', u.email, 'status', 'active');
    END IF;

    -- Clean up non-cascade foreign keys atomically before removing the user record.
    UPDATE public.enterprise_access_terms SET approved_by = p_actor_id WHERE approved_by = u.id;
    UPDATE public.enterprise_workspace_audit SET actor_id = NULL WHERE actor_id = u.id;
    UPDATE public.enterprise_workspace_audit SET target_user_id = NULL WHERE target_user_id = u.id;
    UPDATE public.business_workspace_audit SET actor_id = NULL WHERE actor_id = u.id;
    UPDATE public.business_workspace_audit SET target_user_id = NULL WHERE target_user_id = u.id;
    UPDATE public.enterprise_groups SET created_by = NULL WHERE created_by = u.id;
    UPDATE public.business_workspaces SET created_by = NULL WHERE created_by = u.id;
    UPDATE public.business_workspace_members SET added_by = NULL WHERE added_by = u.id;
    DELETE FROM public.enterprise_workspace_invitations WHERE invited_by = u.id OR accepted_user_id = u.id;
    DELETE FROM public.business_workspace_invitations WHERE invited_by = u.id OR accepted_user_id = u.id;
    DELETE FROM public.webinars WHERE owner_id = u.id;
    DELETE FROM public.users WHERE id = u.id;

    RETURN jsonb_build_object('ok', true, 'userId', u.id, 'email', u.email, 'deleted', true);
END;
$$;

REVOKE ALL ON FUNCTION public.qsvc_platform_manage_user(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qsvc_platform_manage_user(uuid, uuid, text) TO qsvc_auth_service;
