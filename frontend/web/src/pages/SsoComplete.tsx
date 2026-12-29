import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import SiteNav from '../components/SiteNav';
import SiteFooter from '../components/SiteFooter';
import { beginSignIn, nextPath } from '../lib/session';
import { SignInRequestError, ssoRequest } from '../lib/sso';
import '../styles/auth-experience.css';

export default function SsoComplete() {
    const navigate = useNavigate();
    const started = useRef(false);
    const [kind, setKind] = useState<'info' | 'success' | 'error'>('info');
    const [message, setMessage] = useState('Verifying your sign-in…');
    useEffect(() => {
        if (started.current) return;
        started.current = true;
        const result = new URLSearchParams(window.location.hash.slice(1));
        window.history.replaceState(window.history.state, '', window.location.pathname);
        async function complete() {
            if (result.has('test')) {
                setKind('success');
                setMessage('Organisation sign-in verified. You can return to SSO settings to enable enforcement.');
                return;
            }
            if (result.get('error') === 'digilocker_failed') {
                sessionStorage.removeItem('qsvc-digilocker');
                setKind('error');
                setMessage('DigiLocker could not be connected. Return to sign-in settings and try again.');
                return;
            }
            if (result.has('digilocker')) {
                const verifier = sessionStorage.getItem('qsvc-digilocker');
                sessionStorage.removeItem('qsvc-digilocker');
                if (!verifier) {
                    setKind('error');
                    setMessage('Return to sign-in settings to connect DigiLocker again.');
                    return;
                }
                await ssoRequest('digilocker/complete', 'POST', { code: result.get('digilocker'), verifier }, true);
                setKind('success');
                setMessage('DigiLocker connected. QS-VC saved your DigiLocker ID and consent timestamp.');
                return;
            }
            const stored = sessionStorage.getItem('qsvc-sso');
            sessionStorage.removeItem('qsvc-sso');
            if (!stored || !result.has('code')) throw new Error('The request could not be verified. Start again from QS-VC.');
            const { verifier, search } = JSON.parse(stored);
            const finish = beginSignIn();
            const { token } = await ssoRequest<{ token: string }>('exchange', 'POST', { code: result.get('code'), verifier });
            if (finish(token)) navigate(nextPath(search), { replace: true });
        }
        void complete().catch(error => {
            setKind('error');
            setMessage(error instanceof SignInRequestError ? error.message : 'Sign-in could not be completed. Return to sign in and try again.');
        });
    }, [navigate]);
    return <div className="public-site auth-experience">
        <SiteNav />
        <main id="main-content" className="public-container public-auth-layout">
            <div className="auth-card public-auth-form" style={{ gridColumn: '1 / -1', maxWidth: 560, margin: '0 auto', width: '100%' }}>
                <div className="auth-card-header">
                    <span className="auth-eyebrow"><span className="mi" aria-hidden="true">passkey</span>Organisation SSO</span>
                    <h1>Organisation sign-in</h1>
                </div>
                <div role={kind === 'error' ? 'alert' : 'status'} className={`auth-alert auth-alert--${kind}`}>
                    <span className="mi" aria-hidden="true">{kind === 'success' ? 'check_circle' : kind === 'error' ? 'error' : 'schedule'}</span>
                    <div className="auth-alert-copy">
                        <strong>{kind === 'success' ? 'Verified' : kind === 'error' ? 'Could not complete sign-in' : 'Checking proof'}</strong>
                        <span>{message}</span>
                    </div>
                </div>
                <p className="auth-footer-switch">
                    <Link to="/login">Back to sign in</Link>
                    {' · '}
                    <Link to="/organisation/sso">SSO settings</Link>
                </p>
            </div>
        </main>
        <SiteFooter />
    </div>;
}
