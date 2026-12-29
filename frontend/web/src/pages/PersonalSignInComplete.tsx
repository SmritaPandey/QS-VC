import ActionContents from '../components/ActionContents';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { beginSignIn, nextPath } from '../lib/session';
import { SignInRequestError, ssoRequest } from '../lib/sso';
import SiteNav from '../components/SiteNav';
import SiteFooter from '../components/SiteFooter';
import '../styles/auth-experience.css';

type Enrolment = { code: string; name: string; email?: string; verifiedEmail?: string };
type Result = { token?: string; linked?: boolean; enrol?: Enrolment; verification?: string; email?: string };
type Attempt = { verifier: string; search: string; link: boolean };

export default function PersonalSignInComplete() {
    const navigate = useNavigate();
    const started = useRef(false);
    const attempt = useRef<Attempt | null>(null);
    const finishSignIn = useRef<ReturnType<typeof beginSignIn> | null>(null);
    const [busy, setBusy] = useState(true);
    const [message, setMessage] = useState('Verifying your sign-in…');
    const [error, setError] = useState('');
    const [enrol, setEnrol] = useState<Enrolment>();
    const [verification, setVerification] = useState<{ code: string; email: string }>();

    function apply(result: Result) {
        if (result.linked) {
            setMessage('Your sign-in method is connected.');
        } else if (result.token) {
            if (finishSignIn.current?.(result.token)) navigate(nextPath(attempt.current?.search || ''), { replace: true });
        } else if (result.enrol) {
            setMessage('');
            setEnrol(result.enrol);
        } else if (result.verification && result.email) {
            setEnrol(undefined);
            setVerification({ code: result.verification, email: result.email });
        } else throw new Error('This sign-in could not be completed.');
    }

    useEffect(() => {
        if (started.current) return;
        started.current = true;
        const params = new URLSearchParams(window.location.hash.slice(1));
        window.history.replaceState(window.history.state, '', window.location.pathname);
        async function complete() {
            const stored = sessionStorage.getItem('qsvc-personal-sign-in');
            sessionStorage.removeItem('qsvc-personal-sign-in');
            if (!stored || !params.has('code')) throw new Error('Sign-in could not be verified. Start again from QS-VC.');
            const request = JSON.parse(stored) as Attempt;
            attempt.current = request;
            if (!request.link) finishSignIn.current = beginSignIn();
            apply(await ssoRequest<Result>('personal/exchange', 'POST', { code: params.get('code'), verifier: request.verifier }, request.link));
        }
        void complete().catch(reason => {
            setMessage('');
            setError(reason instanceof SignInRequestError ? reason.message : 'Sign-in could not be completed. Return to sign in and try again.');
        }).finally(() => setBusy(false));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [navigate]);

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!attempt.current || busy) return;
        const fields = Object.fromEntries(new FormData(event.currentTarget));
        setBusy(true); setError('');
        try {
            const route = verification ? 'personal/verify-email' : 'personal/signup';
            apply(await ssoRequest<Result>(route, 'POST', {
                ...fields, code: verification?.code ?? enrol?.code, verifier: attempt.current.verifier,
            }));
        } catch (reason) {
            setError(reason instanceof SignInRequestError ? reason.message : 'Sign-in could not be completed. Please try again.');
        } finally { setBusy(false); }
    }

    return <div className="public-site auth-experience">
        <SiteNav />
        <main id="main-content" className="public-container public-auth-layout">
            <div className="public-auth-copy auth-brand-panel">
                <span className="auth-eyebrow"><span className="mi" aria-hidden="true">verified_user</span>Account Setup</span>
                <h1>{verification ? 'Check your email' : enrol ? 'Finish creating your account' : 'Continue to QS-VC'}</h1>
                <p>{verification
                    ? 'Confirm ownership of your email address to activate your account.'
                    : enrol
                        ? 'We verified your sign-in provider. Confirm your profile details to enter QS-VC.'
                        : 'Completing secure sign-in verification with your provider.'}</p>
                <Link className="public-text-link" to={attempt.current?.link ? '/organisation/sso' : `/login${attempt.current?.search || ''}`}>
                    {attempt.current?.link ? '← Back to sign-in settings' : '← Back to sign in'}
                </Link>
            </div>
            <div className="auth-card public-auth-form">
                {message && <div role="status" className={`auth-alert auth-alert--${attempt.current?.link && !busy ? 'success' : 'info'}`}>
                    <span className="mi" aria-hidden="true">{busy ? 'schedule' : 'check_circle'}</span>
                    <div className="auth-alert-copy"><strong>Status</strong><span>{message}</span></div>
                </div>}
                {error && <div role="alert" className="auth-alert auth-alert--error">
                    <span className="mi" aria-hidden="true">error</span>
                    <div className="auth-alert-copy"><strong>Could not complete sign-in</strong><span>{error}</span></div>
                </div>}
                {enrol && <form onSubmit={submit} aria-label="Create a personal account" aria-busy={busy} style={{ display: 'grid', gap: 14 }}>
                    <div className="auth-field">
                        <label htmlFor="personal-name">Your name</label>
                        <input id="personal-name" name="displayName" defaultValue={enrol.name} autoComplete="name" required maxLength={100} />
                    </div>
                    <div className="auth-field">
                        <label htmlFor="personal-email">Email</label>
                        <input id="personal-email" name="email" type="email" defaultValue={enrol.verifiedEmail || enrol.email} autoComplete="email" required maxLength={255} readOnly={!!enrol.verifiedEmail} />
                    </div>
                    <div className="auth-field">
                        <label htmlFor="personal-phone">Mobile number with country code</label>
                        <input id="personal-phone" name="phoneNumber" type="tel" autoComplete="tel" placeholder="+91 98765 43210" required maxLength={24} />
                    </div>
                    <p className="auth-legal-note">By creating an account, you agree to our <Link to="/terms">Terms</Link>. Read our <Link to="/privacy">Privacy Policy</Link>.</p>
                    <button className="public-primary qsvc-action auth-submit-btn" disabled={busy}><ActionContents>{enrol.verifiedEmail ? 'Create account' : 'Send verification code'}</ActionContents></button>
                </form>}
                {verification && <form onSubmit={submit} aria-label="Verify your email" aria-busy={busy} style={{ display: 'grid', gap: 14 }}>
                    <p className="auth-field-help">Enter the eight-digit verification code sent to <strong>{verification.email}</strong>.</p>
                    <div className="auth-field">
                        <label htmlFor="personal-otp">Verification code</label>
                        <input id="personal-otp" name="otp" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{8}" maxLength={8} required />
                    </div>
                    <button className="public-primary qsvc-action auth-submit-btn" disabled={busy}><ActionContents>Verify and create account</ActionContents></button>
                </form>}
            </div>
        </main>
        <SiteFooter />
    </div>;
}
