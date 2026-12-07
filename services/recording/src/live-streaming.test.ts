import { describe, expect, it } from 'vitest';
import { liveDestination } from './live-streaming.js';

describe('per-broadcast destination validation', () => {
    it('accepts a full URL for the selected provider', () => {
        const youtube = 'rtmps://a.rtmps.youtube.com:443/live2/test-key';
        const facebook = 'rtmps://live-api-s.facebook.com:443/rtmp/test-key?s_bl=1';
        expect(liveDestination('youtube', youtube)).toBe(youtube);
        expect(liveDestination('facebook', facebook)).toBe(facebook);
        expect(liveDestination('facebook', youtube)).toBeNull();
    });

    it.each([
        undefined, 'rtmp://a.rtmps.youtube.com/live2/test-key',
        'rtmps://a.rtmps.youtube.com/live2/', 'rtmps://a.rtmps.youtube.com:8443/live2/test-key',
        'rtmps://a.rtmps.youtube.com.example.test/live2/test-key',
        'rtmps://user@a.rtmps.youtube.com/live2/test-key',
        'rtmps://a.rtmps.youtube.com/live2/../test-key',
    ])('rejects an unsupported destination', value => {
        expect(liveDestination('youtube', value)).toBeNull();
    });
});
