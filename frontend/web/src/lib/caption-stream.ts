import type { CaptionEntry } from '../components/CaptionOverlay';
import { LANGUAGES } from './realtime-translation';

export interface TranscriptEntry { id: string; peerId?: string; speaker: string; language: string; text: string; timestamp: number }

/** Replace a caption with the same id (interim → final → translated) or append; keep the last 40. */
export function upsertCaption(list: CaptionEntry[], entry: CaptionEntry): CaptionEntry[] {
    const index = list.findIndex(item => item.id === entry.id);
    if (index === -1) return [...list.slice(-39), entry];
    // Never let a late interim overwrite a finished line.
    if (list[index].isFinal && !entry.isFinal) return list;
    const next = list.slice();
    next[index] = entry;
    return next;
}

export function needsCaptionTranslation(source: string, target: string): boolean {
    if (target === 'original') return false;
    const [src, ...from] = source.toLowerCase().split('-');
    const [dst, ...to] = target.toLowerCase().split('-');
    if (src !== dst) return true;
    if (src === 'zh' || [...from, ...to].some(part => part.length === 4)) return from.join('-') !== to.join('-');
    return false;
}

export function supportedSpeechLanguage(languages: { code: string }[], selected: string): string | undefined {
    const code = selected.toLowerCase();
    return (languages.find(item => item.code.toLowerCase() === code)
        ?? languages.find(item => item.code.toLowerCase() === code.split('-')[0]))?.code;
}

export function defaultListeningLanguage(languages: { code: string }[], saved: string | null, reading: string, speaking: string): string {
    return supportedSpeechLanguage(languages, saved || '')
        ?? supportedSpeechLanguage(languages, reading)
        ?? supportedSpeechLanguage(languages, speaking)
        ?? supportedSpeechLanguage(languages, 'en-US')
        ?? languages[0]?.code
        ?? '';
}

/**
 * Options for "I speak". With server recognition, only languages the speech service reports;
 * otherwise the browser-recognition languages. The current choice is always kept selectable.
 */
export function captionLanguageOptions(serverLanguages: { code: string; name: string }[] | null, current: string, providerLanguages: { code: string; name: string }[] = []): { code: string; label: string }[] {
    const label = (code: string, fallback: string) => {
        const info = LANGUAGES.find(item => item.code === code) || LANGUAGES.find(item => item.code.split('-')[0] === code.split('-')[0]);
        return info ? `${info.nativeName} · ${info.name}` : fallback !== code ? fallback : new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code;
    };
    let options: { code: string; label: string }[];
    if (serverLanguages) {
        options = serverLanguages.map(language => {
            if (language.code.includes('-')) return { code: language.code, label: label(language.code, language.name) };
            const regional = LANGUAGES.find(item => item.code.split('-')[0] === language.code && item.code.endsWith('-IN'))
                || LANGUAGES.find(item => item.code.split('-')[0] === language.code);
            return { code: regional?.code || language.code, label: label(language.code, language.name) };
        });
    } else {
        options = LANGUAGES.filter(item => item.sttSupported).map(item => ({ code: item.code, label: `${item.nativeName} · ${item.name}` }));
        for (const { code, name } of providerLanguages) {
            if (!options.some(option => option.code === code || option.code.split('-')[0] === code)) {
                options.push({ code, label: label(code, name) });
            }
        }
    }
    const seen = new Set<string>();
    options = options.filter(option => !seen.has(option.code) && seen.add(option.code));
    if (!options.some(option => option.code === current)) {
        const unavailable = serverLanguages && !supportedSpeechLanguage(serverLanguages, current);
        options.unshift({ code: current, label: label(current, current) + (unavailable ? ' (unavailable)' : '') });
    }
    return options;
}

const pad = (value: number, size = 2) => String(value).padStart(size, '0');
const clock = (ms: number) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
function srtTime(ms: number) {
    const safe = Math.max(0, Math.round(ms));
    return `${pad(Math.floor(safe / 3_600_000))}:${pad(Math.floor(safe / 60_000) % 60)}:${pad(Math.floor(safe / 1000) % 60)},${pad(safe % 1000, 3)}`;
}

export function transcriptToText(entries: TranscriptEntry[], minutes = ''): string {
    const body = entries.map(entry => `[${clock(entry.timestamp)}] ${entry.speaker}: ${entry.text}`).join('\n');
    return (minutes.trim() ? `${minutes.trim()}\n\n---\n\nTranscript\n\n` : '') + body + '\n';
}

export function transcriptToSrt(entries: TranscriptEntry[]): string {
    if (!entries.length) return '';
    const start = entries[0].timestamp;
    return entries.map((entry, index) => {
        const from = entry.timestamp - start;
        const next = entries[index + 1] ? entries[index + 1].timestamp - start : from + 4000;
        const to = Math.max(Math.min(next, from + 6000), from + 800);
        return `${index + 1}\n${srtTime(from)} --> ${srtTime(to)}\n${entry.speaker}: ${entry.text}\n`;
    }).join('\n');
}

export function downloadText(filename: string, text: string, type = 'text/plain;charset=utf-8') {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const link = document.createElement('a');
    link.href = url; link.download = filename.replace(/[^\w.-]+/g, '-');
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}


export interface CaptionCaptureInput {
    connected: boolean;
    capabilitiesReady: boolean;
    showCaptions: boolean;
    canShareSpeech: boolean;
    shareSpeech: boolean;
    audioMuted: boolean;
    translatedSpeaking: boolean;
    micReady: boolean;
    serverAvailable: boolean;
    browserSupported: boolean;
    preferBrowser: boolean;
    allowServerTranscription: boolean;
    manualSpeechOff: boolean;
    manualServerOptOut: boolean;
}

export interface CaptionCapturePlan {
    recognitionSupported: boolean;
    serverAsr: boolean;
    shouldAutoEnableShareSpeech: boolean;
    shouldAutoGrantServerConsent: boolean;
    mode: 'server' | 'browser' | 'idle';
}

/** Decide whether speech-to-caption sharing should auto-start and which recognition backend to run. */
export function resolveCaptionCapturePlan(input: CaptionCaptureInput): CaptionCapturePlan {
    const canTryServer = input.serverAvailable && !input.manualServerOptOut;
    const recognitionSupported = (input.serverAvailable && input.allowServerTranscription) || canTryServer || input.browserSupported;
    const serverAsr = input.serverAvailable && !input.preferBrowser && input.allowServerTranscription;

    const eligibleToAutoStart = input.connected
        && input.capabilitiesReady
        && input.showCaptions
        && input.canShareSpeech
        && !input.manualSpeechOff
        && recognitionSupported
        && (!(input.serverAvailable && !input.preferBrowser && input.manualServerOptOut) || input.browserSupported);

    const shouldAutoGrantServerConsent = eligibleToAutoStart
        && input.serverAvailable
        && !input.preferBrowser
        && !input.manualServerOptOut
        && !input.allowServerTranscription;

    const shouldAutoEnableShareSpeech = eligibleToAutoStart && !input.shareSpeech;

    const canRunEngine = input.connected
        && input.capabilitiesReady
        && input.shareSpeech
        && input.canShareSpeech
        && !input.audioMuted
        && !input.translatedSpeaking
        && input.micReady;

    let mode: 'server' | 'browser' | 'idle' = 'idle';
    if (canRunEngine) {
        if (serverAsr) mode = 'server';
        else if (!serverAsr && input.browserSupported) mode = 'browser';
    }

    return {
        recognitionSupported,
        serverAsr,
        shouldAutoEnableShareSpeech,
        shouldAutoGrantServerConsent,
        mode,
    };
}

export function mergeCaptionHistory(
    existing: CaptionEntry[],
    history: Array<{ id: string; peerId: string; displayName: string; text: string; language: string; timestamp: number }>,
    myPeerId: string,
    myDisplayName: string,
    now = Date.now(),
): CaptionEntry[] {
    let next = existing;
    for (const item of history) {
        if (!item?.id || !item?.text?.trim()) continue;
        next = upsertCaption(next, {
            id: item.id,
            peerId: item.peerId,
            speakerName: item.peerId === myPeerId ? `${myDisplayName} (You)` : item.displayName || 'Participant',
            text: item.text,
            isFinal: true,
            timestamp: item.timestamp,
            receivedAt: now,
            language: item.language,
            label: 'Original',
        });
    }
    return next;
}
