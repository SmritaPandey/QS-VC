import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import HomePage from './HomePage';

describe('HomePage quantum-safe interactive showcase', () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(HomePage)));

    it('renders post-quantum matrix stage, crypto highlights, and quick join launcher', () => {
        expect(html).toContain('id="hero-meeting-code"');
        expect(html).toContain('Quantum-safe matrix stage');
        expect(html).toContain('ML-KEM-1024');
        expect(html).toContain('ML-DSA-87');
        expect(html).toContain('AES-256-GCM');
        expect(html).toContain('FIPS 203');
        expect(html).toContain('aria-label="Platform highlights"');
        expect(html).toContain('Quantum-ready deployments');
    });

    it('renders interactive studio controls, reaction playground, deployment topology, and PQC preflight toggles', () => {
        expect(html).toContain('aria-label="Spotlight speaker preview"');
        expect(html).toContain('aria-label="Try interactive reactions"');
        expect(html).toContain('aria-label="Reaction sound tone"');
        expect(html).toContain('Quantum-safe architecture explorer');
        expect(html).toContain('aria-label="Select deployment architecture mode"');
        expect(html).toContain('aria-label="Interactive pre-flight checks"');
        expect(html).toContain('Post-quantum E2EE');
        expect(html).toContain('Open meeting app');
    });
});
