import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import SiteFooter from './SiteFooter';

describe('SiteFooter redesign', () => {
    it('renders the compact brand identity, trust badges, navigation columns, and legal bar without the giant wordmark', () => {
        const html = renderToStaticMarkup(
            <MemoryRouter>
                <SiteFooter />
            </MemoryRouter>,
        );

        expect(html).toContain('qsvc-site-footer');
        expect(html).not.toContain('footer-wordmark-static');
        expect(html).toContain('FIPS 203 ML-KEM');
        expect(html).toContain('FIPS 204 ML-DSA');
        expect(html).toContain('Zero-trust SFU');
        expect(html).toContain('Open meeting app');
        expect(html).toContain('Schedule meeting');
        expect(html).toContain('Terms and conditions');
        expect(html).toContain('Privacy policy');
        expect(html).toContain('Cookie policy');
        expect(html).toContain('Cookie settings');
        expect(html).toContain('Back to top');
        expect(html).toContain('Owned by Neurq AI Private Limited');
    });
});
