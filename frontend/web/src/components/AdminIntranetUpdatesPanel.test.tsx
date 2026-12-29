import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import AdminIntranetUpdatesPanel from './AdminIntranetUpdatesPanel';

describe('AdminIntranetUpdatesPanel', () => {
    it('renders hosted runbook guidance cleanly with build-patch and publish-desktop commands', () => {
        const html = renderToStaticMarkup(<AdminIntranetUpdatesPanel hosted />);
        expect(html).toContain('Air-gapped updates');
        expect(html).toContain('build-patch.py');
        expect(html).toContain('build-desktop-bundle.py');
        expect(html).toContain('sudo qsvc-native publish-desktop');
    });

    it('renders on-prem air-gap posture, pinned key section, and rollback controls', () => {
        const html = renderToStaticMarkup(<AdminIntranetUpdatesPanel hosted={false} />);
        expect(html).toContain('Air-gap posture');
        expect(html).toContain('Pinned release signing keys');
        expect(html).toContain('ML-DSA-65');
        expect(html).toContain('sudo qsvc-native apply-update');
        expect(html).toContain('sudo qsvc-native rollback');
    });
});
