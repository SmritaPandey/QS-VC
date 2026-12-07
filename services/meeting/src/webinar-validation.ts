import { z } from 'zod';

const DAY_MS = 86_400_000;
const ROOM_DURATION_DEFAULT_MINUTES = 60;
const INSTANT_WEBINAR_TOKEN_TTL_DAYS = 7;

export const idSchema = z.string().uuid('Invalid identifier.');
export const receiptSchema = z.preprocess(
    value => (typeof value === 'string' ? value.trim() : value),
    z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Registration receipt must be a valid 43-character token.'),
);

export function normalizeMediaUrl(value: string): boolean {
    const trimmed = value.trim();
    if (!trimmed) return true;
    if (trimmed.length > 2048 || /[\s\u0000-\u001F]/.test(trimmed)) return false;
    // Allow same-origin relative asset paths such as /uploads/banner.png (never protocol-relative //host).
    if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
    try {
        const url = new URL(trimmed);
        if (url.username || url.password) return false;
        if (url.protocol === 'https:') return true;
        return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
    } catch {
        return false;
    }
}

export function normalizeHexAccent(value: unknown): unknown {
    if (value === null || value === undefined) return '#006d77';
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed) return '#006d77';
    const shortMatch = /^#([a-f0-9]{3})$/i.exec(trimmed);
    if (shortMatch) {
        const [r, g, b] = shortMatch[1].split('');
        return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
    }
    return /^#[a-f0-9]{6}$/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

const mediaUrl = z.preprocess(
    value => (typeof value === 'string' ? value.trim() : value == null ? '' : value),
    z.string().max(2048, 'Media URL must be 2048 characters or fewer.')
        .refine(normalizeMediaUrl, 'Use an HTTPS URL (or same-origin /path) without credentials.'),
);

const speakerRole = z.enum(['speaker', 'moderator']);
const fieldType = z.enum(['text', 'email', 'tel', 'select']);

export type CustomFieldDefinition = {
    id: string;
    label: string;
    type: z.infer<typeof fieldType>;
    required: boolean;
    options?: string[];
};

function sanitizeCustomField(raw: unknown): unknown {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const field = raw as Record<string, unknown>;
    const type = field.type;
    const label = typeof field.label === 'string' ? field.label.trim() : field.label;
    let options: unknown = undefined;
    if (type === 'select') {
        const rawList = Array.isArray(field.options)
            ? field.options
            : typeof field.options === 'string'
                ? field.options.split('\n')
                : [];
        options = rawList
            .map(entry => (typeof entry === 'string' ? entry.trim() : entry))
            .filter(entry => entry !== '');
    }
    return {
        ...field,
        id: typeof field.id === 'string' ? field.id.trim() : field.id,
        label,
        required: Boolean(field.required),
        options,
    };
}

function sanitizeSpeaker(raw: unknown): unknown {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const speaker = raw as Record<string, unknown>;
    const userId = typeof speaker.userId === 'string' ? speaker.userId.trim() : speaker.userId;
    return {
        name: typeof speaker.name === 'string' ? speaker.name.trim() : speaker.name,
        role: speaker.role || 'speaker',
        userId: userId ? userId : undefined,
    };
}

export function preprocessWebinarBody(raw: unknown): unknown {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const body = raw as Record<string, unknown>;
    const rawBranding = (body.branding && typeof body.branding === 'object' && !Array.isArray(body.branding))
        ? body.branding as Record<string, unknown>
        : {};
    const limitRaw = body.registrationLimit;
    const registrationLimit = typeof limitRaw === 'string' && /^\d+$/.test(limitRaw.trim())
        ? Number(limitRaw.trim())
        : limitRaw;
    return {
        ...body,
        meetingId: typeof body.meetingId === 'string' ? body.meetingId.trim() : body.meetingId,
        title: typeof body.title === 'string' ? body.title.trim() : body.title,
        description: typeof body.description === 'string' ? body.description.trim() : body.description == null ? '' : body.description,
        registrationLimit,
        published: typeof body.published === 'boolean' ? body.published : false,
        customFields: Array.isArray(body.customFields) ? body.customFields.map(sanitizeCustomField) : [],
        branding: {
            logoUrl: rawBranding.logoUrl ?? '',
            backgroundUrl: rawBranding.backgroundUrl ?? '',
            introVideoUrl: rawBranding.introVideoUrl ?? '',
            accent: normalizeHexAccent(rawBranding.accent),
        },
        speakers: Array.isArray(body.speakers) ? body.speakers.map(sanitizeSpeaker) : [],
    };
}

const rawWebinarBody = z.object({
    meetingId: z.string().uuid('Choose or create a webinar room before saving.'),
    title: z.string().trim().min(1, 'Enter a webinar title.').max(200, 'Title must be 200 characters or fewer.'),
    description: z.string().trim().max(4000, 'Description must be 4000 characters or fewer.'),
    registrationLimit: z.number({ error: 'Enter a registration limit between 1 and 30,000.' })
        .int('Registration limit must be a whole number.')
        .min(1, 'Registration limit must be at least 1.')
        .max(30000, 'Registration limit cannot exceed 30,000.'),
    published: z.boolean(),
    customFields: z.array(z.object({
        id: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/, 'Custom field IDs must start with a lowercase letter.'),
        label: z.string().trim().min(1, 'Every custom field needs a label.').max(100, 'Field label must be 100 characters or fewer.'),
        type: fieldType,
        required: z.boolean(),
        options: z.array(z.string().trim().min(1).max(100)).max(10, 'Each choice list can have at most 10 options.').optional(),
    })).max(8, 'Add at most 8 custom fields.')
        .superRefine((fields, ctx) => {
            const seen = new Set<string>();
            fields.forEach((field, index) => {
                if (seen.has(field.id)) {
                    ctx.addIssue({ code: 'custom', path: [index, 'id'], message: 'Duplicate custom field ID.' });
                }
                seen.add(field.id);
                if (field.type === 'select' && !field.options?.length) {
                    ctx.addIssue({ code: 'custom', path: [index, 'options'], message: `Add at least one choice option for "${field.label || 'Choice field'}".` });
                }
            });
        }),
    branding: z.object({
        logoUrl: mediaUrl,
        backgroundUrl: mediaUrl,
        introVideoUrl: mediaUrl,
        accent: z.string().regex(/^#[a-f0-9]{6}$/i, 'Accent colour must be a 6-digit hex value like #006d77.'),
    }),
    speakers: z.array(z.object({
        name: z.string().trim().min(1, 'Every speaker entry needs a name.').max(100, 'Speaker name must be 100 characters or fewer.'),
        role: speakerRole,
        userId: z.string().uuid('Speaker user ID must be a valid UUID.').optional(),
    })).max(20, 'Add at most 20 speakers.'),
});

export const webinarBody = z.preprocess(preprocessWebinarBody, rawWebinarBody);

export const registrationBody = z.object({
    name: z.string().trim().min(1, 'Enter your full name.').max(100, 'Name must be 100 characters or fewer.'),
    email: z.string().trim().toLowerCase().email('Enter a valid email address.').max(255),
    answers: z.record(z.string().max(64), z.unknown()).optional().default({}),
    consent: z.literal(true, { error: 'Confirm attendance data consent to submit registration.' }),
    website: z.literal('').optional(),
});

export function validateWebinarAnswers(
    customFields: CustomFieldDefinition[],
    rawAnswers: Record<string, unknown>,
): { ok: true; answers: Record<string, string> } | { ok: false; error: string; fieldErrors: Record<string, string> } {
    const answers: Record<string, string> = {};
    const fieldErrors: Record<string, string> = {};
    for (const field of customFields) {
        const raw = rawAnswers?.[field.id];
        if (raw !== undefined && raw !== null && typeof raw !== 'string') {
            fieldErrors[`answers.${field.id}`] = `Invalid response for ${field.label}.`;
            continue;
        }
        const trimmed = typeof raw === 'string' ? raw.trim() : '';
        if (trimmed.length > 500) {
            fieldErrors[`answers.${field.id}`] = `${field.label} must be 500 characters or fewer.`;
            continue;
        }
        if (field.required && !trimmed) {
            fieldErrors[`answers.${field.id}`] = `${field.label} is required.`;
            continue;
        }
        if (!trimmed) continue;
        if (field.type === 'email' && !z.string().email().safeParse(trimmed).success) {
            fieldErrors[`answers.${field.id}`] = `Enter a valid email address for ${field.label}.`;
            continue;
        }
        if (field.type === 'tel' && !/^[+()\d\s.-]{3,40}$/.test(trimmed)) {
            fieldErrors[`answers.${field.id}`] = `Enter a valid phone number for ${field.label}.`;
            continue;
        }
        if (field.type === 'select') {
            const matched = (field.options || []).map(o => o.trim()).find(option => option === trimmed);
            if (!matched) {
                fieldErrors[`answers.${field.id}`] = `Select an available option for ${field.label}.`;
                continue;
            }
            answers[field.id] = matched;
            continue;
        }
        answers[field.id] = trimmed;
    }
    const messages = Object.values(fieldErrors);
    if (messages.length) {
        return { ok: false, error: messages[0], fieldErrors };
    }
    return { ok: true, answers };
}

/** Compute non-expired attendee guest-access expiration even for unscheduled/instant webinar rooms. */
export function approvalExpirationDate(
    scheduledEnd: string | Date | null | undefined,
    scheduledStart: string | Date | null | undefined,
    now = Date.now(),
): Date {
    const parseStamp = (value: string | Date | null | undefined): number | null => {
        if (!value) return null;
        const ms = value instanceof Date ? value.getTime() : Date.parse(value);
        return Number.isFinite(ms) ? ms : null;
    };
    const anchorMs = parseStamp(scheduledEnd) ?? parseStamp(scheduledStart);
    if (anchorMs !== null) {
        return new Date(Math.max(anchorMs + DAY_MS, now + DAY_MS));
    }
    return new Date(now + INSTANT_WEBINAR_TOKEN_TTL_DAYS * DAY_MS);
}

export function createWebinarRoomSchema(maxParticipantsLimit: number) {
    return z.preprocess(raw => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
        const body = raw as Record<string, unknown>;
        return {
            title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'Webinar',
            scheduledStart: typeof body.scheduledStart === 'string' && body.scheduledStart.trim() ? body.scheduledStart.trim() : undefined,
            scheduledEnd: typeof body.scheduledEnd === 'string' && body.scheduledEnd.trim() ? body.scheduledEnd.trim() : undefined,
            durationMinutes: typeof body.durationMinutes === 'string' && /^\d+$/.test(body.durationMinutes.trim())
                ? Number(body.durationMinutes.trim())
                : body.durationMinutes,
            maxParticipants: typeof body.maxParticipants === 'string' && /^\d+$/.test(body.maxParticipants.trim())
                ? Number(body.maxParticipants.trim())
                : body.maxParticipants,
            e2eeRequired: typeof body.e2eeRequired === 'boolean' ? body.e2eeRequired : true,
        };
    }, z.object({
        title: z.string().trim().min(1, 'Enter a room title.').max(200, 'Room title must be 200 characters or fewer.'),
        scheduledStart: z.string().datetime({ offset: true, message: 'Use a valid ISO date/time for scheduled start.' }).optional(),
        scheduledEnd: z.string().datetime({ offset: true, message: 'Use a valid ISO date/time for scheduled end.' }).optional(),
        durationMinutes: z.number().int().min(15).max(480).default(ROOM_DURATION_DEFAULT_MINUTES),
        maxParticipants: z.number().int().min(2).max(maxParticipantsLimit).default(Math.min(300, maxParticipantsLimit)),
        e2eeRequired: z.boolean().default(true),
    }).superRefine((data, ctx) => {
        if (data.scheduledEnd && !data.scheduledStart) {
            ctx.addIssue({ code: 'custom', path: ['scheduledStart'], message: 'Provide a start time when setting an end time.' });
            return;
        }
        if (data.scheduledStart) {
            const startMs = Date.parse(data.scheduledStart);
            if (!Number.isFinite(startMs) || startMs < Date.now() - 120_000) {
                ctx.addIssue({ code: 'custom', path: ['scheduledStart'], message: 'Choose a start time that is not in the past.' });
            }
            if (data.scheduledEnd) {
                const endMs = Date.parse(data.scheduledEnd);
                if (!Number.isFinite(endMs) || endMs <= startMs) {
                    ctx.addIssue({ code: 'custom', path: ['scheduledEnd'], message: 'End time must be after the start time.' });
                }
            }
        }
    }));
}

export function formatZodValidationError(
    zodError: z.ZodError,
    fallback: string,
): { error: string; fieldErrors: Record<string, string> } {
    const fieldErrors: Record<string, string> = {};
    for (const issue of zodError.issues) {
        const key = issue.path.length ? issue.path.join('.') : '_form';
        if (!fieldErrors[key]) fieldErrors[key] = issue.message;
    }
    const first = zodError.issues[0]?.message || fallback;
    return { error: first, fieldErrors };
}
