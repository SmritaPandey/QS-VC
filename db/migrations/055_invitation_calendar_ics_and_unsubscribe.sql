-- ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
-- 055_invitation_calendar_ics_and_unsubscribe.sql
-- Calendar ICS sequence tracking and external email unsubscribe compliance.
-- ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

ALTER TABLE public.meeting_invitations
    ADD COLUMN IF NOT EXISTS invitation_sequence INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS public.meeting_email_unsubscribes (
    email VARCHAR(255) PRIMARY KEY,
    reason TEXT NULL,
    unsubscribed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_meeting_email_unsubscribes_at
    ON public.meeting_email_unsubscribes (unsubscribed_at DESC);

CREATE OR REPLACE FUNCTION public.qsvc_is_email_unsubscribed(p_email text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.meeting_email_unsubscribes
        WHERE email = lower(btrim(p_email))
    );
$$;

CREATE OR REPLACE FUNCTION public.qsvc_unsubscribe_external_email(
    p_email text,
    p_reason text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    clean_email varchar(255);
BEGIN
    clean_email := lower(btrim(COALESCE(p_email, '')));
    IF clean_email = '' OR position('@' IN clean_email) = 0 THEN
        RETURN FALSE;
    END IF;

    INSERT INTO public.meeting_email_unsubscribes (email, reason, unsubscribed_at)
    VALUES (clean_email, NULLIF(btrim(COALESCE(p_reason, '')), ''), NOW())
    ON CONFLICT (email) DO UPDATE
    SET unsubscribed_at = NOW(),
        reason = COALESCE(NULLIF(btrim(EXCLUDED.reason), ''), meeting_email_unsubscribes.reason);

    RETURN TRUE;
END;
$$;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qsvc_meeting_service') THEN
        GRANT SELECT, INSERT, DELETE ON public.meeting_email_unsubscribes TO qsvc_meeting_service;

        REVOKE ALL ON FUNCTION public.qsvc_is_email_unsubscribed(text) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.qsvc_is_email_unsubscribed(text) TO qsvc_meeting_service;

        REVOKE ALL ON FUNCTION public.qsvc_unsubscribe_external_email(text, text) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.qsvc_unsubscribe_external_email(text, text) TO qsvc_meeting_service;
    END IF;
END $$;
