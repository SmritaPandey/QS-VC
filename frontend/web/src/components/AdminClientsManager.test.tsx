import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import AdminClientsManager from './AdminClientsManager';
import { CLIENT_ICON_OPTIONS, INDUSTRY_PRESETS } from '../lib/showcase-clients';

describe('AdminClientsManager', () => {
    it('renders quick-add showcase client controls, industry presets, icon options, and homepage preview', () => {
        const html = renderToStaticMarkup(
            <MemoryRouter>
                <AdminClientsManager />
            </MemoryRouter>,
        );

        expect(html).toContain('Customers &amp; clients showcase');
        expect(html).toContain('Add new client to homepage orbit');
        expect(html).toContain('1-click industry preset:');
        expect(html).toContain('Upload logo');
        expect(html).toContain('Add client to homepage');
        expect(html).toContain('Preview homepage orbit');

        for (const preset of INDUSTRY_PRESETS) {
            expect(html).toContain(preset.industry.replace(/&/g, '&amp;'));
        }
        for (const icon of CLIENT_ICON_OPTIONS) {
            expect(html).toContain(icon.label.replace(/&/g, '&amp;'));
        }
    });
});
