-- Older restores may retain the migration ledger but lose column or function
-- grants. Restore the existing invitation contract without table-wide SELECT.
GRANT SELECT (id, tenant_id, display_name, email, avatar_url, is_active)
    ON public.users TO qsvc_meeting_service;

REVOKE ALL ON FUNCTION
    public.qsvc_meeting_by_code(text),
    public.qsvc_list_meeting_invitations_by_code(text),
    public.qsvc_meeting_tenant_id(text),
    public.qsvc_validate_guest_token(text, text),
    public.qsvc_increment_guest_token_use(uuid)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
    public.qsvc_meeting_by_code(text),
    public.qsvc_list_meeting_invitations_by_code(text),
    public.qsvc_meeting_tenant_id(text),
    public.qsvc_validate_guest_token(text, text),
    public.qsvc_increment_guest_token_use(uuid)
    TO qsvc_meeting_service;
