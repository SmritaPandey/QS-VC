ALTER TABLE public.users ADD COLUMN enterprise_workspace_role text
    CHECK (enterprise_workspace_role IN ('owner', 'member'));

CREATE TABLE public.enterprise_workspaces (
    tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id),
    deployment_mode text NOT NULL CHECK (deployment_mode IN ('cloud', 'intranet', 'hybrid')),
    seat_limit integer NOT NULL CHECK (seat_limit BETWEEN 1 AND 100000),
    counterpart_origin text CHECK (length(counterpart_origin) <= 255),
    CHECK ((deployment_mode = 'hybrid') = (counterpart_origin IS NOT NULL))
);

CREATE TABLE public.enterprise_workspace_invitations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.enterprise_workspaces(tenant_id),
    email text NOT NULL CHECK (email = lower(email)),
    role text NOT NULL CHECK (role IN ('owner', 'member')),
    token_hash text NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL DEFAULT (now() + interval '48 hours'),
    UNIQUE (tenant_id, email)
);

CREATE TABLE public.enterprise_workspace_audit (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.enterprise_workspaces(tenant_id),
    actor_id uuid REFERENCES public.users(id),
    target_email text,
    action text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX enterprise_workspace_audit_history
    ON public.enterprise_workspace_audit (tenant_id, occurred_at DESC, id);
CREATE INDEX enterprise_workspace_people
    ON public.users (tenant_id, email) WHERE enterprise_workspace_role IS NOT NULL;
CREATE INDEX vc_session_reports_tenant_started
    ON public.vc_session_reports (tenant_id, started_at);

ALTER TABLE public.enterprise_workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_workspaces FORCE ROW LEVEL SECURITY;
CREATE POLICY enterprise_workspace_auth_tenant ON public.enterprise_workspaces TO qsvc_auth_service
    USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE public.enterprise_workspace_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_workspace_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY enterprise_invitation_auth_tenant ON public.enterprise_workspace_invitations TO qsvc_auth_service
    USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY enterprise_invitation_lookup ON public.enterprise_workspace_invitations FOR SELECT TO qsvc_auth_service
    USING (token_hash = current_setting('app.enterprise_invitation_hash', true));

ALTER TABLE public.enterprise_workspace_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_workspace_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY enterprise_workspace_audit_auth_tenant ON public.enterprise_workspace_audit TO qsvc_auth_service
    USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

GRANT SELECT, INSERT ON public.enterprise_workspaces TO qsvc_auth_service;
GRANT UPDATE (counterpart_origin) ON public.enterprise_workspaces TO qsvc_auth_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.enterprise_workspace_invitations TO qsvc_auth_service;
GRANT SELECT, INSERT ON public.enterprise_workspace_audit TO qsvc_auth_service;
GRANT SELECT ON public.vc_session_reports TO qsvc_auth_service;
