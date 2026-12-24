import { Link } from 'react-router-dom';
import ActionContents from './ActionContents';
import BrandLogo from './BrandLogo';
import { refreshSession } from '../lib/session';
import { useSession } from '../lib/use-session';
import '../styles/site-footer.css';

export default function SiteFooter() {
    const session = useSession();
    const year = new Date().getFullYear();

    return (
        <footer className="site-footer qsvc-site-footer">
            <div className="qsvc-footer-inner">
                <div className="qsvc-footer-main">
                    <div className="qsvc-footer-brand-panel">
                        <Link className="qsvc-footer-brand-link" to="/" aria-label="QS-VC home">
                            <BrandLogo />
                        </Link>
                        <p className="qsvc-footer-tagline">
                            Post-quantum video meetings for browsers, teams, and sovereign on-premises infrastructure.
                        </p>
                        <ul className="qsvc-footer-trust-pills" aria-label="Security architecture">
                            <li>
                                <span className="qsvc-footer-trust-dot" aria-hidden="true" />
                                FIPS 203 ML-KEM
                            </li>
                            <li>
                                <span className="qsvc-footer-trust-dot" aria-hidden="true" />
                                FIPS 204 ML-DSA
                            </li>
                            <li>
                                <span className="qsvc-footer-trust-dot" aria-hidden="true" />
                                Zero-trust SFU
                            </li>
                        </ul>
                        <div className="qsvc-footer-actions">
                            <Link to="/app" className="qsvc-action">
                                <ActionContents>Open meeting app</ActionContents>
                            </Link>
                            <Link to="/schedule" className="qsvc-action qsvc-action--secondary">
                                <ActionContents>Schedule meeting</ActionContents>
                            </Link>
                        </div>
                    </div>

                    <div className="qsvc-footer-columns">
                        <nav className="qsvc-footer-col" aria-label="Platform links">
                            <h3>Platform</h3>
                            <ul className="qsvc-footer-links">
                                <li><Link to="/">Home</Link></li>
                                <li><a href="/#features">Features</a></li>
                                <li><Link to="/pricing">Plans &amp; pricing</Link></li>
                                <li><Link to="/intranet">On-prem access</Link></li>
                            </ul>
                        </nav>

                        <nav className="qsvc-footer-col" aria-label="Meeting links">
                            <h3>Meetings</h3>
                            <ul className="qsvc-footer-links">
                                <li><Link to="/app">Create or join</Link></li>
                                <li><Link to="/schedule">Schedule a meeting</Link></li>
                                <li><Link to="/webinars">Webinars &amp; town halls</Link></li>
                                <li>
                                    {session.status === 'authenticated' ? (
                                        <Link to="/app">Your meetings</Link>
                                    ) : session.status === 'anonymous' ? (
                                        <Link to="/login">Sign in</Link>
                                    ) : session.status === 'unavailable' ? (
                                        <button type="button" onClick={() => void refreshSession()}>Retry account</button>
                                    ) : (
                                        <span className="qsvc-footer-status" role="status">Checking account…</span>
                                    )}
                                </li>
                            </ul>
                        </nav>

                        <nav className="qsvc-footer-col" aria-label="Support and security links">
                            <h3>Support &amp; trust</h3>
                            <ul className="qsvc-footer-links">
                                <li><Link to="/contact">Contact us</Link></li>
                                <li><Link to="/contact?interest=Enterprise">Discuss a deployment</Link></li>
                                <li><a href="/#home-security-title">Security architecture</a></li>
                                <li><a href="/#public-faq-title">Questions &amp; FAQ</a></li>
                            </ul>
                        </nav>
                    </div>
                </div>

                <div className="qsvc-footer-bar">
                    <p className="qsvc-footer-copyright">
                        © {year} QS-VC · Owned by Neurq AI Private Limited. All rights reserved.
                    </p>
                    <nav className="qsvc-footer-legal-nav" aria-label="Legal and preferences">
                        <Link to="/terms">Terms and conditions</Link>
                        <Link to="/privacy">Privacy policy</Link>
                        <Link to="/cookies">Cookie policy</Link>
                        <button
                            type="button"
                            className="qsvc-footer-cookie-btn"
                            onClick={() => window.dispatchEvent(new Event('qsvc:cookie-settings'))}
                        >
                            Cookie settings
                        </button>
                        <a className="qsvc-footer-top-btn" href="#nav-top">
                            Back to top <span className="mi mi-sm" aria-hidden="true">north</span>
                        </a>
                    </nav>
                </div>
                <div className="qsvc-footer-credit">
                    <a href="https://madylabs.xyz/">Powered by MADY Labs</a>
                </div>
            </div>
        </footer>
    );
}
