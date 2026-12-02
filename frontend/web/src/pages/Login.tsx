import PersonalSignInButtons from '../components/PersonalSignInButtons';
import ActionContents from '../components/ActionContents';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AUTH_API, beginSignIn, nextPath } from '../lib/session';
import { useSession } from '../lib/use-session';
import SiteNav from '../components/SiteNav';
import SiteFooter from '../components/SiteFooter';
import { browserProof, ssoRequest } from '../lib/sso';

export default function Login() {
    const navigate = useNavigate();
    const location = useLocation();
    const tenant = new URLSearchParams(location.search).get('tenant') || '';
    const onprem = import.meta.env.VITE_DEPLOYMENT === 'onprem';
    const [busy, setBusy] = useState<'password' | 'organisation'>();
    const [error, setError] = useState('');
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
    // Already signed in (e.g. Back after signing in, or a stale bookmark): go where they were heading.
    useEffect(() => {
        if (session.status === 'authenticated' && !busy) navigate(nextPath(location.search, session.profile?.role === 'admin' ? '/admin' : '/app'), { replace: true });
    }, [session.status, session.profile?.role, busy, navigate, location.search]);
    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy || useWorkspaceSignIn) return;
        const fields = new FormData(event.currentTarget);
        const completeSignIn = beginSignIn();
        setBusy('password'); setError('');
        try {
            const response = await fetch(`${AUTH_API}/api/auth/login`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: fields.get('email'), password: fields.get('password'), tenantSlug: String(fields.get('tenantSlug') ?? '').trim().toLowerCase() || undefined }),
            });
            const data = await response.json().catch(() => null);
            if (response.status === 401) { setError('Check your email and password, then try again.'); return; }
            if (response.status === 403) {
                setError(data?.code === 'SSO_REQUIRED'
                    ? 'Use your organisation sign-in for this email address.'
                    : 'You don’t have access to this workspace. Contact your administrator.');
                return;
            }
            if (response.status === 429) { setError('Too many attempts. Wait a few minutes and try again.'); return; }
            if (!response.ok || typeof data?.token !== 'string' || !data.token) {
                setError('Sign-in is unavailable right now. Please try again.');
                return;
            }
            if (!completeSignIn(data.token)) return;
            navigate(nextPath(location.search, data.user?.role === 'admin' ? '/admin' : '/app'), { replace: true });
        } catch {
            setError('Sign-in is unavailable right now. Please try again.');
        } finally { setBusy(undefined); }
    }
    async function startSSO() {
        const input = emailInput.current;
        if (busy || (!useWorkspaceSignIn && !input?.reportValidity())) return;
        const email = useWorkspaceSignIn ? undefined : input?.value;
        setBusy('organisation'); setError('');
        try {
            const { verifier, challenge } = await browserProof();
            const result = await ssoRequest<{ url: string }>('start', 'POST', { email, challenge });
            sessionStorage.setItem('qsvc-sso', JSON.stringify({ verifier, search: location.search }));
            window.location.assign(result.url);
        } catch {
            setError(useWorkspaceSignIn
                ? 'Organisation sign-in could not start. Try again or contact your administrator.'
                : 'Organisation sign-in could not start. Check your work email and try again.');
            setBusy(undefined);
        }
    }
    return <div className="public-site public-login">
        <SiteNav accountAction={!onprem ? <Link className="btn-secondary qsvc-action qsvc-action--secondary" to="/app"><ActionContents>Continue as guest</ActionContents></Link> : undefined} />
        <main id="main-content" className="public-container public-auth-layout">
            <div className="public-auth-copy">
                <h1>Get Started</h1>
                <p>{onprem ? 'Sign in to join or host a meeting.' : 'Sign in to your account, or join a meeting as a guest.'}</p>
                <p>Check your camera and microphone before entering the meeting.</p>
                {!onprem && <Link className="public-text-link qsvc-action qsvc-action--secondary" to="/app"><ActionContents>Continue as guest</ActionContents></Link>}
            </div>
            <form className="public-auth-form" onSubmit={submit} aria-busy={!!busy} aria-label="Sign in">
                {!useWorkspaceSignIn && <>
                <details open={tenant ? true : undefined}>
                    <summary>Sign in with an organisation ID</summary>
                    <label className="field-label" htmlFor="login-tenant">Organisation ID</label>
                    <input id="login-tenant" name="tenantSlug" defaultValue={tenant} maxLength={100} className="input-meeting-code" />
                </details>
                <label className="field-label" htmlFor="login-email">Email</label>
                <input ref={emailInput} id="login-email" name="email" type="email" autoComplete="username" required maxLength={255}
                    className="input-meeting-code" />
                <label className="field-label" htmlFor="login-password">Password</label>
                <input id="login-password" name="password" type="password" autoComplete="current-password" required maxLength={128}
                    className="input-meeting-code" />
                </>}
                {signedOutNotice && !error && <p role="status" className="public-auth-notice">{signedOutNotice}</p>}
                {error && <p role="alert">{error}</p>}
                {useWorkspaceSignIn ? <>
                    <button type="button" className="public-primary qsvc-action" disabled={!!busy} onClick={() => void startSSO()}>
                        <ActionContents>{busy === 'organisation' ? 'Opening organisation sign-in…' : 'Sign in with your organisation'}</ActionContents>
                    </button>
                    <button type="button" className="qsvc-action qsvc-action--secondary" disabled={!!busy} onClick={() => { setError(''); setAlternateSignIn(true); }}>
                        <ActionContents>Use another sign-in method</ActionContents>
                    </button>
                </> : <>
                    <button className="public-primary qsvc-action" disabled={!!busy}>
                        <ActionContents>{busy === 'password' ? 'Signing in…' : 'Sign in'}</ActionContents>
                    </button>
                    <PersonalSignInButtons disabled={!!busy} onOrganisationSignIn={() => void startSSO()} />
                    <p className="auth-create-highlight">New here? <Link to={`/signup${location.search}`}>Create account.</Link></p>
                </>}
            </form>
        </main>
        <SiteFooter />
    </div>;
}
