import { getToken } from './session';

const rawBase = (import.meta.env.VITE_MEETING_URL || import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');
export const WEBINAR_API = `${rawBase.endsWith('/api/meetings') ? rawBase : `${rawBase}/api/meetings`}/webinars`;

export type WebinarFieldType = 'text' | 'email' | 'tel' | 'select';

export interface WebinarCustomField {
    id: string;
    label: string;
    type: WebinarFieldType;
    required: boolean;
    options?: string[];
}

export interface WebinarBranding {
    logoUrl: string;
    backgroundUrl: string;
    introVideoUrl: string;
    accent: string;
}

export interface WebinarSpeaker {
    name: string;
    role: 'speaker' | 'moderator';
    userId?: string;
}

export interface WebinarRegistration {
    id: string;
    name: string;
    email: string;
    answers: Record<string, string>;
    status: 'pending' | 'approved' | 'rejected';
    createdAt: string;
}

export interface OwnedWebinarMeeting {
    id: string;
    title: string;
    meetingCode?: string;
    scheduledStart: string | null;
    scheduledEnd?: string | null;
    status?: string;
}

export interface WebinarData {
    id?: string;
    publicId?: string;
    meetingId: string;
    meetingCode?: string;
    meetingTitle?: string;
    scheduledStart?: string | null;
    scheduledEnd?: string | null;
    meetingStatus?: string;
    title: string;
    description: string;
    registrationLimit: number;
    canRemove?: boolean;
    published: boolean;
    customFields: WebinarCustomField[];
    branding: WebinarBranding;
    speakers: WebinarSpeaker[];
    pendingCount?: number;
    approvedCount?: number;
    registeredCount?: number;
    remainingSpots?: number;
    registrationOpen?: boolean;
    registrations?: WebinarRegistration[];
    registrationOffset?: number;
    nextOffset?: number | null;
}

export const EMPTY_WEBINAR_BRANDING: WebinarBranding = {
    logoUrl: '',
    backgroundUrl: '',
    introVideoUrl: '',
    accent: '#006d77',
};

export const EMPTY_WEBINAR: WebinarData = {
    meetingId: '',
    title: '',
    description: '',
    registrationLimit: 100,
    published: false,
    customFields: [],
    branding: { ...EMPTY_WEBINAR_BRANDING },
    speakers: [],
};

export class WebinarApiError extends Error {
    status: number;
    fieldErrors?: Record<string, string>;
    invalidReceipt?: boolean;

    constructor(message: string, status: number, fieldErrors?: Record<string, string>, invalidReceipt?: boolean) {
        super(message);
        this.name = 'WebinarApiError';
        this.status = status;
        this.fieldErrors = fieldErrors;
        this.invalidReceipt = invalidReceipt;
    }
}

export async function webinarRequest<T = any>(path: string, options: RequestInit = {}): Promise<T> {
    const token = getToken();
    const extraHeaders = options.headers && !(options.headers instanceof Headers) && !Array.isArray(options.headers)
        ? options.headers as Record<string, string>
        : {};
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(token && !path.startsWith('/public/') ? { Authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
    };
    const response = await fetch(`${WEBINAR_API}${path}`, { ...options, headers });
    const data: any = typeof response.json === 'function'
        ? await response.json().catch(() => null)
        : typeof response.text === 'function'
            ? await response.text().then(t => { try { return t ? JSON.parse(t) : null; } catch { return null; } })
            : null;
    if (!response.ok) {
        const detail = typeof data?.error === 'string' && data.error.trim()
            ? data.error.trim()
            : response.status === 401
                ? 'Your session expired. Sign in again to continue.'
                : response.status === 403
                    ? 'Upgrade your plan or check workspace permissions to use webinar registration.'
                    : response.status === 404
                        ? 'This webinar or registration record could not be found.'
                        : `Request failed (HTTP ${response.status}).`;
        throw new WebinarApiError(detail, response.status, data?.fieldErrors, Boolean(data?.invalidReceipt));
    }
    return data as T;
}

export async function createWebinarRoom(input: {
    title: string;
    scheduledStart?: string;
    durationMinutes?: number;
    maxParticipants?: number;
    e2eeRequired?: boolean;
}): Promise<OwnedWebinarMeeting> {
    const res = await webinarRequest<{ meeting: OwnedWebinarMeeting }>('/rooms', {
        method: 'POST',
        body: JSON.stringify(input),
    });
    return res.meeting;
}

let fieldSeq = 0;
export function nextCustomFieldId(existing: Array<{ id: string }>): string {
    const used = new Set(existing.map(item => item.id));
    let candidate = '';
    do {
        fieldSeq = (fieldSeq + 1) % 10000;
        candidate = `field_${Date.now().toString(36)}_${fieldSeq}`;
    } while (used.has(candidate) || candidate.length > 30);
    return candidate;
}

export function normalizeHexColor(value: string | null | undefined): string {
    const trimmed = (value || '').trim();
    if (!trimmed) return '#006d77';
    const shortMatch = /^#([a-f0-9]{3})$/i.exec(trimmed);
    if (shortMatch) {
        const [r, g, b] = shortMatch[1].split('');
        return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
    }
    return /^#[a-f0-9]{6}$/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

export function isValidClientMediaUrl(value: string): boolean {
    const trimmed = value.trim();
    if (!trimmed) return true;
    if (trimmed.length > 2048 || /[\s\u0000-\u001F]/.test(trimmed)) return false;
    if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
    try {
        const parsed = new URL(trimmed);
        if (parsed.username || parsed.password) return false;
        if (parsed.protocol === 'https:') return true;
        return parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    } catch {
        return false;
    }
}

export function normalizeWebinarRecord(raw: Partial<WebinarData> | null | undefined): WebinarData {
    const b = raw?.branding || ({} as Partial<WebinarBranding>);
    return {
        ...EMPTY_WEBINAR,
        ...(raw || {}),
        meetingId: typeof raw?.meetingId === 'string' ? raw.meetingId : '',
        title: typeof raw?.title === 'string' ? raw.title : '',
        description: typeof raw?.description === 'string' ? raw.description : '',
        registrationLimit: Number.isFinite(Number(raw?.registrationLimit)) && Number(raw?.registrationLimit) >= 1
            ? Math.min(30000, Math.round(Number(raw?.registrationLimit)))
            : 100,
        published: Boolean(raw?.published),
        customFields: Array.isArray(raw?.customFields) ? raw.customFields : [],
        branding: {
            logoUrl: typeof b.logoUrl === 'string' ? b.logoUrl : '',
            backgroundUrl: typeof b.backgroundUrl === 'string' ? b.backgroundUrl : '',
            introVideoUrl: typeof b.introVideoUrl === 'string' ? b.introVideoUrl : '',
            accent: normalizeHexColor(typeof b.accent === 'string' ? b.accent : '#006d77'),
        },
        speakers: Array.isArray(raw?.speakers)
            ? raw.speakers.map(s => ({
                name: s.name || '',
                role: s.role === 'moderator' ? 'moderator' : 'speaker',
                ...(s.userId ? { userId: s.userId } : {}),
            }))
            : [],
    };
}

export function prepareWebinarPayload(form: WebinarData): WebinarData {
    const meetingId = (form.meetingId || '').trim();
    if (!meetingId) {
        throw new Error('Select a webinar room or create one above before saving.');
    }
    const title = (form.title || '').trim();
    if (!title) {
        throw new Error('Enter a webinar title.');
    }
    const limit = Math.round(Number(form.registrationLimit));
    if (!Number.isFinite(limit) || limit < 1 || limit > 30000) {
        throw new Error('Registration limit must be between 1 and 30,000.');
    }
    const accent = normalizeHexColor(form.branding?.accent);
    if (!/^#[a-f0-9]{6}$/i.test(accent)) {
        throw new Error('Accent colour must be a valid hex code like #006d77.');
    }
    const logoUrl = (form.branding?.logoUrl || '').trim();
    const backgroundUrl = (form.branding?.backgroundUrl || '').trim();
    const introVideoUrl = (form.branding?.introVideoUrl || '').trim();
    for (const [label, url] of [
        ['Logo URL', logoUrl],
        ['Banner image URL', backgroundUrl],
        ['Intro video URL', introVideoUrl],
    ] as const) {
        if (!isValidClientMediaUrl(url)) {
            throw new Error(`${label} must use an HTTPS link (or same-origin /path) without embedded credentials.`);
        }
    }

    const customFields: WebinarCustomField[] = (form.customFields || []).map((field, index) => {
        const label = (field.label || '').trim();
        if (!label) {
            throw new Error(`Enter a label for custom field #${index + 1} or remove it.`);
        }
        const type: WebinarFieldType = field.type || 'text';
        const cleanedOptions = type === 'select'
            ? (field.options || []).map(o => o.trim()).filter(Boolean).slice(0, 10)
            : undefined;
        if (type === 'select' && (!cleanedOptions || !cleanedOptions.length)) {
            throw new Error(`Add at least one non-empty choice for "${label}".`);
        }
        return {
            id: field.id,
            label,
            type,
            required: Boolean(field.required),
            ...(cleanedOptions ? { options: cleanedOptions } : {}),
        };
    });

    if (new Set(customFields.map(f => f.id)).size !== customFields.length) {
        throw new Error('Duplicate custom field identifiers were found. Remove and re-add the duplicate field.');
    }

    const speakers: WebinarSpeaker[] = (form.speakers || [])
        .filter(speaker => (speaker.name || '').trim() || (speaker.userId || '').trim())
        .map((speaker, index) => {
            const name = (speaker.name || '').trim();
            if (!name) {
                throw new Error(`Enter a display name for speaker #${index + 1}.`);
            }
            const userId = (speaker.userId || '').trim();
            return {
                name,
                role: speaker.role === 'moderator' ? 'moderator' : 'speaker',
                ...(userId ? { userId } : {}),
            };
        });

    return {
        ...form,
        meetingId,
        title,
        description: (form.description || '').trim(),
        registrationLimit: limit,
        published: Boolean(form.published),
        customFields,
        branding: { logoUrl, backgroundUrl, introVideoUrl, accent },
        speakers,
    };
}

export function sanitizeReceiptToken(raw: string | null | undefined): string | null {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    return /^[A-Za-z0-9_-]{43}$/.test(trimmed) ? trimmed : null;
}

export function formatWebinarSchedule(start?: string | null, end?: string | null): string {
    if (!start) return 'On-demand / instant room (opens when host starts)';
    const startMs = Date.parse(start);
    if (!Number.isFinite(startMs)) return 'Scheduled room';
    const startLabel = new Date(startMs).toLocaleString(undefined, {
        weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
    const endMs = end ? Date.parse(end) : NaN;
    if (!Number.isFinite(endMs)) return startLabel;
    const endLabel = new Date(endMs).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    return `${startLabel} – ${endLabel}`;
}
