import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import AdminSsoPanel from './AdminSsoPanel';

describe('AdminSsoPanel', () => {
    it('renders the SSO control center, architecture flow, runtime toggle, and 6-step setup guide', () => {
        const html = renderToStaticMarkup(createElement(AdminSsoPanel));
        expect(html).toContain('Single Sign-On (SSO) Control Center');
        expect(html).toContain('SSO System Architecture');
        expect(html).toContain('Keycloak Broker');
        expect(html).toContain('Enable Organisation SSO');
        expect(html).toContain('Server Prerequisites Readiness');
        expect(html).toContain('Enterprise Domain Connections');
        expect(html).toContain('How to Enable SSO');
        expect(html).toContain('Run database migration 059');
        expect(html).toContain('Connect OIDC / SAML 2.0, test login, then enforce');
    });
});
