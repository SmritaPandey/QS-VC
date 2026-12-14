import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import CustomersOrbitalShowcase from './CustomersOrbitalShowcase';
import {
    buildOrbitalPlacements,
    DEFAULT_SHOWCASE_CLIENTS,
    ORBIT_HUB_X,
    ORBIT_HUB_Y,
} from '../lib/showcase-clients';

describe('Customers & clients orbital showcase', () => {
    it('computes collision-free orbital frame coordinates and sinusoidal wavy connectors to Mady', () => {
        const sixPlacements = buildOrbitalPlacements(DEFAULT_SHOWCASE_CLIENTS);
        expect(sixPlacements).toHaveLength(6);
        for (const item of sixPlacements) {
            expect(item.ringIndex).toBe(0);
            expect(item.xPct).toBeGreaterThan(5);
            expect(item.xPct).toBeLessThan(95);
            expect(item.yPct).toBeGreaterThanOrEqual(12);
            expect(item.wavePath).toContain(`M ${ORBIT_HUB_X} ${ORBIT_HUB_Y}`);
            expect(item.wavePath).toContain(' Q ');
            expect(item.wavePath).toContain(' T ');
        }

        const twelveClients = Array.from({ length: 12 }, (_, idx) => ({
            ...DEFAULT_SHOWCASE_CLIENTS[idx % DEFAULT_SHOWCASE_CLIENTS.length],
            id: `client-${idx}`,
            name: `Partner ${idx + 1}`,
        }));
        const multiRing = buildOrbitalPlacements(twelveClients);
        expect(multiRing.some(item => item.ringIndex === 1)).toBe(true);
        const coords = new Set(multiRing.map(item => `${item.xPct},${item.yPct}`));
        expect(coords.size).toBe(12);
    });

    it('renders Customers and clients heading, interactive Mady logo hub, wavy SVG lines, and diverse industries', () => {
        const html = renderToStaticMarkup(<CustomersOrbitalShowcase />);
        expect(html).toContain('Customers and clients');
        expect(html).toContain('Interactive Mady hub: connect every industry across the orbital frame');
        expect(html).toContain('home-clients-waves');
        expect(html).toContain('home-wave-base');
        expect(html).toContain('home-mady-hub');
        expect(html).toContain('Government &amp; Defence');
        expect(html).toContain('FinTech &amp; Banking');
        expect(html).toContain('Healthcare');
        expect(html).toContain('Education &amp; Research');
        expect(html).toContain('Media &amp; Broadcast');
        expect(html).toContain('Manufacturing &amp; Supply');
        expect(html).toContain('Connected to Mady');
    });
});
