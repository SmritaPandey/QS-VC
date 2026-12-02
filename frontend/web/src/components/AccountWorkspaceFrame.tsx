import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import BrandLogo from './BrandLogo';
import ThemeSelect from './ThemeSelect';
import '../styles/enterprise-dashboard-shell.css';

export default function AccountWorkspaceFrame({ children }: { children: ReactNode }) {
    const { pathname } = useLocation();
    return <div className="public-site account-workspace">
        <header className="account-workspace-bar">
            <a className="public-skip" href="#main-content">Skip to content</a>
            <Link to="/app" aria-label="QS-VC meetings"><BrandLogo /></Link>
            <nav aria-label="Account workspace">
                <Link to="/app">Meetings</Link>
                {pathname === '/enterprise' && <Link to="/workspace">Plan and system</Link>}
            </nav>
            <ThemeSelect />
        </header>
        <main id="main-content" className="public-container organisation-sso account-workspace-content">
            {children}
        </main>
    </div>;
}
