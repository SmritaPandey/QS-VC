import { describe, expect, it } from 'vitest';
import { selfSignupAllowed } from './registration';

describe('public self-registration', () => {
    it('is closed on-prem unless a lab explicitly opts in', () => {
        expect(selfSignupAllowed({ QSVC_DEPLOYMENT: 'onprem' })).toBe(false);
        expect(selfSignupAllowed({ QSVC_DEPLOYMENT: 'onprem', QSVC_ONPREM_SELF_SIGNUP: 'no' })).toBe(false);
        expect(selfSignupAllowed({ QSVC_DEPLOYMENT: 'onprem', QSVC_ONPREM_SELF_SIGNUP: 'yes' })).toBe(true);
    });

    it('is closed wherever enterprise access terms are required', () => {
        expect(selfSignupAllowed({ QSVC_ENTERPRISE_TERMS_REQUIRED: 'yes' })).toBe(false);
        expect(selfSignupAllowed({ QSVC_DEPLOYMENT: 'onprem', QSVC_ONPREM_SELF_SIGNUP: 'yes', QSVC_ENTERPRISE_TERMS_REQUIRED: 'yes' })).toBe(false);
    });

    it('stays open on the hosted service', () => {
        expect(selfSignupAllowed({})).toBe(true);
    });
});
