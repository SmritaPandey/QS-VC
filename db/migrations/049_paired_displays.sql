CREATE TABLE public.paired_displays (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid REFERENCES public.tenants(id) ON DELETE CASCADE,
    owner_id uuid REFERENCES public.users(id) ON DELETE CASCADE,
    name varchar(80),
    device_hash text NOT NULL UNIQUE,
    pairing_code varchar(10) UNIQUE,
    pairing_expires_at timestamptz,
    mode text NOT NULL DEFAULT 'signage' CHECK (mode IN ('signage', 'presentation')),
    items jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) <= 30),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    session_id uuid,
    offer jsonb,
    answer jsonb,
    ice_servers jsonb,
    session_expires_at timestamptz,
    CHECK (
        (tenant_id IS NULL AND owner_id IS NULL AND name IS NULL AND pairing_code IS NOT NULL AND pairing_expires_at IS NOT NULL)
        OR (tenant_id IS NOT NULL AND owner_id IS NOT NULL AND name IS NOT NULL AND pairing_code IS NULL AND pairing_expires_at IS NULL)
    )
);

CREATE INDEX paired_displays_owner ON public.paired_displays (tenant_id, owner_id);
CREATE INDEX paired_displays_enrollment_expiry ON public.paired_displays (pairing_expires_at) WHERE tenant_id IS NULL;

ALTER TABLE public.paired_displays ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paired_displays FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paired_displays FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.paired_displays TO qsvc_meeting_service;

CREATE POLICY paired_displays_owner ON public.paired_displays
    TO qsvc_meeting_service
    USING (
        tenant_id::text = current_setting('app.current_tenant', true)
        AND owner_id::text = current_setting('app.display_actor', true)
    )
    WITH CHECK (
        tenant_id::text = current_setting('app.current_tenant', true)
        AND owner_id::text = current_setting('app.display_actor', true)
    );

CREATE POLICY paired_displays_device_read ON public.paired_displays FOR SELECT
    TO qsvc_meeting_service USING (device_hash = current_setting('app.display_device', true));
CREATE POLICY paired_displays_device_update ON public.paired_displays FOR UPDATE
    TO qsvc_meeting_service
    USING (device_hash = current_setting('app.display_device', true))
    WITH CHECK (device_hash = current_setting('app.display_device', true));

CREATE POLICY paired_displays_enroll ON public.paired_displays FOR INSERT
    TO qsvc_meeting_service
    WITH CHECK (tenant_id IS NULL AND device_hash = current_setting('app.display_device', true));

CREATE POLICY paired_displays_pair_read ON public.paired_displays FOR SELECT
    TO qsvc_meeting_service
    USING (tenant_id IS NULL AND pairing_code = current_setting('app.display_code', true) AND pairing_expires_at > now());
CREATE POLICY paired_displays_pair_update ON public.paired_displays FOR UPDATE
    TO qsvc_meeting_service
    USING (tenant_id IS NULL AND pairing_code = current_setting('app.display_code', true) AND pairing_expires_at > now())
    WITH CHECK (
        tenant_id::text = current_setting('app.current_tenant', true)
        AND owner_id::text = current_setting('app.display_actor', true)
    );

CREATE POLICY paired_displays_cleanup_read ON public.paired_displays FOR SELECT
    TO qsvc_meeting_service
    USING (
        current_setting('app.display_cleanup', true) = 'on'
        AND pairing_expires_at <= now()
    );
CREATE POLICY paired_displays_cleanup_delete ON public.paired_displays FOR DELETE
    TO qsvc_meeting_service
    USING (current_setting('app.display_cleanup', true) = 'on' AND pairing_expires_at <= now());
