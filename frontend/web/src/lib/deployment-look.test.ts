import { describe, expect, it } from 'vitest';
import { deploymentLookMeta, resolveDeploymentLook } from './deployment-look';

describe('deployment look resolution (Intranet vs Internet)', () => {
    it('picks intranet for onprem-intranet, intranet tenant mode, VITE_DEPLOYMENT=onprem, and /intranet routes', () => {
        expect(resolveDeploymentLook({ entitlementsEnvironment: 'onprem-intranet' })).toBe('intranet');
        expect(resolveDeploymentLook({ entitlementsDeploymentMode: 'intranet' })).toBe('intranet');
        expect(resolveDeploymentLook({ viteDeployment: 'onprem' })).toBe('intranet');
        expect(resolveDeploymentLook({ pathname: '/intranet' })).toBe('intranet');
    });

    it('picks internet for hosted cloud or explicit onprem-online deployments', () => {
        expect(resolveDeploymentLook({ entitlementsEnvironment: 'hosted-online' })).toBe('internet');
        expect(resolveDeploymentLook({ viteDeployment: 'onprem', entitlementsEnvironment: 'onprem-online' })).toBe('internet');
        expect(resolveDeploymentLook({ pathname: '/app' })).toBe('internet');
    });

    it('exposes distinct UI metadata and labels for Intranet and Internet looks', () => {
        const intranet = deploymentLookMeta('intranet');
        const internet = deploymentLookMeta('internet');
        expect(intranet.badgeLabel).toBe('INTRANET · ON-PREM');
        expect(intranet.icon).toBe('lan');
        expect(internet.badgeLabel).toBe('CLOUD · INTERNET');
        expect(internet.icon).toBe('public');
        expect(intranet.description).not.toBe(internet.description);
    });
});
