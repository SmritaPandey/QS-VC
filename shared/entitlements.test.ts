import { describe, expect, it } from 'vitest';
import { FEATURE_MIN_PLAN, getEntitlements, getPrivateConversationLimitMs, startTrial } from './entitlements.cjs';

const started = new Date('2026-11-01T12:00:00.000Z');

describe('plan entitlements and trial eligibility', () => {
    it('enforces each plan and expiry across the complete feature catalog', () => {
        const basic = ['team_meetings', 'background_effects', 'ai_noise_suppression', 'cloud_recording'];
        const starter = [...basic, 'meeting_scheduling', 'conference_meetings', 'webinars', 'ai_captions'];
        const all = Object.keys(FEATURE_MIN_PLAN);
        for (const [plan, expected] of [['basic', basic], ['starter', starter], ['pro', all], ['business', all]] as const) {
            expect(new Set(getEntitlements({ subscription_plan: plan }, started).features)).toEqual(new Set(expected));
            expect(new Set(getEntitlements({ subscription_plan: `${plan}_trial`, trial_ends_at: '2026-11-15T12:00:00Z' }, started).features))
                .toEqual(new Set(expected.filter(feature => feature !== 'cloud_recording' && feature !== 'live_broadcasting')));
            expect(getEntitlements({ subscription_plan: plan, subscription_expires_at: started }, started).features).toEqual([]);
        }
        expect(getEntitlements({ tenant_plan: 'free', role: 'admin' }, started).features).toEqual([]);
        expect(getEntitlements({ subscription_plan: 'enterprise', enterprise_status: 'enterprise_pending' }, started).features).toEqual([]);
    });
    it('uses Enterprise approval ahead of retail plans and respects the access term', () => {
        const retail = { tenant_plan: 'free', subscription_plan: 'basic' };
        const approved = { ...retail, enterprise_status: 'enterprise_approved' as const };
        const expiry = new Date('2026-11-02T00:00:00Z');
        expect(getEntitlements(approved, started)).toMatchObject({ plan: 'enterprise', features: Object.keys(FEATURE_MIN_PLAN) });
        expect(getEntitlements({ ...retail, enterprise_access_expires_at: expiry }, started)).toMatchObject({ plan: 'enterprise', status: 'enterprise_approved' });
        expect(getEntitlements({ ...approved, enterprise_access_expires_at: expiry }, expiry)).toMatchObject({ plan: 'basic', status: 'paid_active' });
        expect(getEntitlements({ ...retail, enterprise_status: 'enterprise_pending' }, started).plan).toBe('basic');
    });

    it('keeps a signed-in personal account free until a plan is chosen', () => {
        const member = { tenant_plan: 'free', subscription_plan: null, trial_started_at: null, trial_ends_at: null };
        expect(getEntitlements(member, started)).toMatchObject({
            plan: 'guest', trialUsed: false, trialEndsAt: null, features: [],
        });
    });
    it('starts a new free account on a fourteen-day Starter trial when Starter is selected', () => {
        const user = startTrial({ tenant_plan: 'free' }, 'starter', started)!;
        expect(user).toMatchObject({ subscription_plan: 'starter_trial', trial_started_at: started.toISOString() });
        expect(user.trial_ends_at).toBe('2026-11-15T12:00:00.000Z');
        expect(getEntitlements(user, started)).toMatchObject({ plan: 'starter_trial', status: 'trial_active', trialUsed: true, features: ['meeting_scheduling', 'team_meetings', 'conference_meetings', 'webinars', 'ai_captions', 'background_effects', 'ai_noise_suppression'] });
    });

    it('keeps trial access on day thirteen', () => {
        const user = startTrial({ tenant_plan: 'free' }, 'starter', started)!;
        expect(getEntitlements(user, new Date('2026-11-14T12:00:00.000Z'))).toMatchObject({ plan: 'starter_trial', status: 'trial_active' });
    });

    it('expires exactly at the stored UTC end time', () => {
        const user = startTrial({ tenant_plan: 'free' }, 'starter', started)!;
        expect(getEntitlements(user, new Date(user.trial_ends_at))).toMatchObject({ plan: 'starter_trial', status: 'trial_expired', features: [] });
    });

    it('keeps expired trials expired after the end time', () => {
        const user = startTrial({ tenant_plan: 'free' }, 'starter', started)!;
        expect(getEntitlements(user, new Date('2026-11-16T12:00:00.000Z')).status).toBe('trial_expired');
    });

    it('keeps one explicitly chosen trial unchanged on later sign-ins', () => {
        const firstSelection = startTrial({ tenant_plan: 'free' }, 'starter', started)!;
        const secondSelection = startTrial(firstSelection, 'starter', new Date('2026-11-05T12:00:00.000Z'));
        expect(secondSelection).toBe(firstSelection);
        expect(secondSelection.trial_started_at).toBe(started.toISOString());
        expect(secondSelection.trial_ends_at).toBe('2026-11-15T12:00:00.000Z');
    });

    it('does not start trials for paid or previously trialed accounts', () => {
        expect(startTrial({ tenant_plan: 'pro' }, 'starter', started)).toMatchObject({ tenant_plan: 'pro' });
        expect(startTrial({ tenant_plan: 'free', subscription_plan: 'starter_trial', trial_started_at: started.toISOString() }, 'pro', started)).toMatchObject({ trial_started_at: started.toISOString() });
    });

    it('starts the selected Pro trial once, grants Pro features, then expires at fourteen days', () => {
        const user = startTrial({ tenant_plan: 'free' }, 'pro', started)!;
        expect(user).toMatchObject({ subscription_plan: 'pro_trial', trial_ends_at: '2026-11-15T12:00:00.000Z' });
        expect(getEntitlements(user, started)).toMatchObject({ plan: 'pro_trial', status: 'trial_active', trialUsed: true, features: Object.keys(FEATURE_MIN_PLAN).filter(feature => feature !== 'cloud_recording' && feature !== 'live_broadcasting') });
        expect(getEntitlements(user, new Date(user.trial_ends_at))).toMatchObject({ plan: 'pro_trial', status: 'trial_expired', features: [] });
    });

    it('assigns cloud recording to Basic while scheduling remains a Starter feature', () => {
        expect(FEATURE_MIN_PLAN).toEqual({ meeting_scheduling: 'starter', team_meetings: 'basic', conference_meetings: 'starter', town_halls: 'pro', webinars: 'starter', live_translation: 'pro', live_broadcasting: 'pro', ai_captions: 'starter', background_effects: 'basic', ai_noise_suppression: 'basic', cloud_recording: 'basic' });
        expect(getEntitlements(null).featureMinimumPlans).toEqual(FEATURE_MIN_PLAN);
        expect(getEntitlements({ subscription_plan: 'starter_trial', trial_ends_at: '2026-11-15T12:00:00.000Z' }, started).features).toEqual(['meeting_scheduling', 'team_meetings', 'conference_meetings', 'webinars', 'ai_captions', 'background_effects', 'ai_noise_suppression']);
        expect(getEntitlements({ subscription_plan: 'pro_trial', trial_ends_at: '2026-11-15T12:00:00.000Z' }, started).features).toEqual(Object.keys(FEATURE_MIN_PLAN).filter(feature => feature !== 'cloud_recording' && feature !== 'live_broadcasting'));
        expect(getEntitlements({ subscription_plan: 'pro' }, started).features).toEqual(Object.keys(FEATURE_MIN_PLAN));
    });

    it('grants admins every configured feature and unlimited private conversations regardless of plan', () => {
        const admin = { role: 'admin', tenant_plan: 'free', isPlatformAdmin: true };
        expect(getEntitlements({ role: 'admin', tenant_plan: 'free' }, started).features).toEqual([]);
        expect(getEntitlements(admin, started).features).toEqual(Object.keys(FEATURE_MIN_PLAN));
        expect(getPrivateConversationLimitMs({ sub: 'admin-user', isPlatformAdmin: true, plan: 'guest' })).toBeNull();
        expect(getEntitlements({ ...admin, subscription_plan: 'starter_trial', trial_ends_at: '2026-11-06T12:00:00.000Z' }, started).features)
            .toEqual(Object.keys(FEATURE_MIN_PLAN));
    });

    it('applies private conversation limits from the signed-in initiator entitlement', () => {
        expect(getPrivateConversationLimitMs(undefined)).toBe(0);
        expect(getPrivateConversationLimitMs({ sub: 'free-user', plan: 'guest', status: 'paid_active' })).toBe(120_000);
        expect(getPrivateConversationLimitMs({ sub: 'trial-user', plan: 'starter_trial', status: 'trial_active' })).toBe(1_800_000);
        expect(getPrivateConversationLimitMs({ sub: 'pro-trial-user', plan: 'pro_trial', status: 'trial_active' })).toBeNull();
        expect(getPrivateConversationLimitMs({ sub: 'expired-user', plan: 'starter_trial', status: 'trial_expired' })).toBe(120_000);
        expect(getPrivateConversationLimitMs({ sub: 'expired-pro-trial-user', plan: 'pro_trial', status: 'trial_expired' })).toBe(120_000);
        expect(getPrivateConversationLimitMs({ sub: 'starter-user', plan: 'starter', status: 'paid_active' })).toBe(1_800_000);
        expect(getPrivateConversationLimitMs({ sub: 'pro-user', plan: 'pro', status: 'paid_active' })).toBeNull();
        expect(getPrivateConversationLimitMs({ sub: 'enterprise-user', plan: 'enterprise', status: 'enterprise_approved' })).toBeNull();
        expect(getPrivateConversationLimitMs({ sub: 'pending-user', plan: 'enterprise', status: 'enterprise_pending' })).toBe(120_000);
    });
});
