-- Platform-wide SSO runtime configuration editable from the Admin Dashboard.
-- Credentials and signing secrets remain exclusively in server environment variables / secret files.
CREATE TABLE IF NOT EXISTS public.platform_sso_settings (
    id TEXT PRIMARY KEY CHECK (id = 'default'),
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    default_domain TEXT CHECK (default_domain IS NULL OR (default_domain = lower(default_domain) AND length(default_domain) BETWEEN 3 AND 253)),
    allow_password_fallback BOOLEAN NOT NULL DEFAULT TRUE,
    updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.platform_sso_settings (id, enabled, default_domain, allow_password_fallback)
VALUES ('default', FALSE, NULL, TRUE)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.platform_sso_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_sso_settings FORCE ROW LEVEL SECURITY;

CREATE POLICY platform_sso_settings_auth_read ON public.platform_sso_settings
    FOR SELECT TO qsvc_auth_service USING (true);
CREATE POLICY platform_sso_settings_auth_update ON public.platform_sso_settings
    FOR UPDATE TO qsvc_auth_service USING (true) WITH CHECK (id = 'default');

GRANT SELECT, UPDATE ON public.platform_sso_settings TO qsvc_auth_service;

-- Allow removing draft/un-enforced SSO connections from Admin Dashboard & Organisation SSO settings.
GRANT DELETE ON public.sso_connections TO qsvc_auth_service;
