import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-dom', async importOriginal => {
    const reactDom = await importOriginal<typeof import('react-dom')>();
    return { ...reactDom, createPortal: (node: unknown) => node };
});

import MeetingLiveStreaming, { formatBroadcastTimer, liveStreamsBase, validateLiveDestination } from './MeetingLiveStreaming';

describe('MeetingLiveStreaming E2EE option', () => {
    const baseProps = {
        container: {} as HTMLElement,
        onClosePanel: vi.fn(),
        meetingCode: 'QS-TEST-E2EE',
        isHost: true,
        connected: true,
        createComposite: vi.fn() as any,
        onNotice: vi.fn(),
        onStreamingChange: vi.fn().mockResolvedValue(undefined),
    };

    it('offers an in-meeting switch to turn off E2EE instead of forcing recreation', () => {
        const html = renderToStaticMarkup(createElement(MeetingLiveStreaming, {
            ...baseProps,
            e2eeRequired: true,
            onDisableE2EE: vi.fn().mockResolvedValue(undefined),
        }));
        expect(html).toContain('Instead of ending and recreating this session, you can switch end-to-end encryption off for everyone in this meeting');
        expect(html).toContain('Turn off end-to-end encryption to broadcast');
        expect(html).toContain('Eligible hosts can still record locally to their device');
        expect(html).not.toContain('Unavailable in end-to-end encrypted meetings.');
    });

    it('explains why switching is blocked when inside a breakout or unauthenticated', () => {
        const html = renderToStaticMarkup(createElement(MeetingLiveStreaming, {
            ...baseProps,
            e2eeRequired: true,
            disableE2EEReason: 'Return to the main meeting to turn off end-to-end encryption.',
        }));
        expect(html).toContain('Unavailable in end-to-end encrypted meetings. Return to the main meeting to turn off end-to-end encryption.');
        expect(html).toContain('Eligible hosts can still record locally to their device.');
    });

    it('shows YouTube and Facebook broadcast fields once E2EE is turned off', () => {
        const html = renderToStaticMarkup(createElement(MeetingLiveStreaming, {
            ...baseProps,
            e2eeRequired: false,
            onDisableE2EE: vi.fn().mockResolvedValue(undefined),
        }));
        expect(html).toContain('Send this meeting’s visible video and audio to your YouTube or Facebook destination');
        expect(html).not.toContain('Turn off end-to-end encryption to broadcast');
    });

    it('normalizes recording service URLs across dev, docker, and production paths', () => {
        expect(liveStreamsBase('')).toBe('');
        expect(liveStreamsBase('http://localhost:4004/')).toBe('http://localhost:4004');
        expect(liveStreamsBase('https://meet.qsvcmeet.com/api/recordings')).toBe('https://meet.qsvcmeet.com');
        expect(liveStreamsBase('https://meet.qsvcmeet.com/api/recordings/')).toBe('https://meet.qsvcmeet.com');
    });

    it('validates YouTube and Facebook RTMPS URLs client-side without clearing typed drafts', () => {
        expect(validateLiveDestination('youtube', 'rtmps://a.rtmps.youtube.com/live2/stream-key')).toEqual({ valid: true });
        expect(validateLiveDestination('facebook', 'rtmps://live-api-s.facebook.com:443/rtmp/fb-key')).toEqual({ valid: true });
        expect(validateLiveDestination('youtube', 'rtmp://a.rtmps.youtube.com/live2/stream-key').message).toContain('rtmps://');
        expect(validateLiveDestination('facebook', 'rtmps://live-api-s.facebook.com:443/rtmp/').message).toContain('/rtmp/');
        expect(formatBroadcastTimer(65)).toBe('01:05');
        expect(formatBroadcastTimer(3665)).toBe('1:01:05');
    });
});
