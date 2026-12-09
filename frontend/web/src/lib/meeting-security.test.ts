import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
    defaultSecurityMode,
    describeSecurityMode,
    e2eeDisableReasonLabel,
    e2eeRequiredForMode,
    securityModeFromE2EE,
} from './meeting-security';
import EncryptionBadge from '../components/EncryptionBadge';

describe('meeting security modes and transparency UI', () => {
    it('selects strict PQC E2EE for meetings and service-enabled mode for broadcasts/webinars', () => {
        expect(defaultSecurityMode('instant')).toBe('strict_e2ee');
        expect(defaultSecurityMode('team')).toBe('strict_e2ee');
        expect(defaultSecurityMode('conference')).toBe('strict_e2ee');
        expect(defaultSecurityMode('town_hall')).toBe('service_enabled');
        expect(defaultSecurityMode('webinar')).toBe('service_enabled');
        expect(e2eeRequiredForMode('strict_e2ee')).toBe(true);
        expect(e2eeRequiredForMode('service_enabled')).toBe(false);
        expect(securityModeFromE2EE(true)).toBe('strict_e2ee');
        expect(securityModeFromE2EE(false)).toBe('service_enabled');
        expect(describeSecurityMode('strict_e2ee').cryptoSuite).toContain('ML-KEM-1024');
        expect(describeSecurityMode('service_enabled').cryptoSuite).toContain('DTLS-SRTP');
        expect(e2eeDisableReasonLabel('cloud-recording')).toContain('cloud recording');
        expect(e2eeDisableReasonLabel('broadcast')).toContain('live broadcasting');
    });

    it('renders explicit badge states for both strict E2EE and service-enabled rooms', () => {
        const strictHtml = renderToStaticMarkup(createElement(EncryptionBadge, {
            active: true,
            securityCode: 'ABCD-1234',
            participants: 4,
            e2eeEnabled: true,
        }));
        expect(strictHtml).toContain('End-to-end encrypted');
        expect(strictHtml).toContain('data-state="on"');

        const serviceHtml = renderToStaticMarkup(createElement(EncryptionBadge, {
            active: false,
            securityCode: null,
            participants: 12,
            e2eeEnabled: false,
            activeServices: ['Cloud recording (Host)', 'Live broadcast (youtube)'],
        }));
        expect(serviceHtml).toContain('Standard · Cloud recording (Host)');
        expect(serviceHtml).toContain('data-state="standard"');
    });
});
