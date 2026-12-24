import { useLocation } from 'react-router-dom';
import { useEntitlements } from './entitlements';

export type DeploymentLook = 'intranet' | 'internet';

export type DeploymentLookInputs = {
    viteDeployment?: string | null;
    entitlementsEnvironment?: string | null;
    entitlementsDeploymentMode?: string | null;
    pathname?: string | null;
};

export function resolveDeploymentLook({
    viteDeployment,
    entitlementsEnvironment,
    entitlementsDeploymentMode,
    pathname,
}: DeploymentLookInputs): DeploymentLook {
    if (entitlementsEnvironment === 'onprem-intranet') return 'intranet';
    if (entitlementsEnvironment === 'onprem-online') return 'internet';
    if (entitlementsDeploymentMode === 'intranet') return 'intranet';
    if (viteDeployment === 'onprem') return 'intranet';
    if (pathname?.startsWith('/intranet')) return 'intranet';
    return 'internet';
}

export function deploymentLookMeta(look: DeploymentLook) {
    if (look === 'intranet') {
        return {
            look,
            badgeLabel: 'INTRANET · ON-PREM',
            shortLabel: 'Intranet',
            icon: 'lan',
            description: 'Sovereign private network enclave · Media stays inside your LAN',
        };
    }
    return {
        look,
        badgeLabel: 'CLOUD · INTERNET',
        shortLabel: 'Internet',
        icon: 'public',
        description: 'QS-VC Cloud edge delivery · Global end-to-end encrypted media',
    };
}

export function useDeploymentLook(): DeploymentLook {
    const entitlements = useEntitlements();
    const location = useLocation();
    return resolveDeploymentLook({
        viteDeployment: import.meta.env.VITE_DEPLOYMENT,
        entitlementsEnvironment: entitlements.environment ?? null,
        entitlementsDeploymentMode: entitlements.deploymentMode ?? null,
        pathname: location.pathname,
    });
}
