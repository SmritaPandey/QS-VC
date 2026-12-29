import ActionContents from '../components/ActionContents';
import SelectionInput from '../components/SelectionInput';
import { useEffect, useState, type FormEvent } from 'react';
import { Link, Navigate } from 'react-router-dom';
import PersonalSignInButtons from '../components/PersonalSignInButtons';
import SiteNav from '../components/SiteNav';
import SiteFooter from '../components/SiteFooter';
import { useSession } from '../lib/use-session';
import { browserProof, SignInRequestError, ssoRequest } from '../lib/sso';
import '../styles/organisation-sso.css';
import '../styles/auth-experience.css';

type Connection = {
    id: string; domain: string; verified: boolean; tested: boolean; enforced: boolean;
    provider: 'oidc' | 'saml' | null; txtName: string; txtValue: string; metadataUrl: string; redirectUrl: string;
};
const oidcFields = [
    ['issuer', 'Issuer URL'], ['authorizationUrl', 'Authorisation URL'], ['tokenUrl', 'Token URL'],
    ['jwksUrl', 'Signing keys URL (JWKS)'], ['clientId', 'Client ID'], ['clientSecret', 'Client secret'],
];

function CopyRow({ label, value }: { label: string; value: string }) {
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
    return <div className="auth-field">
        <label>{label}</label>
        <div className="sso-copy-row">
            <code>{value}</code>
            <button type="button" className="sso-copy-btn" onClick={() => void copy()}>
                <span className="mi mi-sm" aria-hidden="true">{copied ? 'check' : 'content_copy'}</span>
                {copied ? 'Copied' : 'Copy'}
            </button>
        </div>
    </div>;
}

export default function OrganisationSso() {
    const session = useSession();
    const [connections, setConnections] = useState<Connection[]>([]);
    const [admin, setAdmin] = useState(false);
    const [link, setLink] = useState(false);
    const [digilocker, setDigilocker] = useState(false);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState('');
    const [error, setError] = useState('');

    async function refresh() {
        const settings = await ssoRequest<{ admin: boolean; link: boolean }>('availability', 'GET', undefined, true);
        setAdmin(settings.admin); setLink(settings.link);
        if (settings.admin) setConnections((await ssoRequest<{ connections: Connection[] }>('connections', 'GET', undefined, true)).connections);
    }
    const accountId = session.profile?.id;
    useEffect(() => {
        if (!accountId) return;
        setLoading(true);
        Promise.all([
            refresh(),
            ssoRequest<{ enabled: boolean }>('digilocker/status').then(result => setDigilocker(result.enabled)),
        ]).catch(() => setError('Sign-in settings could not be loaded.')).finally(() => setLoading(false));
    }, [accountId]);

    async function run(action: () => Promise<void>) {
        if (busy) return;
        setBusy(true); setError(''); setNotice('');
        try { await action(); } catch (reason) { setError(reason instanceof SignInRequestError ? reason.message : 'The change could not be completed. Try again.'); }
        finally { setBusy(false); }
    }
    const save = (path: string, method: string, body?: object) => run(async () => {
        await ssoRequest(path, method, body, true);
        await refresh();
        setNotice('Settings updated.');
    });
    const navigateTo = (path: string, body: object = {}) => run(async () => {
        const { url } = await ssoRequest<{ url: string }>(path, 'POST', body, true);
        window.location.assign(url);
    });
    function configure(event: FormEvent<HTMLFormElement>, connection: Connection) {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        void run(async () => {
            const file = fields.get('metadata');
            if (fields.get('provider') === 'saml' && (!(file instanceof File) || !file.size || file.size > 80000)) {
                setError('Choose a SAML XML file up to 80 KB.');
                return;
            }
            const body = fields.get('provider') === 'saml' && file instanceof File
                ? { provider: 'saml', metadata: await file.text() }
                : { provider: 'oidc', ...Object.fromEntries(oidcFields.map(([name]) => [name, fields.get(name)])) };
            await ssoRequest(`connections/${connection.id}/provider`, 'PUT', body, true);
            await refresh();
            setNotice('Identity provider saved. Test it before requiring SSO.');
        });
    }

    if (session.status === 'anonymous') return <Navigate to="/login?next=%2Forganisation%2Fsso" replace />;
    return <div className="public-site auth-experience">
        <SiteNav />
        <main id="main-content" className="public-container organisation-sso">
            <Link className="public-text-link" to="/app">← Back to meetings</Link>
            <div className="auth-card-header" style={{ marginTop: 12 }}>
                <span className="auth-eyebrow"><span className="mi" aria-hidden="true">passkey</span>Identity &amp; SSO</span>
                <h1>Sign-in settings</h1>
                <p>Manage linked sign-in providers and Enterprise Single Sign-On (OIDC / SAML 2.0).</p>
            </div>
            {session.profile?.isPlatformAdmin && (
                <div role="status" className="auth-alert auth-alert--info">
                    <span className="mi" aria-hidden="true">admin_panel_settings</span>
                    <div className="auth-alert-copy">
                        <strong>Platform Administrator</strong>
                        <span>Enable SSO platform-wide, inspect server readiness, and manage every Enterprise domain from the <Link to="/admin">Admin Dashboard → Single sign-on</Link> tab.</span>
                    </div>
                </div>
            )}
            {loading && !error && <p role="status">Loading sign-in settings…</p>}
            {error && <div role="alert" className="auth-alert auth-alert--error"><span className="mi" aria-hidden="true">error</span><div className="auth-alert-copy"><strong>Action failed</strong><span>{error}</span></div></div>}
            {notice && <div role="status" className="auth-alert auth-alert--success"><span className="mi" aria-hidden="true">check_circle</span><div className="auth-alert-copy"><strong>Saved</strong><span>{notice}</span></div></div>}
            {!loading && !admin && !link && !digilocker && !session.profile?.isPlatformAdmin && (
                <div className="auth-card public-auth-form">
                    <p>Organisation SSO settings are available to Enterprise administrators. Personal sign-in methods appear below when enabled on this server.</p>
                </div>
            )}
            {link && <section className="public-auth-form auth-card">
                <h2>Link your organisation account</h2>
                <p>Verify your organisation identity while signed in to keep using this QS-VC account with SSO.</p>
                <button type="button" className="public-primary qsvc-action auth-submit-btn" disabled={busy} onClick={() => void navigateTo('link')}><ActionContents>Verify my organisation sign-in</ActionContents></button>
            </section>}
            {admin && <form className="public-auth-form auth-card" onSubmit={event => {
                event.preventDefault();
                void save('connections', 'POST', { domain: new FormData(event.currentTarget).get('domain') });
            }}>
                <h2>Add an organisation domain</h2>
                <div className="auth-field">
                    <label htmlFor="sso-new-domain">Organisation domain</label>
                    <input id="sso-new-domain" className="input-meeting-code" name="domain" placeholder="example.com" maxLength={253} required />
                </div>
                <button className="public-primary qsvc-action auth-submit-btn" disabled={busy}><ActionContents>Add domain</ActionContents></button>
            </form>}
            {admin && connections.map(connection => <section key={connection.id} className="public-auth-form auth-card">
                <div className="auth-card-header">
                    <h2>{connection.domain}</h2>
                    <div className="sso-status-pills">
                        <span className={`sso-pill${connection.verified ? ' is-ok' : ' is-warn'}`}>{connection.verified ? 'DNS Verified' : 'Awaiting DNS'}</span>
                        <span className={`sso-pill${connection.provider ? ' is-ok' : ''}`}>{connection.provider ? connection.provider.toUpperCase() : 'No provider yet'}</span>
                        <span className={`sso-pill${connection.tested ? ' is-ok' : ''}`}>{connection.tested ? 'Tested' : 'Not tested'}</span>
                        {connection.enforced && <span className="sso-pill is-ok">SSO Enforced</span>}
                    </div>
                </div>
                {!connection.verified && <>
                    <p>Step 1: Add this DNS TXT record at your domain provider, then click Verify DNS record.</p>
                    <CopyRow label="TXT record name" value={connection.txtName} />
                    <CopyRow label="TXT record value" value={connection.txtValue} />
                    <button type="button" className="qsvc-action qsvc-action--secondary" disabled={busy}
                        onClick={() => void save(`connections/${connection.id}/verify`, 'POST', {})}><ActionContents>Verify DNS record</ActionContents></button>
                </>}
                {connection.verified && <>
                    <CopyRow label="Callback / redirect URL (paste into your IdP)" value={connection.redirectUrl} />
                    {connection.provider === 'saml' && <a className="public-text-link" href={connection.metadataUrl} target="_blank" rel="noreferrer">Open SAML SP metadata descriptor</a>}
                    {!connection.provider && <ProviderForm configure={event => configure(event, connection)} busy={busy} />}
                    {connection.provider && <>
                        <form className="organisation-sso-fields" onSubmit={event => {
                            event.preventDefault();
                            void navigateTo(`connections/${connection.id}/test`, { email: new FormData(event.currentTarget).get('email') });
                        }}>
                            <div className="auth-field">
                                <label>Test account email</label>
                                <input className="input-meeting-code" type="email" name="email" required maxLength={255}
                                    defaultValue={session.profile?.email.endsWith(`@${connection.domain}`) ? session.profile.email : ''} />
                            </div>
                            <button className="qsvc-action qsvc-action--secondary" disabled={busy}><ActionContents>Test connection</ActionContents></button>
                        </form>
                        <p className="auth-field-help">{connection.tested ? 'Connection tested successfully. You may enforce SSO below.' : 'A successful test sign-in is required before enforcing SSO.'}</p>
                        <label className="organisation-sso-toggle"><SelectionInput type="checkbox" checked={connection.enforced} disabled={busy || !connection.tested}
                            onChange={event => void save(`connections/${connection.id}/enforcement`, 'PATCH', { enforced: event.target.checked })} />
                            Require SSO for this domain
                        </label>
                    </>}
                </>}
            </section>)}
            {session.status === 'authenticated' && <section className="public-auth-form auth-card"><PersonalSignInButtons key={accountId} link /></section>}
            {digilocker && <section className="public-auth-form auth-card">
                <h2>DigiLocker</h2>
                <p>Connect DigiLocker with your consent. QS-VC saves your DigiLocker ID and when you consented.</p>
                <button type="button" className="qsvc-action qsvc-action--secondary" disabled={busy} onClick={() => void run(async () => {
                    const { verifier, challenge } = await browserProof();
                    const { url } = await ssoRequest<{ url: string }>('digilocker/start', 'POST', { challenge }, true);
                    sessionStorage.setItem('qsvc-digilocker', verifier);
                    window.location.assign(url);
                })}><ActionContents>Connect DigiLocker</ActionContents></button>
            </section>}
        </main>
        <SiteFooter />
    </div>;
}

function ProviderForm({ configure, busy }: { configure: (event: FormEvent<HTMLFormElement>) => void; busy: boolean }) {
    const [provider, setProvider] = useState('oidc');
    return <form className="organisation-sso-fields" onSubmit={configure}>
        <div className="auth-field">
            <label>Identity provider protocol</label>
            <select className="input-meeting-code" name="provider" value={provider} onChange={event => setProvider(event.target.value)}>
                <option value="oidc">OpenID Connect (OIDC)</option><option value="saml">SAML 2.0</option>
            </select>
        </div>
        {provider === 'saml' ? <div className="auth-field"><label>SAML metadata XML</label>
            <input className="input-meeting-code" name="metadata" type="file" accept=".xml,application/xml,text/xml" required />
        </div> : oidcFields.map(([name, label]) => <div className="auth-field" key={name}><label>{label}</label>
            <input className="input-meeting-code" type={name === 'clientSecret' ? 'password' : name === 'clientId' ? 'text' : 'url'}
                name={name} autoComplete="off" required />
        </div>)}
        <button className="public-primary qsvc-action auth-submit-btn" disabled={busy}><ActionContents>Save identity provider</ActionContents></button>
    </form>;
}
