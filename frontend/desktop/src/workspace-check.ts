export async function workspaceError(url: URL, fetchWorkspace: (url: string, options: RequestInit) => Promise<Response>): Promise<string | null> {
    const origin = new URL('api/auth/sso/personal/providers', url);
    const signal = AbortSignal.timeout(8000);
    try {
        const response = await fetchWorkspace(origin.href, {
            signal, redirect: 'manual', cache: 'no-store',
            headers: { Accept: 'application/json' },
        });
        if (!response.headers.get('content-type')?.includes('application/json')) {
            void response.body?.cancel().catch(() => undefined);
            return 'This address did not return the QS-VC workspace. Check the server IP or hostname and HTTPS port.';
        }
        const data = await response.json().catch(() => null);
        if (response.status === 403 && data?.code === 'ONPREM_TRIAL_EXPIRED') {
            return 'This QS-VC installation needs activation. Contact your workspace administrator.';
        }
        if (response.status === 503 && data?.code === 'ONPREM_TRIAL_UNAVAILABLE') {
            return 'This QS-VC installation could not verify activation. Contact your workspace administrator.';
        }
        return response.ok && Array.isArray(data?.providers) ? null : 'This address did not return the QS-VC workspace. Check the server IP or hostname and HTTPS port.';
    } catch (error) {
        const details = error instanceof Error ? error.message : '';
        if (/ERR_CERT_COMMON_NAME_INVALID/.test(details)) return 'The HTTPS certificate does not cover this IP address or hostname. Use the address on the certificate.';
        if (/ERR_CERT_|ERR_SSL_/.test(details)) return 'HTTPS verification failed. Check the server certificate and whether this device trusts its certificate authority.';
        if (/ERR_NAME_NOT_RESOLVED/.test(details)) return 'The workspace name could not be resolved. Check the private DNS name and connect to the office network or VPN.';
        if (signal.aborted || /ERR_TIMED_OUT/.test(details)) return 'The workspace did not respond in time. Check the LAN or VPN route and HTTPS port.';
        return 'The app could not connect to the workspace. Check the HTTPS address in your browser on this device.';
    }
}
