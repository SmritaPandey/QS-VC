import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { resolveCaptionCapturePlan, type CaptionCaptureInput } from '../lib/caption-stream';
import MeetingCaptions from './MeetingCaptions';

const basePlanInput: CaptionCaptureInput = {
    connected: true,
    capabilitiesReady: true,
    showCaptions: true,
    canShareSpeech: true,
    shareSpeech: true,
    audioMuted: false,
    translatedSpeaking: false,
    micReady: true,
    serverAvailable: false,
    browserSupported: true,
    preferBrowser: false,
    allowServerTranscription: true,
    manualSpeechOff: false,
    manualServerOptOut: false,
};

describe('automatic caption capture planning', () => {
    it('auto-enables speech sharing and starts browser recognition automatically without manual opt-in', () => {
        const plan = resolveCaptionCapturePlan({
            ...basePlanInput,
            shareSpeech: false,
            serverAvailable: false,
            browserSupported: true,
        });
        expect(plan.shouldAutoEnableShareSpeech).toBe(true);
        expect(plan.mode).toBe('idle');

        const activePlan = resolveCaptionCapturePlan({
            ...basePlanInput,
            shareSpeech: true,
            serverAvailable: false,
            browserSupported: true,
        });
        expect(activePlan.mode).toBe('browser');
    });

    it('auto-grants server processor consent when ASR is available and chooses server mode after capabilities & mic ready', () => {
        const beforeCaps = resolveCaptionCapturePlan({
            ...basePlanInput,
            capabilitiesReady: false,
            serverAvailable: true,
        });
        expect(beforeCaps.mode).toBe('idle');
        expect(beforeCaps.shouldAutoEnableShareSpeech).toBe(false);

        const beforeMic = resolveCaptionCapturePlan({
            ...basePlanInput,
            serverAvailable: true,
            micReady: false,
        });
        expect(beforeMic.mode).toBe('idle');

        const needsConsent = resolveCaptionCapturePlan({
            ...basePlanInput,
            serverAvailable: true,
            allowServerTranscription: false,
            shareSpeech: false,
        });
        expect(needsConsent.shouldAutoGrantServerConsent).toBe(true);
        expect(needsConsent.shouldAutoEnableShareSpeech).toBe(true);

        const activeServer = resolveCaptionCapturePlan({
            ...basePlanInput,
            serverAvailable: true,
            allowServerTranscription: true,
            shareSpeech: true,
            micReady: true,
        });
        expect(activeServer.serverAsr).toBe(true);
        expect(activeServer.mode).toBe('server');
    });

    it('falls back to browser recognition automatically when preferBrowser is flipped after server error', () => {
        const fallback = resolveCaptionCapturePlan({
            ...basePlanInput,
            serverAvailable: true,
            preferBrowser: true,
            browserSupported: true,
        });
        expect(fallback.serverAsr).toBe(false);
        expect(fallback.mode).toBe('browser');
    });

    it('respects muted mic, audience restriction, translated audio playback, and manual opt-out', () => {
        expect(resolveCaptionCapturePlan({ ...basePlanInput, audioMuted: true }).mode).toBe('idle');
        expect(resolveCaptionCapturePlan({ ...basePlanInput, translatedSpeaking: true }).mode).toBe('idle');
        expect(resolveCaptionCapturePlan({ ...basePlanInput, canShareSpeech: false }).shouldAutoEnableShareSpeech).toBe(false);
        expect(resolveCaptionCapturePlan({ ...basePlanInput, manualSpeechOff: true, shareSpeech: false }).shouldAutoEnableShareSpeech).toBe(false);
        expect(resolveCaptionCapturePlan({ ...basePlanInput, manualServerOptOut: true, serverAvailable: true, browserSupported: false, allowServerTranscription: false }).shouldAutoGrantServerConsent).toBe(false);
    });
});

describe('MeetingCaptions settings UI', () => {
    it('opens the microphone section by default and keeps speech toggle unlocked when connected', () => {
        const noop = vi.fn();
        const html = renderToStaticMarkup(createElement(MeetingCaptions, {
            open: true,
            onClose: noop,
            connected: true,
            audioMuted: false,
            translatedSpeaking: false,
            hasSavedSpeakingLanguage: false,
            speakingLanguage: 'en-US',
            onSpeakingLanguageChange: noop,
            onUseDetectedLanguage: noop,
            displayName: 'Asha',
            myPeerId: () => 'peer-1',
            stopRecognition: { current: noop },
            onSpeakingChange: noop,
            showCaptions: true,
            onShowCaptionsChange: noop,
            shareSpeech: true,
            onShareSpeechChange: noop,
            getMicTrack: () => ({ readyState: 'live' } as MediaStreamTrack),
            micReady: true,
            canShareSpeech: true,
        }));

        expect(html).toContain('<details class="caption-settings-group" open="">');
        expect(html).toContain('Show meeting captions');
        expect(html).toContain('Captions start automatically when participants speak');
    });
});
