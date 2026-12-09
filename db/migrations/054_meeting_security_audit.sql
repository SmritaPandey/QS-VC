-- Audit trail for in-meeting encryption mode changes and server media service access.
CREATE TABLE IF NOT EXISTS public.meeting_security_audit (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    meeting_code varchar(64) NOT NULL,
    tenant_id uuid NULL,
    actor_user_id text NULL,
    event_type varchar(64) NOT NULL,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_meeting_security_audit_code_created
    ON public.meeting_security_audit (meeting_code, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_meeting_security_audit_tenant_created
    ON public.meeting_security_audit (tenant_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.qsvc_record_meeting_security_audit(
    code text,
    actor text,
    ev text,
    meta jsonb
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
    resolved_tenant uuid;
BEGIN
    SELECT m.tenant_id INTO resolved_tenant
    FROM public.meetings m
    WHERE m.meeting_code = upper(code)
    LIMIT 1;

    INSERT INTO public.meeting_security_audit (meeting_code, tenant_id, actor_user_id, event_type, details)
    VALUES (upper(code), resolved_tenant, NULLIF(actor, ''), ev, COALESCE(meta, '{}'::jsonb));
    RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.qsvc_record_meeting_security_audit(text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qsvc_record_meeting_security_audit(text, text, text, jsonb) TO qsvc_meeting_service;
