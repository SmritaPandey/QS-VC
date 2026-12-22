import { expect, it, vi } from 'vitest';
import { loadMeetingOrigin, meetingOrigin, trustedMeetingOrigin } from './meeting-origin';
import { meetingJoinPath } from './meeting-join-path';

it.each(['http://meet.example','https://localhost:443','https://127.1','https://[::1]',
    'https://a:b@vc.example','https://vc.example/other','https://vc.example?next=bad','invalid'])
('rejects unsafe invitation base %s', value => expect(trustedMeetingOrigin(value)).toBeUndefined());

it('uses the same configured site for links from a LAN alias and accepts only trusted destinations', async () => {
    const lan = 'https://192.168.8.106:18443';
    expect(trustedMeetingOrigin(lan)).toBe(lan);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({origin:'https://meet.example/'})));
    try {
        await loadMeetingOrigin();
        expect(meetingOrigin()).toBe('https://meet.example');
        const path = '/meeting/QS-ABCD/preview?guest=test';
        expect(meetingJoinPath(meetingOrigin()+path, lan)).toBe(path);
        expect(meetingJoinPath('https://other.example'+path, lan)).toBeUndefined();
    } finally { vi.unstubAllGlobals(); }
});
