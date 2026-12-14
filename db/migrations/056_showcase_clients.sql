-- ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
-- 056_showcase_clients.sql
-- Multi-industry showcase clients & customers managed from the Admin portal
-- and displayed in the Homepage orbital Mady ecosystem section.
-- ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

CREATE TABLE IF NOT EXISTS public.showcase_clients (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name varchar(100) NOT NULL,
    industry varchar(80) NOT NULL,
    tagline varchar(240) NOT NULL DEFAULT '',
    icon_name varchar(64) NOT NULL DEFAULT 'corporate_fare',
    logo_data_url text NULL,
    accent_color varchar(7) NOT NULL DEFAULT '#006d77',
    website_url varchar(512) NULL,
    sort_order integer NOT NULL DEFAULT 0,
    is_active boolean NOT NULL DEFAULT true,
    created_by uuid NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_showcase_clients_active_order
    ON public.showcase_clients (is_active, sort_order ASC, created_at ASC);

INSERT INTO public.showcase_clients (
    name, industry, tagline, icon_name, accent_color, sort_order, is_active
)
SELECT v.name, v.industry, v.tagline, v.icon_name, v.accent_color, v.sort_order, true
FROM (
    VALUES
        ('Sovereign Councils', 'Government & Defence', 'Air-gapped Polycom rooms and FIPS 203 executive briefings.', 'gavel', '#006d77', 10),
        ('Apex Treasury', 'FinTech & Banking', 'Post-quantum custody calls with verifiable identity checks.', 'account_balance', '#0b8a6f', 20),
        ('MedGrid Clinical', 'Healthcare', 'End-to-end encrypted consultations and hospital tumour boards.', 'local_hospital', '#0284c7', 30),
        ('National Open Campus', 'Education & Research', 'Live multi-language lectures and collaborative whiteboards.', 'school', '#7c3aed', 40),
        ('Pulsewire Media', 'Media & Broadcast', 'Low-latency remote guest stages routed straight to CDN.', 'tv', '#d97706', 50),
        ('VectorCore Plants', 'Manufacturing & Supply', 'Cross-plant operations reviews from browser or floor terminal.', 'factory', '#dc2626', 60)
) AS v(name, industry, tagline, icon_name, accent_color, sort_order)
WHERE NOT EXISTS (SELECT 1 FROM public.showcase_clients LIMIT 1);

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qsvc_auth_service') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.showcase_clients TO qsvc_auth_service;
    END IF;
END $$;
