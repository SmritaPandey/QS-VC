import PersonalSignInButtons from '../components/PersonalSignInButtons';
import ActionContents from '../components/ActionContents';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AUTH_API, beginSignIn, nextPath } from '../lib/session';
import { useSession } from '../lib/use-session';
import SiteNav from '../components/SiteNav';
import SiteFooter from '../components/SiteFooter';
import { browserProof, ssoRequest } from '../lib/sso';
import '../styles/auth-experience.css';

function extractInviteFromNext(search: string): { invitationToken?: string; invitationKind?: 'business' | 'enterprise' } {
    const rawNext = new URLSearchParams(search).get('next');
    if (!rawNext) return {};
    try {
        const parsed = new URL(rawNext, 'https://qsvc.local');
        const token = parsed.searchParams.get('token')?.trim();
        if (!token || token.length < 16) return {};
        if (parsed.pathname.startsWith('/enterprise/accept')) return { invitationToken: token, invitationKind: 'enterprise' };
        if (parsed.pathname.startsWith('/business/accept')) return { invitationToken: token, invitationKind: 'business' };
        return { invitationToken: token };
    } catch {
        return {};
    }
}

type AuthAlert = { kind: 'error' | 'warning' | 'info' | 'success'; title: string; text: string };

export default function Login() {
    const navigate = useNavigate();
    const location = useLocation();
    const tenant = new URLSearchParams(location.search).get('tenant') || '';
    const prefillEmail = new URLSearchParams(location.search).get('email') || '';
    const inviteContext = extractInviteFromNext(location.search);
    const onprem = import.meta.env.VITE_DEPLOYMENT === 'onprem';
    const [busy, setBusy] = useState<'password' | 'organisation'>();
    const [alert, setAlert] = useState<AuthAlert | null>(null);
    const [showPassword, setShowPassword] = useState(false);
    const [ssoHint, setSsoHint] = useState<{ available: boolean; required: boolean } | null>(null);
    const [defaultOrganisation, setDefaultOrganisation] = useState(false);
    const [alternateSignIn, setAlternateSignIn] = useState(false);
    const useWorkspaceSignIn = defaultOrganisation && !alternateSignIn && !tenant;
    const emailInput = useRef<HTMLInputElement>(null);
    const session = useSession();
    const signedOutNotice = (location.state as { notice?: string } | null)?.notice;

    useEffect(() => {
        if (!onprem) return;
        let mounted = true;
        void ssoRequest<{ available: boolean }>('discover', 'POST', {}).then(result => {
            if (mounted && !emailInput.current?.value) setDefaultOrganisation(result.available === true);
        }).catch(() => {});
        return () => { mounted = false; };
    }, [onprem]);

    useEffect(() => {
        if (session.status === 'authenticated' && !busy) {
            navigate(nextPath(location.search, session.profile?.role === 'admin' ? '/admin' : '/app'), { replace: true });
        }
    }, [session.status, session.profile?.role, busy, navigate, location.search]);

    async function discoverEmailSso(rawEmail: string) {
        const email = rawEmail.trim().toLowerCase();
        if (!email.includes('@') || email.length < 5) { setSsoHint(null); return; }
        try {
            const result = await ssoRequest<{ available: boolean; required: boolean }>('discover', 'POST', { email });
            setSsoHint(result.available || result.required ? result : null);
        } catch {
            setSsoHint(null);
        }
    }

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy || useWorkspaceSignIn) return;
        const fields = new FormData(event.currentTarget);
        const completeSignIn = beginSignIn();
        setBusy('password'); setAlert(null);
        try {
            const response = await fetch(`${AUTH_API}/api/auth/login`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(12000),
                body: JSON.stringify({
                    email: String(fields.get('email') ?? '').trim(),
                    password: fields.get('password'),
                    tenantSlug: String(fields.get('tenantSlug') ?? '').trim().toLowerCase() || undefined,
                    ...(inviteContext.invitationToken ? {
                        invitationToken: inviteContext.invitationToken,
                        ...(inviteContext.invitationKind ? { invitationKind: inviteContext.invitationKind } : {}),
                    } : {}),
                }),
            });
            const data = await response.json().catch(() => null);
            if (response.status === 400) {
                setAlert({ kind: 'warning', title: 'Check your details', text: 'Enter a valid email address and password to sign in.' });
                return;
            }
            if (response.status === 401) {
                setAlert({ kind: 'error', title: 'Sign-in unsuccessful', text: 'Your email or password did not match our records. Check both and try again.' });
                return;
            }
            if (response.status === 403) {
                if (data?.code === 'SSO_REQUIRED') {
                    setSsoHint({ available: true, required: true });
                    setAlert({ kind: 'warning', title: 'Organisation sign-in required', text: 'Your organisation uses Single Sign-On for this email address. Select Organisation sign-in below to continue.' });
                } else {
                    setAlert({ kind: 'error', title: 'Workspace access unavailable', text: 'Your account does not currently have active access to this workspace. Contact your administrator for help.' });
                }
                return;
            }
            if (response.status === 429) {
                setAlert({ kind: 'warning', title: 'Too many attempts', text: 'For your security, please wait a few minutes before trying again.' });
                return;
            }
            if (!response.ok || typeof data?.token !== 'string' || !data.token) {
                setAlert({ kind: 'error', title: 'Sign-in temporarily unavailable', text: 'We couldn’t reach the sign-in service right now. Please try again in a moment.' });
                return;
            }
            if (!completeSignIn(data.token)) return;
            window.dispatchEvent(new Event('qsvc:entitlements-refresh'));
            if (data.claimedWorkspace?.kind === 'enterprise') {
                navigate('/enterprise', { replace: true });
                return;
            }
            if (data.claimedWorkspace?.kind === 'business') {
                navigate('/business', { replace: true });
                return;
            }
            navigate(nextPath(location.search, data.user?.role === 'admin' ? '/admin' : '/app'), { replace: true });
        } catch {
            setAlert({ kind: 'error', title: 'Connection issue', text: 'Check your internet connection and try signing in again.' });
        } finally { setBusy(undefined); }
    }

    async function startSSO() {
        const input = emailInput.current;
        if (busy || (!useWorkspaceSignIn && !input?.reportValidity())) return;
        const email = useWorkspaceSignIn ? undefined : input?.value.trim();
        setBusy('organisation'); setAlert(null);
        try {
            const { verifier, challenge } = await browserProof();
            const result = await ssoRequest<{ url: string }>('start', 'POST', { email, challenge });
            sessionStorage.setItem('qsvc-sso', JSON.stringify({ verifier, search: location.search }));
            window.location.assign(result.url);
        } catch {
            setAlert({
                kind: 'error',
                title: 'Organisation sign-in unavailable',
                text: useWorkspaceSignIn
                    ? 'Organisation SSO could not start. Retry in a moment or contact your administrator.'
                    : 'No active SSO connection was found for that email address, or SSO is not enabled on this workspace yet.',
            });
            setBusy(undefined);
        }
    }

    const alertIcon = alert?.kind === 'error' ? 'error' : alert?.kind === 'warning' ? 'warning' : alert?.kind === 'success' ? 'check_circle' : 'info';

    return <div className="public-site public-login auth-experience">
        <SiteNav accountAction={!onprem ? <Link className="btn-secondary qsvc-action qsvc-action--secondary" to="/app"><ActionContents>Continue as guest</ActionContents></Link> : undefined} />
        <main id="main-content" className="public-container public-auth-layout">
            <div className="public-auth-copy auth-brand-panel">
                <span className="auth-eyebrow"><span className="mi" aria-hidden="true">shield_lock</span>QS-VC Identity</span>
                <h1>Get Started</h1>
                <p>{onprem ? 'Sign in to join or host a protected meeting on your organisation workspace.' : 'Sign in to your account to host meetings, manage plans, or join a session as a guest.'}</p>
                <ul className="auth-trust-grid" aria-label="Security architecture">
                    <li>
                        <span className="mi" aria-hidden="true">verified_user</span>
                        <div><strong>Signed EdDSA sessions</strong><span>Every browser session is cryptographically signed and revocable instantly on the server.</span></div>
                    </li>
                    <li>
                        <span className="mi" aria-hidden="true">passkey</span>
                        <div><strong>SSO &amp; multi-provider ready</strong><span>Supports Google, Microsoft, and Enterprise OIDC / SAML 2.0 via PKCE verification.</span></div>
                    </li>
                    <li>
                        <span className="mi" aria-hidden="true">sync_lock</span>
                        <div><strong>Synchronized sign-out</strong><span>Sign out of one tab or revoke every active device at once across all open windows.</span></div>
                    </li>
                </ul>
                {!onprem && <Link className="public-text-link qsvc-action qsvc-action--secondary" to="/app"><ActionContents>Continue as guest</ActionContents></Link>}
            </div>

            <form className="public-auth-form auth-card" onSubmit={submit} aria-busy={!!busy} aria-label="Sign in">
                <div className="auth-card-header">
                    <h2>Sign in to QS-VC</h2>
                    <p>{useWorkspaceSignIn ? 'Continue with your organisation’s single sign-on.' : 'Enter your credentials or use an external sign-in provider.'}</p>
                </div>

                {inviteContext.invitationToken && !signedOutNotice && (
                    <div role="status" className="auth-alert auth-alert--info public-auth-notice">
                        <span className="mi" aria-hidden="true">mail</span>
                        <div className="auth-alert-copy">
                            <strong>Invitation ready</strong>
                            <span>Sign in with your invited email to claim your {inviteContext.invitationKind === 'enterprise' ? 'Enterprise workspace license' : 'Business team seat'}.</span>
                        </div>
                    </div>
                )}

                {signedOutNotice && !alert && (
                    <div role="status" className="auth-alert auth-alert--success public-auth-notice">
                        <span className="mi" aria-hidden="true">check_circle</span>
                        <div className="auth-alert-copy">
                            <strong>Signed out</strong>
                            <span>{signedOutNotice}</span>
                        </div>
                    </div>
                )}

                {alert && (
                    <div role={alert.kind === 'error' || alert.kind === 'warning' ? 'alert' : 'status'} className={`auth-alert auth-alert--${alert.kind}`}>
                        <span className="mi" aria-hidden="true">{alertIcon}</span>
                        <div className="auth-alert-copy">
                            <strong>{alert.title}</strong>
                            <span>{alert.text}</span>
                        </div>
                    </div>
                )}

                {!useWorkspaceSignIn && <>
                    <details className="auth-org-disclosure" open={tenant ? true : undefined}>
                        <summary><span>Sign in with an organisation ID</span><span className="mi mi-sm" aria-hidden="true">expand_more</span></summary>
                        <div className="auth-field">
                            <label htmlFor="login-tenant">Organisation ID</label>
                            <input id="login-tenant" name="tenantSlug" defaultValue={tenant} maxLength={100} placeholder="e.g. acme-corp" className="input-meeting-code" />
                        </div>
                    </details>

                    <div className="auth-field">
                        <label htmlFor="login-email">Email</label>
                        <input
                            ref={emailInput}
                            id="login-email"
                            name="email"
                            type="email"
                            autoComplete="username"
                            defaultValue={prefillEmail}
                            required
                            maxLength={255}
                            placeholder="you@organisation.com"
                            className="input-meeting-code"
                            onBlur={event => void discoverEmailSso(event.currentTarget.value)}
                        />
                    </div>

                    {ssoHint && !alert && (
                        <div role="status" className="auth-alert auth-alert--info">
                            <span className="mi" aria-hidden="true">domain_verification</span>
                            <div className="auth-alert-copy">
                                <strong>{ssoHint.required ? 'Single Sign-On required' : 'Organisation SSO detected'}</strong>
                                <span>{ssoHint.required
                                    ? 'This email domain requires organisation SSO. Use Organisation sign-in below.'
                                    : 'This domain supports Single Sign-On. You can use Organisation sign-in or your password.'}</span>
                            </div>
                        </div>
                    )}

                    <div className="auth-field">
                        <label htmlFor="login-password">Password</label>
                        <div className="auth-password-wrap">
                            <input
                                id="login-password"
                                name="password"
                                type={showPassword ? 'text' : 'password'}
                                autoComplete="current-password"
                                required
                                maxLength={128}
                                placeholder="Enter your password"
                                className="input-meeting-code"
                            />
                            <button
                                type="button"
                                className="auth-password-toggle"
                                aria-label={showPassword ? 'Hide password' : 'Show password'}
                                aria-pressed={showPassword}
                                onClick={() => setShowPassword(value => !value)}
                            >
                                <span className="mi mi-sm" aria-hidden="true">{showPassword ? 'visibility_off' : 'visibility'}</span>
                            </button>
                        </div>
                    </div>
                </>}

                {useWorkspaceSignIn ? <>
                    <button type="button" className="public-primary qsvc-action auth-submit-btn" disabled={!!busy} onClick={() => void startSSO()}>
                        <ActionContents>{busy === 'organisation' ? 'Opening organisation sign-in…' : 'Sign in with your organisation'}</ActionContents>
                    </button>
                    <button type="button" className="qsvc-action qsvc-action--secondary" disabled={!!busy} onClick={() => { setAlert(null); setAlternateSignIn(true); }}>
                        <ActionContents>Use another sign-in method</ActionContents>
                    </button>
                </> : <>
                    <button className="public-primary qsvc-action auth-submit-btn" disabled={!!busy}>
                        <ActionContents>{busy === 'password' ? 'Signing in…' : 'Sign in'}</ActionContents>
                    </button>
                    <PersonalSignInButtons disabled={!!busy} onOrganisationSignIn={() => void startSSO()} />
                    <p className="auth-create-highlight auth-footer-switch">New here? <Link to={`/signup${location.search}`}>Create account.</Link></p>
                </>}
            </form>
        </main>
        <SiteFooter />
    </div>;
}
