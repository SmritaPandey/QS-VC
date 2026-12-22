// Only the same-site meeting service supplies the operator's canonical address.
let siteOrigin: string | undefined;
export function trustedMeetingOrigin(value: unknown): string | undefined {
    if (typeof value !== 'string') return;
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.href !== url.origin + '/' || url.username || url.password ||
            /(^|\.)localhost\.?$|^127\.|^0\.0\.0\.0$|^\[::1?\]$/i.test(url.hostname)) return;
        return url.origin;
    } catch { return; }
}

export async function loadMeetingOrigin() {
    try {
        const response = await fetch('/api/meetings/site-origin', {
            cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(3000),
        });
        if (response.ok) siteOrigin = trustedMeetingOrigin((await response.json()).origin);
    } catch { /* Older servers only support the current workspace address. */ }
}

export function meetingOrigin() {
    return siteOrigin || (typeof window === 'undefined' ? '' : window.location.origin);
}
