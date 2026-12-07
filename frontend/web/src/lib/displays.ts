import { AUTH_API } from './session';
import type { SignageItem } from '../components/SignageEditor';

const origin = (import.meta.env.VITE_MEETING_URL || import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');
const api = `${origin.endsWith('/api/meetings') ? origin : origin + '/api/meetings'}/displays`;

export type DisplayMode = 'signage' | 'presentation';
export type Presentation = {
    id: string;
    offer: RTCSessionDescriptionInit;
    answer?: RTCSessionDescriptionInit | null;
    iceServers?: RTCIceServer[];
};
export type ManagedDisplay = {
    id: string;
    name: string;
    online: boolean;
    mode: DisplayMode;
    items: SignageItem[];
    presenting?: boolean;
    presentationState?: 'idle' | 'connecting' | 'presenting';
};
export type DisplayPlayerState = {
    paired: boolean;
    name?: string;
    code?: string;
    expiresAt?: string;
    mode?: DisplayMode;
    items?: SignageItem[];
    session?: Presentation | null;
};

export class DisplayRequestError extends Error {
    constructor(public status: number, message: string) {
        super(message);
    }
}

export async function displayRequest<T>(path: string, token?: string, options: RequestInit = {}): Promise<T> {
    const timeout = AbortSignal.timeout(8000);
    const response = await fetch(api + path, {
        ...options,
        cache: 'no-store',
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
        headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        },
    });
    if (response.status === 204) return undefined as T;
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new DisplayRequestError(response.status, data?.error || 'Could not reach the display service.');
    if (data === null) throw new Error('The display service returned an invalid response.');
    return data as T;
}

export async function presentationRelays(token: string, signal: AbortSignal): Promise<RTCIceServer[]> {
    try {
        const response = await fetch(`${AUTH_API}/api/auth/turn-credentials`, {
            headers: { Authorization: `Bearer ${token}` },
            cache: 'no-store',
            signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
        });
        if (!response.ok) return [];
        const data = await response.json();
        return Array.isArray(data.iceServers) ? data.iceServers : [];
    } catch {
        return [];
    }
}

export function gatheredDescription(peer: RTCPeerConnection, signal: AbortSignal): Promise<RTCSessionDescriptionInit> {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const complete = () => {
            cleanUp();
            if (!peer.localDescription) reject(new Error('Could not prepare the presentation connection.'));
            else resolve(peer.localDescription.toJSON());
        };
        const abort = () => { cleanUp(); reject(signal.reason); };
        const update = () => { if (peer.iceGatheringState === 'complete') complete(); };
        const timer = window.setTimeout(complete, 5000);
        const cleanUp = () => {
            window.clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            peer.removeEventListener('icegatheringstatechange', update);
        };
        peer.addEventListener('icegatheringstatechange', update);
        signal.addEventListener('abort', abort, { once: true });
        update();
    });
}

export async function photoPresentation(file: File, signal: AbortSignal): Promise<MediaStream> {
    if (file.size > 25 * 1024 * 1024 || !/^image\/(png|jpeg|webp|gif|avif|heic|heif)$/.test(file.type)) {
        throw new Error('Choose a supported photo up to 25 MB.');
    }
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const context = canvas.getContext('2d');
    if (!context || typeof canvas.captureStream !== 'function') throw new Error('This browser cannot present a photo.');
    const url = URL.createObjectURL(file);
    try {
        const image = new Image();
        image.src = url;
        await image.decode();
        signal.throwIfAborted();
        const stream = canvas.captureStream(5);
        const scale = Math.min(canvas.width / image.width, canvas.height / image.height);
        const width = image.width * scale;
        const height = image.height * scale;
        const draw = () => {
            context.fillStyle = '#000';
            context.fillRect(0, 0, canvas.width, canvas.height);
            context.drawImage(image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
        };
        draw();
        const timer = window.setInterval(draw, 500);
        signal.addEventListener('abort', () => window.clearInterval(timer), { once: true });
        return stream;
    } finally {
        URL.revokeObjectURL(url);
    }
}

export function activeSignageItems(items: SignageItem[], now: number): SignageItem[] {
    return items.filter(item => (!item.startsAt || Date.parse(item.startsAt) <= now)
        && (!item.endsAt || Date.parse(item.endsAt) > now));
}

export function safeSignageSource(value: string): string | undefined {
    try {
        const source = new URL(value);
        if (source.protocol === 'https:' && !source.username && !source.password) return source.href;
    } catch { /* The item has no playable source. */ }
}
