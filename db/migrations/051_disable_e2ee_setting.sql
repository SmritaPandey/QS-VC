-- Signaling notifies the meeting service when a host explicitly turns off end-to-end encryption
-- in an active meeting so recording and live broadcasting stay synchronized with PostgreSQL.
CREATE OR REPLACE FUNCTION public.qsvc_set_meeting_e2ee(code text, required boolean)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
    UPDATE public.meetings SET
        settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{e2eeRequired}', to_jsonb(required), true),
        updated_at = NOW()
    WHERE meeting_code = upper(code) AND status IN ('waiting', 'active');
    RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.qsvc_set_meeting_e2ee(text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qsvc_set_meeting_e2ee(text, boolean) TO qsvc_meeting_service;
