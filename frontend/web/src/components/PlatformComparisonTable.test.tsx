import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import PlatformComparisonTable from './PlatformComparisonTable';

describe('PlatformComparisonTable', () => {
    it('compares QS-VC honestly against Google Meet, Zoho Meeting, Zoom Meetings, and Microsoft Teams', () => {
        const html = renderToStaticMarkup(createElement(PlatformComparisonTable));
        for (const label of ['QS-VC', 'Google Meet', 'Zoho Meeting', 'Zoom Meetings', 'Microsoft Teams']) {
            expect(html).toContain(label);
        }
        expect(html).toContain('ML-KEM-1024 + ML-DSA-87');
        expect(html).toContain('Hybrid PQC transport');
        expect(html).toContain('PQ E2EE (app only)');
        expect(html).toContain('1-month &amp; 1-year');
        expect(html).toContain('Quantum-safe without downloads');
        expect(html).toContain('publicly documented commercial plans as of 2026');
    });

    it('omits pillar cards in compact mode', () => {
        const html = renderToStaticMarkup(createElement(PlatformComparisonTable, { compact: true }));
        expect(html).not.toContain('Quantum-safe without downloads');
        expect(html).toContain('Google Meet');
    });
});
