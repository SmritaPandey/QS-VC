import { z } from 'zod';
import { normalizeMeetingSettings } from './meeting-settings.js';
import { withinSchedulingWindow } from './schedule-occurrences.js';

export function editScheduleSchema(maxMeetingParticipants: number) {
    return z.discriminatedUnion('action', [
        z.object({ action: z.literal('cancel') }),
        z.object({
            action: z.literal('update'),
            title: z.string().trim().min(1).max(255).optional(),
            scheduledStart: z.string().datetime().optional(),
            scheduledEnd: z.string().datetime().optional(),
            notifyInvitees: z.boolean().optional().default(true),
            settings: z.object({
                maxParticipants: z.number().int().min(2).max(maxMeetingParticipants).optional(),
                e2eeRequired: z.boolean().optional(),
                recordingAllowed: z.boolean().optional(),
                chatEnabled: z.boolean().optional(),
                screenShareEnabled: z.boolean().optional(),
                description: z.string().trim().max(2000).optional(),
                timezone: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_/+.-]+$/).optional(),
            }).optional(),
        }),
    ]);
}

export interface RescheduleEvaluationInput {
    existing: {
        title: string;
        scheduled_start: string | Date;
        scheduled_end: string | Date | null;
        settings: Record<string, unknown> | null;
    };
    patch: {
        title?: string;
        scheduledStart?: string;
        scheduledEnd?: string;
        settings?: Record<string, unknown>;
    };
    enforceWindow: boolean;
    now?: number;
}

export function evaluateScheduleUpdate(input: RescheduleEvaluationInput):
    | { ok: true; title: string; scheduledStart: string; scheduledEnd: string | null; settings: Record<string, unknown>; scheduleChanged: boolean }
    | { ok: false; error: string } {
    const now = input.now ?? Date.now();
    const existingStartMs = new Date(input.existing.scheduled_start).getTime();
    const existingEndMs = input.existing.scheduled_end ? new Date(input.existing.scheduled_end).getTime() : NaN;
    const durationMs = Number.isFinite(existingEndMs) && existingEndMs > existingStartMs
        ? existingEndMs - existingStartMs
        : 60 * 60_000;

    const nextStartMs = input.patch.scheduledStart ? Date.parse(input.patch.scheduledStart) : existingStartMs;
    if (!Number.isFinite(nextStartMs)) return { ok: false, error: 'Choose a valid start time.' };

    const timeChanged = Boolean(input.patch.scheduledStart) && nextStartMs !== existingStartMs;
    if (timeChanged && nextStartMs <= now) {
        return { ok: false, error: 'Choose a future start time.' };
    }

    const nextEndMs = input.patch.scheduledEnd
        ? Date.parse(input.patch.scheduledEnd)
        : timeChanged
            ? nextStartMs + durationMs
            : (Number.isFinite(existingEndMs) ? existingEndMs : null);
    if (nextEndMs !== null && (!Number.isFinite(nextEndMs) || nextEndMs <= nextStartMs)) {
        return { ok: false, error: 'End time must be after the start time.' };
    }

    const nextStartIso = new Date(nextStartMs).toISOString();
    const nextEndIso = nextEndMs === null ? null : new Date(nextEndMs).toISOString();

    if (input.enforceWindow && timeChanged && !withinSchedulingWindow([{ scheduledStart: nextStartIso }], now)) {
        return { ok: false, error: 'Choose start times within the next 72 hours.' };
    }

    const existingSettings = (input.existing.settings && typeof input.existing.settings === 'object')
        ? input.existing.settings
        : {};
    const mergedRaw: Record<string, unknown> = {
        ...existingSettings,
        ...(input.patch.settings || {}),
        // Preserve the room format and mandatory waiting room policy on reschedule.
        meetingKind: existingSettings.meetingKind,
        webinar: existingSettings.webinar,
        waitingRoom: true,
    };
    if (input.patch.settings && 'description' in input.patch.settings && !input.patch.settings.description) {
        delete mergedRaw.description;
    }
    const normalized = normalizeMeetingSettings(mergedRaw) as Record<string, unknown>;
    const title = input.patch.title?.trim() || input.existing.title;
    const scheduleChanged =
        title !== input.existing.title
        || nextStartMs !== existingStartMs
        || (nextEndMs ?? null) !== (Number.isFinite(existingEndMs) ? existingEndMs : null);

    return {
        ok: true,
        title,
        scheduledStart: nextStartIso,
        scheduledEnd: nextEndIso,
        settings: normalized,
        scheduleChanged,
    };
}
