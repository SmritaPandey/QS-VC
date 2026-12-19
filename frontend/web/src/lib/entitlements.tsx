import PLAN_LEVEL from '../../../../shared/plan-levels.json';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Entitlements } from '../../../../shared/entitlements.cjs';
import { AUTH_API, getToken } from './session';
import { useSession } from './use-session';

export const workspaceEnvironmentLabels = {
    'hosted-online': 'QS-VC Cloud',
    'onprem-intranet': 'On-premises · Private meetings',
    'onprem-online': 'On-premises · Public meetings',
} as const;

export type PendingWorkspaceInvitation = {
    kind: 'enterprise' | 'business';
    invitationId: string;
    tenantId: string;
    workspaceId: string | null;
    workspaceName: string;
    tenantSlug: string | null;
    plan: string | null;
    role: 'owner' | 'admin' | 'manager' | 'member';
    department: string | null;
    deploymentMode: string | null;
    expiresAt: string;
};

type ClientEntitlements = Entitlements & {
    privateConversationLimitSeconds?: number | null;
    environment?: keyof typeof workspaceEnvironmentLabels;
    enterpriseWorkspace?: boolean;
    enterpriseWorkspaceRole?: 'owner' | 'admin' | 'manager' | 'member' | null;
    deploymentMode?: 'cloud' | 'hybrid' | 'intranet' | null;
    enterpriseSeatLimit?: number | null;
    businessWorkspace?: boolean;
    businessWorkspaceRole?: 'owner' | 'admin' | 'manager' | 'member' | null;
    businessWorkspaceName?: string | null;
    businessSeatLimit?: number | null;
    businessBillingSource?: string | null;
    pendingWorkspaceInvitations?: PendingWorkspaceInvitation[];
    meetingDelegation?: boolean;
    loading: boolean;
    verified: boolean;
    isPlatformAdmin: boolean;
};
const guest: ClientEntitlements = { plan: 'guest', status: 'paid_active', trialEndsAt: null, trialUsed: false, features: [], featureMinimumPlans: {}, loading: false, verified: false, isPlatformAdmin: false };
const initial: ClientEntitlements = { ...guest, loading: true };
const EntitlementsContext = createContext<ClientEntitlements>(initial);

export function hasFeature(entitlements: Pick<ClientEntitlements, 'features' | 'isPlatformAdmin'>, feature: string) {
    return entitlements.isPlatformAdmin || entitlements.features.includes(feature);
}

export function EntitlementsProvider({ children }: { children: ReactNode }) {
    const session = useSession();
    const [value, setValue] = useState<ClientEntitlements>(initial);
    useEffect(() => {
        const originalFetch = window.fetch;
        const intercepted: typeof fetch = async (...args) => {
            const response = await originalFetch.apply(window, args);
            if (response.status === 403 && response.headers.get('content-type')?.includes('application/json')) {
                const result = await response.clone().json().catch(() => null);
                if (result?.code === 'UPGRADE_REQUIRED' && typeof result.requiredPlan === 'string') {
                    window.dispatchEvent(new CustomEvent('qsvc:upgrade-required', { detail: {
                        requiredPlan: result.requiredPlan,
                        ...(typeof result.feature === 'string' ? { feature: result.feature } : {}),
                    } }));
                }
            }
            return response;
        };
        window.fetch = intercepted;
        return () => { if (window.fetch === intercepted) window.fetch = originalFetch; };
    }, []);
    useEffect(() => {
        let active = true;
        let version = 0;
        const token = getToken();
        const isPlatformAdmin = session.status === 'authenticated' && session.profile?.isPlatformAdmin === true;
        if (session.status !== 'authenticated' || !token) {
            setValue({ ...guest, loading: session.status === 'checking' });
            return () => { active = false; };
        }
        setValue(current => ({ ...current, isPlatformAdmin, loading: true }));
        const load = () => {
            const requestVersion = ++version;
            fetch(`${AUTH_API}/api/auth/me/entitlements`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000), cache: 'no-store' })
                .then(response => { if (!response.ok) throw new Error('Entitlements unavailable'); return response.json(); })
                .then(data => {
                    if (!Object.prototype.hasOwnProperty.call(PLAN_LEVEL, data.plan) || !Array.isArray(data.features)) throw new Error('Invalid entitlements');
                    const featureMinimumPlans = data.featureMinimumPlans && typeof data.featureMinimumPlans === 'object' && !Array.isArray(data.featureMinimumPlans)
                        ? data.featureMinimumPlans : {};
                    if (active && requestVersion === version) {
                        setValue({
                            plan: data.plan,
                            status: data.status,
                            trialEndsAt: data.trialEndsAt || null,
                            trialUsed: data.trialUsed === true,
                            features: data.features,
                            featureMinimumPlans,
                            privateConversationLimitSeconds: data.privateConversationLimitSeconds,
                            environment: data.environment,
                            enterpriseWorkspace: data.enterpriseWorkspace === true,
                            enterpriseWorkspaceRole: data.enterpriseWorkspaceRole ?? null,
                            deploymentMode: data.deploymentMode ?? null,
                            enterpriseSeatLimit: typeof data.enterpriseSeatLimit === 'number' ? data.enterpriseSeatLimit : null,
                            businessWorkspace: data.businessWorkspace === true,
                            businessWorkspaceRole: data.businessWorkspaceRole ?? null,
                            businessWorkspaceName: typeof data.businessWorkspaceName === 'string' ? data.businessWorkspaceName : null,
                            businessSeatLimit: typeof data.businessSeatLimit === 'number' ? data.businessSeatLimit : null,
                            businessBillingSource: typeof data.businessBillingSource === 'string' ? data.businessBillingSource : null,
                            pendingWorkspaceInvitations: Array.isArray(data.pendingWorkspaceInvitations) ? data.pendingWorkspaceInvitations : [],
                            meetingDelegation: data.meetingDelegation === true,
                            loading: false,
                            verified: true,
                            isPlatformAdmin: Boolean(data.isPlatformAdmin || isPlatformAdmin),
                        });
                    }
                }).catch(() => { if (active && requestVersion === version) setValue({ ...guest, loading: false, isPlatformAdmin }); });
        };
        window.addEventListener('qsvc:entitlements-refresh', load);
        load();
        return () => { active = false; window.removeEventListener('qsvc:entitlements-refresh', load); };
    }, [session.status, session.profile?.id, session.profile?.role]);
    return <EntitlementsContext.Provider value={value}>{children}</EntitlementsContext.Provider>;
}

export function useEntitlements() { return useContext(EntitlementsContext); }
