import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AUTH_API, getToken } from '../lib/session';
import '../styles/admin-sso.css';
import '../styles/auth-experience.css';

type ReadinessItem = {
    key: string;
    label: string;
    envVar: string;
    configured: boolean;
    required: boolean;
    hint: string;
};

type SsoConnection = {
    id: string;
    tenantId: string;
    tenantName: string;
    domain: string;
    provider: 'oidc' | 'saml' | null;
    verified: boolean;
    tested: boolean;
    enforced: boolean;
    txtName: string;
    txtValue: string;
    redirectUrl: string;
    metadataUrl: string;
};

type Overview = {
    effectiveEnabled: boolean;
    envControlled: boolean;
    settings: {
        enabled: boolean;
        defaultDomain: string | null;
        allowPasswordFallback: boolean;
        updatedAt: string | null;
    };
    readiness: {
        ready: boolean;
        envEnabled: boolean;
        items: ReadinessItem[];
        callbacks: {
            authStart: string;
            authCallback: string;
            webReturn: string;
            personalComplete: string;
        };
    };
    personalProviders: { google: boolean; microsoft: boolean; digilocker: boolean };
    tenants: Array<{ id: string; name: string; slug: string }>;
    connections: SsoConnection[];
};

const oidcFields = [
    ['issuer', 'Issuer URL'],
    ['authorizationUrl', 'Authorization URL'],
    ['tokenUrl', 'Token URL'],
    ['jwksUrl', 'Signing keys URL (JWKS)'],
    ['clientId', 'Client ID'],
    ['clientSecret', 'Client secret'],
] as const;

const SETUP_STEPS = [
    {
        step: '01',
        title: 'Run database migration 059 (and 026 if fresh install)',
        detail: 'Apply db/migrations/026_enterprise_sso.sql and db/migrations/059_admin_sso_settings.sql so sso_connections, user_identities, sso_challenges, and platform_sso_settings tables exist with row-level security enabled.',
    },
    {
        step: '02',
        title: 'Provision your Keycloak broker realm & confidential client',
        detail: 'Create a Keycloak realm (e.g. qsvc) and a confidential OIDC client named qsvc with PKCE S256 enabled and RS256 ID token signing. Paste the Callback URL below into Valid redirect URIs.',
    },
    {
        step: '03',
        title: 'Add required server environment variables (never in Git)',
        detail: 'Set QSVC_KEYCLOAK_ISSUER, QSVC_KEYCLOAK_CLIENT_SECRET, QSVC_SSO_AUTH_URL, and QSVC_SSO_WEB_URL in your server secret manager or .env. Optionally set QSVC_KEYCLOAK_ADMIN_CLIENT_SECRET and QSVC_SSO_IDP_HOSTS for automated provider provisioning.',
    },
    {
        step: '04',
        title: 'Enable SSO using the switch on this dashboard',
        detail: 'Once the readiness checklist below shows Ready, flip Enable SSO on and save. You can keep password fallback enabled while testing so administrators never lose access.',
    },
    {
        step: '05',
        title: 'Verify Enterprise domain ownership via DNS TXT',
        detail: 'Add the Enterprise organisation domain below, copy the generated TXT record name & value into the customer DNS zone, and click Verify DNS record.',
    },
    {
        step: '06',
        title: 'Connect OIDC / SAML 2.0, test login, then enforce',
        detail: 'Register the customer identity provider, run a real test sign-in from /organisation/sso, and enable Enforce SSO only after the test passes. Platform admins always keep emergency fallback access.',
    },
];

function CopyField({ label, value }: { label: string; value: string }) {
    const [copied, setCopied] = useState(false);
    async function copy() {
        try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1800);
        } catch {
            setCopied(false);
        }
    }
    return (
        <div className="admin-sso-copy-field">
            <span>{label}</span>
            <div className="sso-copy-row">
                <code>{value}</code>
                <button type="button" className="sso-copy-btn" onClick={() => void copy()}>
                    <span className="mi mi-sm" aria-hidden="true">{copied ? 'check' : 'content_copy'}</span>
                    {copied ? 'Copied' : 'Copy'}
                </button>
            </div>
        </div>
    );
}

export default function AdminSsoPanel() {
    const [overview, setOverview] = useState<Overview | null>(null);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [alert, setAlert] = useState<{ kind: 'ok' | 'err' | 'warn'; text: string } | null>(null);
    const [draftEnabled, setDraftEnabled] = useState(false);
    const [draftDomain, setDraftDomain] = useState('');
    const [draftFallback, setDraftFallback] = useState(true);
    const [newTenantId, setNewTenantId] = useState('');
    const [newDomain, setNewDomain] = useState('');
    const [openProviderFor, setOpenProviderFor] = useState<string | null>(null);
    const [providerKind, setProviderKind] = useState<'oidc' | 'saml'>('oidc');

    const loadOverview = useCallback(async () => {
        const token = getToken();
        if (!token) return;
        setLoading(true);
        try {
            const response = await fetch(`${AUTH_API}/api/auth/admin/sso/overview`, {
                headers: { Authorization: `Bearer ${token}` },
                cache: 'no-store',
                signal: AbortSignal.timeout(10000),
            });
            const data = await response.json().catch(() => null);
            if (!response.ok || !data?.readiness) {
                setAlert({ kind: 'err', text: data?.error || 'Could not load SSO status and configuration.' });
                return;
            }
            setOverview(data as Overview);
            setDraftEnabled(Boolean(data.settings?.enabled));
            setDraftDomain(String(data.settings?.defaultDomain || ''));
            setDraftFallback(data.settings?.allowPasswordFallback !== false);
            if (Array.isArray(data.tenants) && data.tenants.length > 0 && !newTenantId) {
                setNewTenantId(data.tenants[0].id);
            }
        } catch {
            setAlert({ kind: 'err', text: 'SSO status could not be loaded right now. Check your connection and retry.' });
        } finally {
            setLoading(false);
        }
    }, [newTenantId]);

    useEffect(() => {
        void loadOverview();
    }, [loadOverview]);

    async function saveSettings(event: FormEvent) {
        event.preventDefault();
        setBusy(true);
        setAlert(null);
        try {
            const response = await fetch(`${AUTH_API}/api/auth/admin/sso/settings`, {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    enabled: draftEnabled,
                    defaultDomain: draftDomain.trim() || null,
                    allowPasswordFallback: draftFallback,
                }),
            });
            const data = await response.json().catch(() => null);
            if (!response.ok) {
                setAlert({ kind: 'warn', text: data?.error || 'Could not update SSO settings.' });
                return;
            }
            setAlert({
                kind: 'ok',
                text: draftEnabled
                    ? 'SSO runtime setting enabled and saved.'
                    : 'SSO settings saved. SSO remains off until enabled.',
            });
            await loadOverview();
        } catch {
            setAlert({ kind: 'err', text: 'Could not reach the SSO configuration endpoint.' });
        } finally {
            setBusy(false);
        }
    }

    async function addConnection(event: FormEvent) {
        event.preventDefault();
        if (!newTenantId || !newDomain.trim()) return;
        setBusy(true);
        setAlert(null);
        try {
            const response = await fetch(`${AUTH_API}/api/auth/admin/sso/connections`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ tenantId: newTenantId, domain: newDomain.trim().toLowerCase() }),
            });
            const data = await response.json().catch(() => null);
            if (!response.ok) {
                setAlert({ kind: 'err', text: data?.error || 'Could not add domain connection.' });
                return;
            }
            setNewDomain('');
            setAlert({ kind: 'ok', text: `Added ${data.domain}. Publish its DNS TXT record, then verify.` });
            await loadOverview();
        } catch {
            setAlert({ kind: 'err', text: 'Could not add domain connection right now.' });
        } finally {
            setBusy(false);
        }
    }

    async function verifyConnection(conn: SsoConnection) {
        setBusy(true);
        setAlert(null);
        try {
            const response = await fetch(`${AUTH_API}/api/auth/admin/sso/connections/${encodeURIComponent(conn.id)}/verify`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ tenantId: conn.tenantId }),
            });
            const data = await response.json().catch(() => null);
            if (!response.ok) {
                setAlert({ kind: 'warn', text: data?.error || 'DNS TXT record could not be verified yet.' });
                return;
            }
            setAlert({ kind: 'ok', text: `Domain ${conn.domain} verified successfully.` });
            await loadOverview();
        } catch {
            setAlert({ kind: 'err', text: 'Verification request failed.' });
        } finally {
            setBusy(false);
        }
    }

    async function saveProvider(event: FormEvent<HTMLFormElement>, conn: SsoConnection) {
        event.preventDefault();
        setBusy(true);
        setAlert(null);
        try {
            const fields = new FormData(event.currentTarget);
            const file = fields.get('metadata');
            let body: Record<string, unknown>;
            if (providerKind === 'saml') {
                if (!(file instanceof File) || !file.size || file.size > 80000) {
                    setAlert({ kind: 'warn', text: 'Choose a valid SAML XML metadata file up to 80 KB.' });
                    setBusy(false);
                    return;
                }
                body = { tenantId: conn.tenantId, provider: 'saml', metadata: await file.text() };
            } else {
                body = {
                    tenantId: conn.tenantId,
                    provider: 'oidc',
                    ...Object.fromEntries(oidcFields.map(([name]) => [name, fields.get(name)])),
                };
            }
            const response = await fetch(`${AUTH_API}/api/auth/admin/sso/connections/${encodeURIComponent(conn.id)}/provider`, {
                method: 'PUT',
                headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const data = await response.json().catch(() => null);
            if (!response.ok) {
                setAlert({ kind: 'err', text: data?.error || 'Could not save identity provider.' });
                return;
            }
            setOpenProviderFor(null);
            setAlert({ kind: 'ok', text: `Saved ${providerKind.toUpperCase()} provider for ${conn.domain}. Run a test sign-in before enforcing.` });
            await loadOverview();
        } catch {
            setAlert({ kind: 'err', text: 'Provider configuration request failed.' });
        } finally {
            setBusy(false);
        }
    }

    async function toggleEnforcement(conn: SsoConnection, enforced: boolean) {
        setBusy(true);
        setAlert(null);
        try {
            const response = await fetch(`${AUTH_API}/api/auth/admin/sso/connections/${encodeURIComponent(conn.id)}/enforcement`, {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ tenantId: conn.tenantId, enforced }),
            });
            const data = await response.json().catch(() => null);
            if (!response.ok) {
                setAlert({ kind: 'warn', text: data?.error || 'Could not update SSO enforcement.' });
                return;
            }
            setAlert({ kind: 'ok', text: enforced ? `SSO is now required for ${conn.domain}.` : `SSO enforcement paused for ${conn.domain}.` });
            await loadOverview();
        } catch {
            setAlert({ kind: 'err', text: 'Could not update SSO enforcement.' });
        } finally {
            setBusy(false);
        }
    }

    async function removeConnection(conn: SsoConnection) {
        setBusy(true);
        setAlert(null);
        try {
            const response = await fetch(`${AUTH_API}/api/auth/admin/sso/connections/${encodeURIComponent(conn.id)}?tenantId=${encodeURIComponent(conn.tenantId)}`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${getToken()}` },
            });
            const data = await response.json().catch(() => null);
            if (!response.ok) {
                setAlert({ kind: 'warn', text: data?.error || 'Could not remove domain connection.' });
                return;
            }
            setAlert({ kind: 'ok', text: `Removed domain connection ${conn.domain}.` });
            await loadOverview();
        } catch {
            setAlert({ kind: 'err', text: 'Could not remove domain connection.' });
        } finally {
            setBusy(false);
        }
    }

    const statusBadge = overview?.effectiveEnabled
        ? { label: 'SSO Active', cls: 'is-ok' }
        : overview?.readiness.ready
            ? { label: 'Ready to Enable', cls: 'is-warn' }
            : { label: 'Setup Required', cls: '' };

    return (
        <div className="admin-sso-panel">
            <header className="admin-sso-header">
                <div>
                    <h2>Single Sign-On (SSO) Control Center</h2>
                    <p>Enable OIDC &amp; SAML 2.0 federation, verify server readiness without exposing secrets, and manage Enterprise domain connections.</p>
                </div>
                <div className="sso-status-pills">
                    <span className={`sso-pill ${statusBadge.cls}`}>{statusBadge.label}</span>
                    {overview?.envControlled && <span className="sso-pill is-ok">Enabled via env</span>}
                    <button type="button" className="admin-btn admin-btn--secondary admin-btn--compact" disabled={loading || busy} onClick={() => void loadOverview()}>
                        <span className="mi mi-sm" aria-hidden="true">refresh</span>
                        Refresh
                    </button>
                </div>
            </header>

            {alert && (
                <div role={alert.kind === 'ok' ? 'status' : 'alert'} className={`auth-alert auth-alert--${alert.kind === 'ok' ? 'success' : alert.kind === 'warn' ? 'warning' : 'error'}`}>
                    <span className="mi" aria-hidden="true">{alert.kind === 'ok' ? 'check_circle' : alert.kind === 'warn' ? 'warning' : 'error'}</span>
                    <div className="auth-alert-copy"><span>{alert.text}</span></div>
                </div>
            )}

            <section className="admin-sso-card" aria-labelledby="sso-arch-title">
                <h3 id="sso-arch-title">SSO System Architecture</h3>
                <p>QS-VC keeps identity federation modular so you can enable SSO later without changing user accounts or meeting encryption.</p>
                <div className="sso-flow-diagram" aria-label="SSO authentication flow">
                    <span className="sso-flow-node">Browser / App</span>
                    <span className="sso-flow-arrow" aria-hidden="true">→</span>
                    <span className="sso-flow-node">Auth API + PKCE S256</span>
                    <span className="sso-flow-arrow" aria-hidden="true">→</span>
                    <span className="sso-flow-node">__Host- Cookie Binding</span>
                    <span className="sso-flow-arrow" aria-hidden="true">→</span>
                    <span className="sso-flow-node">Keycloak Broker</span>
                    <span className="sso-flow-arrow" aria-hidden="true">→</span>
                    <span className="sso-flow-node">Customer IdP (OIDC / SAML)</span>
                    <span className="sso-flow-arrow" aria-hidden="true">→</span>
                    <span className="sso-flow-node">Signed EdDSA Session + RLS</span>
                </div>
            </section>

            <div className="admin-sso-grid">
                <section className="admin-sso-card" aria-labelledby="sso-enable-title">
                    <h3 id="sso-enable-title">Enable / Configure Runtime Policy</h3>
                    <form className="admin-sso-form" onSubmit={event => void saveSettings(event)}>
                        <label className="admin-sso-switch">
                            <input
                                type="checkbox"
                                checked={draftEnabled || Boolean(overview?.envControlled)}
                                disabled={busy || loading || Boolean(overview?.envControlled)}
                                onChange={event => setDraftEnabled(event.target.checked)}
                            />
                            <span>
                                <strong>Enable Organisation SSO</strong>
                                <small>{overview?.envControlled
                                    ? 'Locked ON by QSVC_SSO_ENABLED=true environment flag.'
                                    : overview?.readiness.ready
                                        ? 'All required server prerequisites are present. Toggle ON and save to activate.'
                                        : 'Complete the required server environment items before turning this on.'}</small>
                            </span>
                        </label>

                        <label className="admin-sso-switch">
                            <input
                                type="checkbox"
                                checked={draftFallback}
                                disabled={busy || loading}
                                onChange={event => setDraftFallback(event.target.checked)}
                            />
                            <span>
                                <strong>Allow password fallback for non-enforced accounts</strong>
                                <small>Recommended during rollout. Platform admins always keep emergency fallback access.</small>
                            </span>
                        </label>

                        <div className="auth-field">
                            <label htmlFor="admin-sso-default-domain">Default on-prem organisation domain (optional)</label>
                            <input
                                id="admin-sso-default-domain"
                                className="form-input"
                                value={draftDomain}
                                onChange={event => setDraftDomain(event.target.value)}
                                placeholder="corp.example.com"
                                maxLength={253}
                                disabled={busy || loading}
                            />
                        </div>

                        <button type="submit" className="admin-btn admin-btn--primary" disabled={busy || loading}>
                            {busy ? 'Saving…' : 'Save SSO settings'}
                        </button>
                    </form>
                </section>

                <section className="admin-sso-card" aria-labelledby="sso-personal-title">
                    <h3 id="sso-personal-title">External Sign-In Providers</h3>
                    <p>Controlled via server credentials so secrets never touch the browser or database.</p>
                    <ul className="admin-sso-checklist">
                        <li>
                            <span><strong>Google OAuth / OIDC</strong><small>QSVC_GOOGLE_CLIENT_ID / SECRET</small></span>
                            <span className={`sso-pill${overview?.personalProviders.google ? ' is-ok' : ''}`}>{overview?.personalProviders.google ? 'Enabled' : 'Off'}</span>
                        </li>
                        <li>
                            <span><strong>Microsoft (Consumers)</strong><small>QSVC_MICROSOFT_CLIENT_ID / SECRET</small></span>
                            <span className={`sso-pill${overview?.personalProviders.microsoft ? ' is-ok' : ''}`}>{overview?.personalProviders.microsoft ? 'Enabled' : 'Off'}</span>
                        </li>
                        <li>
                            <span><strong>DigiLocker Verification</strong><small>QSVC_DIGILOCKER_CLIENT_ID / SECRET</small></span>
                            <span className={`sso-pill${overview?.personalProviders.digilocker ? ' is-ok' : ''}`}>{overview?.personalProviders.digilocker ? 'Enabled' : 'Off'}</span>
                        </li>
                    </ul>
                </section>
            </div>

            <section className="admin-sso-card" aria-labelledby="sso-readiness-title">
                <h3 id="sso-readiness-title">Server Prerequisites Readiness</h3>
                <p>Shows only configuration status (never secret values). Configure missing keys in your server environment.</p>
                {loading && !overview ? (
                    <p role="status">Checking server readiness…</p>
                ) : (
                    <ul className="admin-sso-checklist">
                        {overview?.readiness.items.map(item => (
                            <li key={item.key}>
                                <div>
                                    <strong>{item.label} {item.required && <span className="admin-sso-req">Required</span>}</strong>
                                    <code>{item.envVar}</code>
                                    <small>{item.hint}</small>
                                </div>
                                <span className={`sso-pill${item.configured ? ' is-ok' : item.required ? ' is-warn' : ''}`}>
                                    {item.configured ? 'Configured' : 'Missing'}
                                </span>
                            </li>
                        ))}
                    </ul>
                )}
            </section>

            {overview && (
                <section className="admin-sso-card" aria-labelledby="sso-callbacks-title">
                    <h3 id="sso-callbacks-title">Callback &amp; Redirect URLs</h3>
                    <p>Register these exact URLs inside your Keycloak realm and OAuth/OIDC provider consoles.</p>
                    <div className="admin-sso-callbacks">
                        <CopyField label="SSO Auth Start URL" value={overview.readiness.callbacks.authStart} />
                        <CopyField label="SSO Auth Callback URL (Redirect URI)" value={overview.readiness.callbacks.authCallback} />
                        <CopyField label="Web Completion URL" value={overview.readiness.callbacks.webReturn} />
                        <CopyField label="Personal OAuth Completion URL" value={overview.readiness.callbacks.personalComplete} />
                    </div>
                </section>
            )}

            <section className="admin-sso-card" aria-labelledby="sso-connections-title">
                <h3 id="sso-connections-title">Enterprise Domain Connections</h3>
                <p>Register verified domains for Enterprise organisations, attach OIDC or SAML 2.0 providers, and enforce SSO safely.</p>
                <form className="admin-sso-add-domain" onSubmit={event => void addConnection(event)}>
                    <select
                        className="form-input"
                        aria-label="Enterprise organisation"
                        value={newTenantId}
                        onChange={event => setNewTenantId(event.target.value)}
                        required
                    >
                        {!overview?.tenants.length && <option value="">No Enterprise organisations yet</option>}
                        {overview?.tenants.map(tenant => (
                            <option key={tenant.id} value={tenant.id}>{tenant.name} ({tenant.slug})</option>
                        ))}
                    </select>
                    <input
                        className="form-input"
                        aria-label="Domain name"
                        placeholder="company.example.com"
                        value={newDomain}
                        onChange={event => setNewDomain(event.target.value)}
                        maxLength={253}
                        required
                    />
                    <button type="submit" className="admin-btn admin-btn--primary" disabled={busy || !overview?.tenants.length}>
                        Add domain
                    </button>
                </form>

                {overview && overview.connections.length === 0 && (
                    <p className="auth-field-help" style={{ marginTop: 12 }}>No Enterprise domains registered yet. Add one above to generate its DNS verification record.</p>
                )}

                <div className="admin-sso-connections">
                    {overview?.connections.map(conn => (
                        <article key={conn.id} className="admin-sso-conn">
                            <div className="admin-sso-conn-head">
                                <div>
                                    <h4>{conn.domain}</h4>
                                    <small>{conn.tenantName}</small>
                                </div>
                                <div className="sso-status-pills">
                                    <span className={`sso-pill${conn.verified ? ' is-ok' : ' is-warn'}`}>{conn.verified ? 'DNS Verified' : 'Pending DNS'}</span>
                                    <span className={`sso-pill${conn.provider ? ' is-ok' : ''}`}>{conn.provider ? conn.provider.toUpperCase() : 'No IdP'}</span>
                                    <span className={`sso-pill${conn.tested ? ' is-ok' : ''}`}>{conn.tested ? 'Tested' : 'Untested'}</span>
                                    {conn.enforced && <span className="sso-pill is-ok">Enforced</span>}
                                </div>
                            </div>

                            {!conn.verified && (
                                <div className="admin-sso-conn-body">
                                    <CopyField label="DNS TXT Record Name" value={conn.txtName} />
                                    <CopyField label="DNS TXT Record Value" value={conn.txtValue} />
                                    <div className="admin-sso-conn-actions">
                                        <button type="button" className="admin-btn admin-btn--primary admin-btn--compact" disabled={busy} onClick={() => void verifyConnection(conn)}>
                                            Verify DNS TXT
                                        </button>
                                        <button type="button" className="admin-btn admin-btn--secondary admin-btn--compact" disabled={busy} onClick={() => void removeConnection(conn)}>
                                            Remove
                                        </button>
                                    </div>
                                </div>
                            )}

                            {conn.verified && (
                                <div className="admin-sso-conn-body">
                                    <CopyField label="Broker Callback URL" value={conn.redirectUrl} />
                                    {conn.provider === 'saml' && (
                                        <a className="public-text-link" href={conn.metadataUrl} target="_blank" rel="noreferrer">Open SAML SP Metadata</a>
                                    )}
                                    <div className="admin-sso-conn-actions">
                                        {!conn.provider && (
                                            <button type="button" className="admin-btn admin-btn--primary admin-btn--compact" onClick={() => setOpenProviderFor(openProviderFor === conn.id ? null : conn.id)}>
                                                {openProviderFor === conn.id ? 'Close provider form' : 'Configure OIDC / SAML'}
                                            </button>
                                        )}
                                        {conn.provider && (
                                            <button
                                                type="button"
                                                className={`admin-btn admin-btn--compact ${conn.enforced ? 'admin-btn--secondary' : 'admin-btn--primary'}`}
                                                disabled={busy || (!conn.enforced && !conn.tested)}
                                                onClick={() => void toggleEnforcement(conn, !conn.enforced)}
                                            >
                                                {conn.enforced ? 'Pause enforcement' : 'Enforce SSO'}
                                            </button>
                                        )}
                                        {!conn.enforced && (
                                            <button type="button" className="admin-btn admin-btn--secondary admin-btn--compact" disabled={busy} onClick={() => void removeConnection(conn)}>
                                                Remove
                                            </button>
                                        )}
                                    </div>

                                    {openProviderFor === conn.id && !conn.provider && (
                                        <form className="admin-sso-provider-form" onSubmit={event => void saveProvider(event, conn)}>
                                            <div className="auth-field">
                                                <label>Protocol</label>
                                                <select className="form-input" value={providerKind} onChange={event => setProviderKind(event.target.value as 'oidc' | 'saml')}>
                                                    <option value="oidc">OpenID Connect (OIDC)</option>
                                                    <option value="saml">SAML 2.0 XML Metadata</option>
                                                </select>
                                            </div>
                                            {providerKind === 'saml' ? (
                                                <div className="auth-field">
                                                    <label>IdP Metadata XML (max 80 KB)</label>
                                                    <input className="form-input" name="metadata" type="file" accept=".xml,application/xml,text/xml" required />
                                                </div>
                                            ) : oidcFields.map(([name, label]) => (
                                                <div className="auth-field" key={name}>
                                                    <label>{label}</label>
                                                    <input
                                                        className="form-input"
                                                        name={name}
                                                        type={name === 'clientSecret' ? 'password' : name === 'clientId' ? 'text' : 'url'}
                                                        autoComplete="off"
                                                        required
                                                    />
                                                </div>
                                            ))}
                                            <button type="submit" className="admin-btn admin-btn--primary" disabled={busy}>
                                                {busy ? 'Saving provider…' : 'Save identity provider'}
                                            </button>
                                        </form>
                                    )}
                                </div>
                            )}
                        </article>
                    ))}
                </div>
            </section>

            <section className="admin-sso-card" aria-labelledby="sso-steps-title">
                <h3 id="sso-steps-title">How to Enable SSO — Step-by-Step Guide</h3>
                <ol className="admin-sso-steps">
                    {SETUP_STEPS.map(item => (
                        <li key={item.step}>
                            <span className="admin-sso-step-num">{item.step}</span>
                            <div>
                                <strong>{item.title}</strong>
                                <p>{item.detail}</p>
                            </div>
                        </li>
                    ))}
                </ol>
            </section>
        </div>
    );
}
