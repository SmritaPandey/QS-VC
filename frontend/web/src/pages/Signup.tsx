import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import SiteNav from '../components/SiteNav';
import SiteFooter from '../components/SiteFooter';
import PersonalSignInButtons from '../components/PersonalSignInButtons';
import IdentityOptions from '../components/IdentityOptions';
import ActionContents from '../components/ActionContents';
import { AUTH_API, beginSignIn, nextPath } from '../lib/session';
import { useSession } from '../lib/use-session';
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

function passwordScore(value: string): { level: 0 | 1 | 2 | 3 | 4; label: string } {
    if (!value) return { level: 0, label: 'Use at least 8 characters' };
    let score = 0;
    if (value.length >= 8) score += 1;
    if (value.length >= 12) score += 1;
    if (/[a-z]/.test(value) && /[A-Z]/.test(value)) score += 1;
    if (/\d/.test(value) || /[^A-Za-z0-9]/.test(value)) score += 1;
    const clamped = Math.max(1, Math.min(4, score)) as 1 | 2 | 3 | 4;
    return {
        level: clamped,
        label: clamped === 1 ? 'Weak' : clamped === 2 ? 'Fair' : clamped === 3 ? 'Good' : 'Strong',
    };
}

type SignupAlert = { kind: 'error' | 'warning' | 'info'; title: string; text: string; showSignInLink?: boolean };

export default function Signup() {
    const navigate = useNavigate();
    const location = useLocation();
    const [busy, setBusy] = useState(false);
    const [alert, setAlert] = useState<SignupAlert | null>(null);
    const [password, setPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [showPassword, setShowPassword] = useState(false);
    const session = useSession();
    const inviteContext = extractInviteFromNext(location.search);
    const prefillEmail = new URLSearchParams(location.search).get('email') || '';
    const strength = passwordScore(password);
    const passwordsMismatch = confirmPassword.length > 0 && password !== confirmPassword;

    useEffect(() => {
        if (session.status === 'authenticated' && !busy) navigate(nextPath(location.search), { replace: true });
    }, [session.status, busy, navigate, location.search]);

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy) return;
        const fields = new FormData(event.currentTarget);
        const rawPassword = String(fields.get('password') ?? '');
        const rawConfirm = String(fields.get('confirmPassword') ?? '');
        if (rawPassword !== rawConfirm) {
            setAlert({ kind: 'warning', title: 'Passwords do not match', text: 'Re-enter the same password in both fields before continuing.' });
            return;
        }
        const completeSignIn = beginSignIn();
        setBusy(true); setAlert(null);
        try {
            const response = await fetch(`${AUTH_API}/api/auth/register`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(12000),
                body: JSON.stringify({
                    displayName: String(fields.get('displayName') ?? '').trim(),
                    email: String(fields.get('email') ?? '').trim(),
                    phoneNumber: String(fields.get('phoneNumber') ?? '').trim(),
                    password: rawPassword,
                    ...(inviteContext.invitationToken ? {
                        invitationToken: inviteContext.invitationToken,
                        ...(inviteContext.invitationKind ? { invitationKind: inviteContext.invitationKind } : {}),
                    } : {}),
                }),
            });
            const data = await response.json().catch(() => null);
            if (response.status === 400) {
                const detail = typeof data?.error === 'string' && data.error !== 'Validation failed'
                    ? data.error
                    : 'Check your name, email, mobile number (with country code) and password, then try again.';
                setAlert({ kind: 'warning', title: 'Please check your details', text: detail });
                return;
            }
            if (response.status === 403) {
                setAlert({
                    kind: 'warning',
                    title: 'Organisation sign-in required',
                    text: data?.code === 'SIGNUP_DISABLED'
                        ? 'Your organisation provisions accounts directly. Contact your IT administrator or sign in with SSO.'
                        : 'This email domain is managed through Single Sign-On. Sign in with your organisation instead.',
                    showSignInLink: true,
                });
                return;
            }
            if (response.status === 409) {
                setAlert({
                    kind: 'info',
                    title: 'Account already exists',
                    text: 'This email address is already registered with QS-VC.',
                    showSignInLink: true,
                });
                return;
            }
            if (response.status === 429) {
                setAlert({ kind: 'warning', title: 'Too many attempts', text: 'Please wait a few minutes before trying again.' });
                return;
            }
            if (!response.ok || typeof data?.token !== 'string' || !data.token) {
                setAlert({ kind: 'error', title: 'Account creation unavailable', text: 'We couldn’t create your account right now. Please try again shortly.' });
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
            navigate(nextPath(location.search), { replace: true });
        } catch {
            setAlert({ kind: 'error', title: 'Connection issue', text: 'Check your internet connection and try creating your account again.' });
        } finally { setBusy(false); }
    }

    return <div className="public-site public-signup auth-experience">
        <SiteNav />
        <main id="main-content" className="public-container public-auth-layout">
            <div className="public-auth-copy auth-brand-panel">
                <span className="auth-eyebrow"><span className="mi" aria-hidden="true">person_add</span>Create QS-VC Account</span>
                <h1>Your next conversation starts here.</h1>
                <p>Create a free account in under a minute. Upgrade to Basic, Starter, Pro, or Business whenever your team needs more.</p>
                <ul className="auth-trust-grid" aria-label="Included with your free account">
                    <li>
                        <span className="mi" aria-hidden="true">lock</span>
                        <div><strong>Protected password storage</strong><span>Passwords are salted and hashed with bcrypt (cost 12) and never logged or returned.</span></div>
                    </li>
                    <li>
                        <span className="mi" aria-hidden="true">videocam</span>
                        <div><strong>Meetings ready immediately</strong><span>Join, host, share screens, and verify quantum-safe safety codes right in your browser.</span></div>
                    </li>
                    <li>
                        <span className="mi" aria-hidden="true">workspace_premium</span>
                        <div><strong>Automatic workspace linking</strong><span>Invited to a Business or Enterprise team? Your seat activates automatically on sign-up.</span></div>
                    </li>
                </ul>
                <p>Joining an enterprise? Use your organisation sign-in on the <Link to={`/login${location.search}`}>sign-in page</Link>.</p>
            </div>

            <form className="public-auth-form auth-card" onSubmit={submit} aria-label="Create an account" aria-busy={busy}>
                <div className="auth-card-header">
                    <div className="auth-steps-mini" aria-hidden="true">
                        <span className="is-active">1. Account details</span>
                        <span>→</span>
                        <span>2. Workspace ready</span>
                    </div>
                    <h2>Create your free account</h2>
                    <p>No credit card required to get started.</p>
                </div>

                {inviteContext.invitationToken && (
                    <div role="status" className="auth-alert auth-alert--info public-auth-notice">
                        <span className="mi" aria-hidden="true">mail</span>
                        <div className="auth-alert-copy">
                            <strong>Workspace invite detected</strong>
                            <span>Use your invited work email below — your {inviteContext.invitationKind === 'enterprise' ? 'Enterprise license' : 'Business seat'} activates automatically as soon as your account is created.</span>
                        </div>
                    </div>
                )}

                {alert && (
                    <div role="alert" className={`auth-alert auth-alert--${alert.kind}`}>
                        <span className="mi" aria-hidden="true">{alert.kind === 'error' ? 'error' : alert.kind === 'warning' ? 'warning' : 'info'}</span>
                        <div className="auth-alert-copy">
                            <strong>{alert.title}</strong>
                            <span>{alert.text}{' '}{alert.showSignInLink && <Link to={`/login${location.search}`}>Sign in instead</Link>}</span>
                        </div>
                    </div>
                )}

                <div className="auth-field">
                    <label htmlFor="signup-name">Your name</label>
                    <input id="signup-name" name="displayName" autoComplete="name" placeholder="Full name" required maxLength={100} />
                </div>

                <div className="auth-field">
                    <label htmlFor="signup-phone">Mobile number</label>
                    <input id="signup-phone" name="phoneNumber" type="tel" autoComplete="tel" inputMode="tel" placeholder="+91 98765 43210" required maxLength={24} aria-describedby="signup-phone-help" />
                    <p id="signup-phone-help" className="auth-field-help">Include your country code (for example +91). Saved securely to your account.</p>
                </div>

                <div className="auth-field">
                    <label htmlFor="signup-email">Email</label>
                    <input id="signup-email" name="email" type="email" autoComplete="email" defaultValue={prefillEmail} placeholder="you@example.com" required maxLength={255} />
                </div>

                <div className="auth-field">
                    <label htmlFor="signup-password">Password</label>
                    <div className="auth-password-wrap">
                        <input
                            id="signup-password"
                            name="password"
                            type={showPassword ? 'text' : 'password'}
                            autoComplete="new-password"
                            required
                            minLength={8}
                            maxLength={128}
                            value={password}
                            onChange={event => setPassword(event.target.value)}
                            placeholder="At least 8 characters"
                            aria-describedby="signup-password-help"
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
                    <div className="auth-strength" id="signup-password-help">
                        <div className="auth-strength-bars" data-level={strength.level} aria-hidden="true">
                            <span /><span /><span /><span />
                        </div>
                        <div className="auth-strength-meta">
                            <span>Password strength: <strong>{strength.label}</strong></span>
                            <span>8+ chars · mixed case · number/symbol</span>
                        </div>
                    </div>
                </div>

                <div className="auth-field">
                    <label htmlFor="signup-confirm-password">Confirm password</label>
                    <input
                        id="signup-confirm-password"
                        name="confirmPassword"
                        type={showPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        required
                        minLength={8}
                        maxLength={128}
                        value={confirmPassword}
                        onChange={event => setConfirmPassword(event.target.value)}
                        placeholder="Re-enter password"
                        aria-invalid={passwordsMismatch}
                    />
                    {passwordsMismatch && <p className="auth-field-error">Passwords do not match yet.</p>}
                </div>

                <p className="auth-legal-note">By creating an account, you agree to our <Link to="/terms">Terms</Link>. Read our <Link to="/privacy">Privacy Policy</Link>.</p>
                <button className="public-primary qsvc-action auth-submit-btn" disabled={busy || passwordsMismatch}>
                    <ActionContents>{busy ? 'Creating account…' : 'Create account'}</ActionContents>
                </button>
                <PersonalSignInButtons disabled={busy} />
                <IdentityOptions />
                <p className="auth-footer-switch">Already have an account? <Link to={`/login${location.search}`}>Sign in</Link></p>
            </form>
        </main>
        <SiteFooter />
    </div>;
}
