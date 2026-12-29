import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import ActionContents from '../components/ActionContents';
import CancelScheduledMeeting from '../components/CancelScheduledMeeting';
import InviteRecipientsInput, { extractValidEmails, type InviteRecipient } from '../components/InviteRecipientsInput';
import LoadingMark from '../components/LoadingMark';
import type { MeetingKind } from '../components/MeetingSetupDialog';
import { UpgradePrompt } from '../components/PlanAccess';
import RemoveButton from '../components/RemoveButton';
import SelectionInput from '../components/SelectionInput';
import ThemeSelect from '../components/ThemeSelect';
import { downloadICS, openGoogleCalendar, openOutlookCalendar, type CalendarEvent } from '../lib/calendar-integration';
import { hasFeature, useEntitlements } from '../lib/entitlements';
import { MEETING_FORMAT_FEATURES, MEETING_FORMAT_ORDER, MEETING_FORMAT_SPECS } from '../lib/meeting-formats';
import { meetingOrigin } from '../lib/meeting-origin';
import { defaultSecurityMode, describeSecurityMode, e2eeRequiredForMode, securityModeFromE2EE } from '../lib/meeting-security';
import {
    buildTimeZoneOptions,
    defaultNextSlot,
    detectLocalTimeZone,
    findScheduleConflicts,
    formatDateInZone,
    formatMeetingDateTime,
    formatTimeInZone,
    formatTimeZoneOffset,
    generateOccurrencePreviews,
    nextMondayDate,
    resolveInitialDateTime,
    suggestNextOpenSlot,
    toZonedEpochMs,
} from '../lib/schedule-utils';
import { clearSession, getToken, refreshSession } from '../lib/session';
import { readSessionMeetings, rememberGuestHost, scheduledStarts, SCHEDULE_WINDOW_MESSAGE, SCHEDULE_WINDOW_MS, type SessionMeeting, writeSessionMeetings } from '../lib/session-schedule';
import { useSession } from '../lib/use-session';
import '../styles/schedule-meeting.css';

const MEETING_API = import.meta.env.VITE_MEETING_URL || import.meta.env.VITE_API_URL || '';
const MEETINGS_ENDPOINT_BASE = MEETING_API.replace(/\/+$/, '');
const ON_PREM = import.meta.env.VITE_DEPLOYMENT === 'onprem';
const MEETINGS_ENDPOINT = MEETINGS_ENDPOINT_BASE.endsWith('/api/meetings') ? MEETINGS_ENDPOINT_BASE : `${MEETINGS_ENDPOINT_BASE}/api/meetings`;
const DAY_MS = 24 * 60 * 60 * 1000;

type MeetingDuration = 15 | 30 | 45 | 60 | 90 | 120;
type ScheduleFilter = 'upcoming' | 'all' | 'cancelled';

interface QuotaState {
    limit: number;
    used: number;
    remaining: number;
    windowHours: number;
    enforced: boolean;
    nextSlotAt: string | null;
}

interface ScheduledListItem {
    id: string;
    serverId?: string;
    meetingCode: string;
    title: string;
    description?: string;
    timezone?: string;
    start: string;
    end: string;
    duration: number;
    meetingKind: MeetingKind;
    e2eeRequired: boolean;
    recordingAllowed: boolean;
    chatEnabled: boolean;
    screenShareEnabled: boolean;
    maxParticipants?: number;
    status: string;
    persisted: boolean;
    canEdit: boolean;
    previewPath: string;
}

interface RescheduleDraft {
    item: ScheduledListItem;
    title: string;
    date: string;
    time: string;
    duration: MeetingDuration;
    timezone: string;
    description: string;
    notifyInvitees: boolean;
}

interface ScheduleFormData {
    title: string;
    description: string;
    date: string;
    time: string;
    duration: MeetingDuration;
    timezone: string;
    enableWaitingRoom: boolean;
    meetingKind: MeetingKind;
    repeat: 'none' | 'daily' | 'weekly';
    repeatCount: number;
    enableE2EE: boolean;
    recordingAllowed: boolean;
    chatEnabled: boolean;
    screenShareEnabled: boolean;
    maxParticipants: number;
}

const DURATION_OPTIONS: { value: MeetingDuration; shortLabel: string; label: string }[] = [
    { value: 15, shortLabel: '15m', label: '15 minutes' },
    { value: 30, shortLabel: '30m', label: '30 minutes' },
    { value: 45, shortLabel: '45m', label: '45 minutes' },
    { value: 60, shortLabel: '1h', label: '1 hour' },
    { value: 90, shortLabel: '1.5h', label: '1.5 hours' },
    { value: 120, shortLabel: '2h', label: '2 hours' },
];

const QUICK_TIMES = ['09:00', '10:00', '11:30', '14:00', '15:30', '17:00', '19:00'];
const TITLE_PRESETS = ['Weekly Team Standup', 'Architecture Review', 'Client Sync', 'Sprint Planning', 'Leadership Town Hall'];
const PLAN_LABELS: Record<string, string> = {
    guest: 'Free',
    basic: 'Basic+',
    starter: 'Starter+',
    pro: 'Pro+',
    business: 'Business+',
    enterprise: 'Enterprise',
};

function toCalendarEvent(item: ScheduledListItem, fallbackTz: string): CalendarEvent {
    const startMs = Date.parse(item.start) || Date.now();
    const endMs = Date.parse(item.end) || startMs + item.duration * 60_000;
    const spec = MEETING_FORMAT_SPECS[item.meetingKind] || MEETING_FORMAT_SPECS.conference;
    return {
        meetingCode: item.meetingCode,
        title: item.title,
        description: [item.description, `${spec.label} (${spec.deliveryEngine})`].filter(Boolean).join('\n\n'),
        attendees: [],
        startTime: new Date(startMs),
        endTime: new Date(endMs > startMs ? endMs : startMs + 60 * 60_000),
        timezone: item.timezone || fallbackTz,
        location: 'QS-VC Online',
        meetingUrl: `${meetingOrigin()}${item.previewPath}`,
        reminders: [{ minutes: 10, method: 'popup' }],
        isPrivate: item.e2eeRequired,
        status: item.status === 'cancelled' ? 'CANCELLED' : 'CONFIRMED',
    };
}

function durationFromRange(startIso: string, endIso?: string | null): MeetingDuration {
    const startMs = Date.parse(startIso);
    const endMs = endIso ? Date.parse(endIso) : NaN;
    const mins = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
        ? Math.round((endMs - startMs) / 60_000)
        : 60;
    const exact = DURATION_OPTIONS.find(d => d.value === mins);
    if (exact) return exact.value;
    if (mins <= 20) return 15;
    if (mins <= 37) return 30;
    if (mins <= 52) return 45;
    if (mins <= 75) return 60;
    if (mins <= 105) return 90;
    return 120;
}

function mapServerMeeting(m: any, defaultTz: string): ScheduledListItem | null {
    if (!m?.id || !m?.meetingCode || !m?.scheduledStart) return null;
    const startIso = String(m.scheduledStart);
    const startMs = Date.parse(startIso);
    if (!Number.isFinite(startMs)) return null;
    const duration = durationFromRange(startIso, m.scheduledEnd);
    const endIso = m.scheduledEnd && Number.isFinite(Date.parse(m.scheduledEnd))
        ? String(m.scheduledEnd)
        : new Date(startMs + duration * 60_000).toISOString();
    const kind: MeetingKind = m.meetingKind === 'instant' || m.meetingKind === 'team' || m.meetingKind === 'conference' || m.meetingKind === 'town_hall' || m.meetingKind === 'webinar'
        ? m.meetingKind
        : 'conference';
    const previewBase = `/meeting/${encodeURIComponent(m.meetingCode)}/preview`;
    const previewPath = m.inviteToken ? `${previewBase}?invite=${encodeURIComponent(m.inviteToken)}` : previewBase;
    return {
        id: String(m.meetingCode),
        serverId: String(m.id),
        meetingCode: String(m.meetingCode),
        title: String(m.title || 'Scheduled Meeting'),
        description: typeof m.description === 'string' ? m.description : undefined,
        timezone: typeof m.timezone === 'string' ? m.timezone : defaultTz,
        start: startIso,
        end: endIso,
        duration,
        meetingKind: kind,
        e2eeRequired: m.e2eeRequired !== false,
        recordingAllowed: m.recordingAllowed !== false,
        chatEnabled: m.chatEnabled !== false,
        screenShareEnabled: m.screenShareEnabled !== false,
        maxParticipants: Number.isSafeInteger(m.maxParticipants) ? m.maxParticipants : undefined,
        status: String(m.status || 'waiting'),
        persisted: true,
        canEdit: Boolean(m.canCancel || m.isHost),
        previewPath,
    };
}

function mapTabMeeting(m: SessionMeeting, defaultTz: string): ScheduledListItem {
    const startMs = Date.parse(m.start);
    const endIso = Number.isFinite(startMs) ? new Date(startMs + m.duration * 60_000).toISOString() : m.start;
    const expired = Number.isFinite(startMs) && Date.now() >= startMs + DAY_MS;
    return {
        id: m.id,
        serverId: m.serverId,
        meetingCode: m.id,
        title: m.title,
        timezone: defaultTz,
        start: m.start,
        end: endIso,
        duration: m.duration,
        meetingKind: m.meetingKind,
        e2eeRequired: defaultSecurityMode(m.meetingKind) === 'strict_e2ee',
        recordingAllowed: true,
        chatEnabled: true,
        screenShareEnabled: true,
        status: expired ? 'expired' : 'waiting',
        persisted: Boolean(m.serverId),
        canEdit: false,
        previewPath: m.previewPath,
    };
}

const ScheduleMeeting: React.FC = () => {
    const navigate = useNavigate();
    const { pathname, search } = useLocation();
    const params = new URLSearchParams(search);
    const requestedKind = params.get('meetingKind') || params.get('type');
    const schedulingKind: MeetingKind = requestedKind === 'instant' || requestedKind === 'webinar' || requestedKind === 'town_hall' || requestedKind === 'team'
        ? requestedKind
        : 'conference';

    const localTz = useMemo(() => detectLocalTimeZone(), []);
    const timezoneOptions = useMemo(() => buildTimeZoneOptions(localTz), [localTz]);
    const initialSlot = useMemo(
        () => resolveInitialDateTime(params.get('date'), params.get('time'), new Date(), localTz),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [search, localTz],
    );

    const pending = useRef(false);
    const e2eeTouched = useRef(false);
    const confirmationRef = useRef<HTMLDivElement>(null);

    const session = useSession();
    const entitlements = useEntitlements();
    const userId = session.status === 'authenticated' ? session.profile?.id : undefined;
    const guest = !ON_PREM && session.status === 'anonymous';
    const storageId = userId ?? (guest ? 'guest' : undefined);
    const limitedDates = guest || ON_PREM;
    const allowedKind: MeetingKind = guest && schedulingKind !== 'team' ? 'instant' : schedulingKind;

    const [submitting, setSubmitting] = useState(false);
    const [loadingSchedule, setLoadingSchedule] = useState(false);
    const [serverMeetings, setServerMeetings] = useState<ScheduledListItem[]>([]);
    const [tabMeetings, setTabMeetings] = useState<SessionMeeting[]>([]);
    const [quota, setQuota] = useState<QuotaState | null>(null);
    const [filter, setFilter] = useState<ScheduleFilter>('upcoming');
    const [newMeetingIds, setNewMeetingIds] = useState<string[]>([]);
    const [lastScheduled, setLastScheduled] = useState<ScheduledListItem | null>(null);
    const [deletingId, setDeletingId] = useState<string | null>(null);
    const [copiedId, setCopiedId] = useState('');
    const [recipients, setRecipients] = useState<InviteRecipient[]>([]);
    const [draftInviteEmail, setDraftInviteEmail] = useState('');
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [participantLimit, setParticipantLimit] = useState(500);
    const [participantInput, setParticipantInput] = useState('100');
    const [reschedule, setReschedule] = useState<RescheduleDraft | null>(null);
    const [rescheduleBusy, setRescheduleBusy] = useState(false);
    const [rescheduleError, setRescheduleError] = useState('');

    const [form, setForm] = useState<ScheduleFormData>({
        title: '',
        description: '',
        date: initialSlot.date,
        time: initialSlot.time,
        duration: 60,
        timezone: localTz,
        enableWaitingRoom: true,
        meetingKind: allowedKind,
        repeat: 'none',
        repeatCount: 2,
        enableE2EE: e2eeRequiredForMode(defaultSecurityMode(allowedKind)),
        recordingAllowed: true,
        chatEnabled: true,
        screenShareEnabled: true,
        maxParticipants: 100,
    });

    const loadTabMeetings = useCallback(() => {
        if (!storageId) { setTabMeetings([]); return; }
        try { setTabMeetings(readSessionMeetings(storageId)); }
        catch { setTabMeetings([]); }
    }, [storageId]);

    const loadWorkspaceSchedule = useCallback(async () => {
        const token = getToken();
        if (!userId || !token) return;
        setLoadingSchedule(true);
        try {
            const [meetingsRes, quotaRes] = await Promise.all([
                fetch(`${MEETINGS_ENDPOINT}?limit=50`, {
                    headers: { Authorization: `Bearer ${token}` },
                    signal: AbortSignal.timeout(10000),
                }),
                fetch(`${MEETINGS_ENDPOINT}/schedule/quota`, {
                    headers: { Authorization: `Bearer ${token}` },
                    signal: AbortSignal.timeout(10000),
                }).catch(() => null),
            ]);
            if (getToken() !== token) return;
            if (meetingsRes.status === 401) { clearSession(token); return; }
            if (meetingsRes.ok) {
                const payload = await meetingsRes.json().catch(() => null);
                const rows = Array.isArray(payload?.meetings) ? payload.meetings : [];
                const mapped = rows
                    .map((row: unknown) => mapServerMeeting(row, localTz))
                    .filter((item: ScheduledListItem | null): item is ScheduledListItem => Boolean(item))
                    .sort((a: ScheduledListItem, b: ScheduledListItem) => a.start.localeCompare(b.start));
                setServerMeetings(mapped);
            }
            if (quotaRes && quotaRes.ok) {
                const q = await quotaRes.json().catch(() => null);
                if (q && typeof q.limit === 'number' && typeof q.remaining === 'number') {
                    setQuota({
                        limit: q.limit,
                        used: Number(q.used) || 0,
                        remaining: Math.max(0, Number(q.remaining) || 0),
                        windowHours: Number(q.windowHours) || 168,
                        enforced: q.enforced !== false,
                        nextSlotAt: typeof q.nextSlotAt === 'string' ? q.nextSlotAt : null,
                    });
                }
            }
        } catch {
            /* Keep existing schedule visible if refresh fails temporarily. */
        } finally {
            setLoadingSchedule(false);
        }
    }, [userId, localTz]);

    useEffect(() => {
        setServerMeetings([]);
        setQuota(null);
        setNewMeetingIds([]);
        setLastScheduled(null);
        setError('');
        setNotice('');
        loadTabMeetings();
        if (userId) void loadWorkspaceSchedule();
    }, [userId, storageId, loadTabMeetings, loadWorkspaceSchedule]);

    useEffect(() => {
        const controller = new AbortController();
        void (async () => {
            try {
                const response = await fetch(`${MEETINGS_ENDPOINT}/capacity`, {
                    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
                });
                if (!response.ok) return;
                const capacity = await response.json();
                const limit = guest ? capacity.guestMaxParticipants : capacity.maxParticipants;
                if (controller.signal.aborted || !Number.isSafeInteger(limit) || limit < 2) return;
                setParticipantLimit(limit);
                setForm(previous => {
                    const clamped = Math.min(previous.maxParticipants, limit);
                    setParticipantInput(String(clamped));
                    return { ...previous, maxParticipants: clamped };
                });
            } catch { /* Server uses default capacity. */ }
        })();
        return () => controller.abort();
    }, [guest]);

    useEffect(() => {
        setForm(previous => ({
            ...previous,
            meetingKind: allowedKind,
            enableE2EE: e2eeTouched.current ? previous.enableE2EE : e2eeRequiredForMode(defaultSecurityMode(allowedKind)),
            repeat: limitedDates && previous.repeat === 'weekly' ? 'none' : previous.repeat,
            repeatCount: limitedDates ? Math.min(previous.repeatCount, 3) : previous.repeatCount,
        }));
    }, [allowedKind, limitedDates]);

    useEffect(() => {
        if (!copiedId) return;
        const timer = setTimeout(() => setCopiedId(''), 2200);
        return () => clearTimeout(timer);
    }, [copiedId]);

    useEffect(() => {
        if (!reschedule) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !rescheduleBusy) setReschedule(null);
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [reschedule, rescheduleBusy]);

    const updateField = <K extends keyof ScheduleFormData>(key: K, value: ScheduleFormData[K]) => {
        setForm(prev => {
            const next = { ...prev, [key]: value };
            if (key === 'meetingKind' && !e2eeTouched.current) {
                next.enableE2EE = e2eeRequiredForMode(defaultSecurityMode(value as MeetingKind));
            }
            return next;
        });
    };

    const allMeetings = useMemo<ScheduledListItem[]>(() => {
        const seen = new Set<string>();
        const merged: ScheduledListItem[] = [];
        for (const item of serverMeetings) {
            seen.add(item.id);
            merged.push(item);
        }
        for (const tab of tabMeetings) {
            if (seen.has(tab.id)) continue;
            merged.push(mapTabMeeting(tab, form.timezone));
        }
        return merged.sort((a, b) => a.start.localeCompare(b.start));
    }, [serverMeetings, tabMeetings, form.timezone]);

    const filteredMeetings = useMemo(() => {
        const nowMs = Date.now();
        return allMeetings.filter(item => {
            if (filter === 'all') return true;
            if (filter === 'cancelled') return item.status === 'cancelled';
            const endMs = Date.parse(item.end) || Date.parse(item.start) + item.duration * 60_000;
            return item.status !== 'cancelled' && item.status !== 'ended' && item.status !== 'expired' && endMs >= nowMs;
        });
    }, [allMeetings, filter]);

    const occurrences = useMemo(
        () => generateOccurrencePreviews(form.date, form.time, form.duration, form.repeat, form.repeatCount, form.timezone),
        [form.date, form.time, form.duration, form.repeat, form.repeatCount, form.timezone],
    );

    const conflicts = useMemo(
        () => findScheduleConflicts(occurrences, allMeetings.map(m => ({ id: m.id, title: m.title, start: m.start, end: m.end, duration: m.duration, status: m.status }))),
        [occurrences, allMeetings],
    );

    const conflictIndexSet = useMemo(() => new Set(conflicts.map(c => c.occurrenceIndex)), [conflicts]);
    const tzOffsetLabel = useMemo(() => formatTimeZoneOffset(form.timezone, occurrences[0]?.startMs ?? Date.now()), [form.timezone, occurrences]);
    const todayInTz = useMemo(() => formatDateInZone(Date.now(), form.timezone), [form.timezone]);
    const tomorrowInTz = useMemo(() => formatDateInZone(Date.now() + DAY_MS, form.timezone), [form.timezone]);
    const inTwoDaysInTz = useMemo(() => formatDateInZone(Date.now() + 2 * DAY_MS, form.timezone), [form.timezone]);
    const nextMonInTz = useMemo(() => nextMondayDate(new Date(), form.timezone), [form.timezone]);
    const maxDateInTz = limitedDates ? formatDateInZone(Date.now() + SCHEDULE_WINDOW_MS, form.timezone) : undefined;

    const maxRepeatAllowed = limitedDates ? 3 : 7;
    const requestedCount = form.repeat === 'none' ? 1 : form.repeatCount;
    const quotaExceeded = Boolean(quota?.enforced && requestedCount > quota.remaining);
    const startMs = occurrences[0]?.startMs ?? NaN;
    const isPastStart = !Number.isFinite(startMs) || startMs <= Date.now();
    const isOutsideWindow = limitedDates && occurrences.some(o => o.startMs > Date.now() + SCHEDULE_WINDOW_MS);
    const selectedSpec = MEETING_FORMAT_SPECS[form.meetingKind];
    const selectedSecurity = describeSecurityMode(securityModeFromE2EE(form.enableE2EE));
    const quotaTone = !quota ? 'ok' : quota.remaining === 0 ? 'full' : quota.remaining <= 2 ? 'warn' : 'ok';
    const quotaPercent = quota ? Math.min(100, Math.round((quota.used / Math.max(1, quota.limit)) * 100)) : 0;

    const handleQuickOpenSlot = () => {
        const suggested = suggestNextOpenSlot(
            form.duration,
            allMeetings.map(m => ({ id: m.id, title: m.title, start: m.start, end: m.end, duration: m.duration, status: m.status })),
            Number.isFinite(startMs) ? startMs + 30 * 60_000 : Date.now() + 30 * 60_000,
            form.timezone,
        );
        setForm(prev => ({ ...prev, date: suggested.date, time: suggested.time }));
    };

    const handleParticipantBlur = () => {
        const parsed = Number.parseInt(participantInput, 10);
        const clamped = Number.isFinite(parsed)
            ? Math.min(participantLimit, Math.max(2, parsed))
            : Math.min(100, participantLimit);
        setParticipantInput(String(clamped));
        updateField('maxParticipants', clamped);
    };

    const handleSubmit = async (event: React.FormEvent) => {
        event.preventDefault();
        const token = getToken();
        if (pending.current || !storageId) return;
        const feature = MEETING_FORMAT_FEATURES[form.meetingKind];
        if (!hasFeature(entitlements, 'meeting_scheduling') || (feature && !hasFeature(entitlements, feature))) {
            setError('Choose a meeting format included in your current plan.');
            return;
        }
        if (!guest && !token) {
            setError('Your session expired. Sign in to schedule this meeting.');
            return;
        }

        const safeParticipants = Math.min(participantLimit, Math.max(2, Number.parseInt(participantInput, 10) || form.maxParticipants || 100));
        setParticipantInput(String(safeParticipants));
        const title = form.title.trim() || (form.meetingKind === 'webinar' ? 'Webinar' : form.meetingKind === 'town_hall' ? 'Town hall' : 'Scheduled Meeting');
        const start = toZonedEpochMs(form.date, form.time, form.timezone);
        const count = form.repeat === 'none' ? 1 : form.repeatCount;

        const inviteeEmails = [...recipients.map(r => r.email)];
        if (draftInviteEmail.trim()) {
            const { valid, invalid } = extractValidEmails(draftInviteEmail);
            if (invalid.length > 0 && valid.length === 0) {
                setError(`Enter a valid attendee email (${invalid[0]}) or clear the invite field.`);
                return;
            }
            for (const addr of valid) {
                if (!inviteeEmails.includes(addr)) inviteeEmails.push(addr);
            }
        }

        pending.current = true;
        setError('');
        setNotice('');
        setSubmitting(true);

        try {
            // Only validate browser sessionStorage for unauthenticated tab-local guests.
            if (guest) {
                writeSessionMeetings(storageId, readSessionMeetings(storageId));
            }
            if (limitedDates) scheduledStarts(start, count);
            else if (!Number.isFinite(start) || start <= Date.now()) throw new Error('Choose a future start time.');
            if (quota?.enforced && count > quota.remaining) {
                throw new Error(`Only ${quota.remaining} weekly slot${quota.remaining === 1 ? '' : 's'} remaining. Reduce repeats or wait for a slot to reset.`);
            }

            const res = await fetch(`${MEETINGS_ENDPOINT}/schedule`, {
                method: 'POST',
                signal: AbortSignal.timeout(15000),
                headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
                body: JSON.stringify({
                    title,
                    type: form.repeat === 'none' ? 'scheduled' : 'recurring',
                    scheduledStart: new Date(start).toISOString(),
                    scheduledEnd: new Date(start + form.duration * 60_000).toISOString(),
                    recurrence: form.repeat === 'none' ? undefined : { frequency: form.repeat, count },
                    ...(inviteeEmails.length ? { inviteeEmails } : {}),
                    settings: {
                        maxParticipants: safeParticipants,
                        meetingKind: form.meetingKind,
                        e2eeRequired: form.enableE2EE,
                        recordingAllowed: form.recordingAllowed,
                        chatEnabled: form.chatEnabled,
                        screenShareEnabled: form.screenShareEnabled,
                        timezone: form.timezone,
                        ...(form.description.trim() ? { description: form.description.trim() } : {}),
                    },
                }),
            });
            if (getToken() !== token) return;
            if (res.status === 401) { clearSession(token); return; }
            const data = await res.json().catch(() => null);
            if (getToken() !== token) return;
            if (!res.ok) throw new Error(data?.error || 'Could not schedule the meeting. Try again.');
            if (!Array.isArray(data?.occurrences) || data.occurrences.length !== count) {
                throw new Error('QS-VC could not confirm the schedule. Try again.');
            }

            const allPersisted = data.occurrences.every((item: { persisted?: boolean }) => Boolean(item.persisted));
            const createdItems: ScheduledListItem[] = data.occurrences.map((item: {
                id?: string;
                persisted?: boolean;
                meetingCode: string;
                scheduledStart: string;
                scheduledEnd?: string | null;
                inviteToken: string;
                guestHostToken?: string;
            }): ScheduledListItem => {
                if (guest) {
                    if (!item.guestHostToken) throw new Error('Could not save guest host access.');
                    rememberGuestHost(item.meetingCode, item.guestHostToken);
                }
                const occStart = String(item.scheduledStart);
                const occEnd = item.scheduledEnd || new Date(Date.parse(occStart) + form.duration * 60_000).toISOString();
                return {
                    id: item.meetingCode,
                    serverId: item.persisted ? item.id : undefined,
                    meetingCode: item.meetingCode,
                    title,
                    description: form.description.trim() || undefined,
                    timezone: form.timezone,
                    start: occStart,
                    end: occEnd,
                    duration: form.duration,
                    meetingKind: form.meetingKind,
                    e2eeRequired: form.enableE2EE,
                    recordingAllowed: form.recordingAllowed,
                    chatEnabled: form.chatEnabled,
                    screenShareEnabled: form.screenShareEnabled,
                    maxParticipants: safeParticipants,
                    status: 'waiting',
                    persisted: Boolean(item.persisted),
                    canEdit: Boolean(item.persisted),
                    previewPath: `/meeting/${encodeURIComponent(item.meetingCode)}/preview?invite=${encodeURIComponent(item.inviteToken)}`,
                };
            });

            if (allPersisted) {
                setServerMeetings(prev => {
                    const nextMap = new Map<string, ScheduledListItem>();
                    for (const row of prev) nextMap.set(row.id, row);
                    for (const row of createdItems) nextMap.set(row.id, row);
                    return Array.from(nextMap.values()).sort((a, b) => a.start.localeCompare(b.start));
                });
                void loadWorkspaceSchedule();
            } else if (storageId) {
                const sessionAdditions: SessionMeeting[] = createdItems.map(item => ({
                    id: item.id,
                    title: item.title,
                    start: item.start,
                    duration: item.duration,
                    meetingKind: item.meetingKind,
                    previewPath: item.previewPath,
                }));
                const nextTabs = [...readSessionMeetings(storageId), ...sessionAdditions].sort((a, b) => a.start.localeCompare(b.start));
                writeSessionMeetings(storageId, nextTabs);
                setTabMeetings(nextTabs);
            }

            setNewMeetingIds(createdItems.map(item => item.id));
            setLastScheduled(createdItems[0] || null);
            setFilter('upcoming');
            if (inviteeEmails.length) {
                setRecipients([]);
                setDraftInviteEmail('');
            }
            const inviteCount = Number(data.invitedCount || 0);
            const emailSentCount = Number(data.emailSummary?.sent || 0);
            const inviteMsg = inviteCount > 0
                ? ` Invitations sent for ${inviteCount} attendee${inviteCount === 1 ? '' : 's'}${emailSentCount > 0 ? ` (${emailSentCount} email${emailSentCount === 1 ? '' : 's'} delivered)` : ''}.`
                : '';
            setNotice(allPersisted
                ? `${createdItems.length === 1 ? `${selectedSpec.label} scheduled and saved to your workspace.` : `${createdItems.length} sessions scheduled and saved to your workspace.`}${inviteMsg}`
                : `${createdItems.length === 1 ? 'Meeting scheduled in this browser tab.' : `${createdItems.length} meetings scheduled in this browser tab.`}`);
            requestAnimationFrame(() => confirmationRef.current?.focus());
        } catch (err) {
            setError(err instanceof DOMException && err.name === 'TimeoutError'
                ? 'Scheduling took too long. Check your connection and try again.'
                : err instanceof Error ? err.message : 'Could not schedule the meeting. Try again.');
        } finally {
            pending.current = false;
            setSubmitting(false);
        }
    };

    const handleRemove = async (item: ScheduledListItem) => {
        if (deletingId) return;
        if (item.serverId) {
            if (!window.confirm(`Permanently remove “${item.title}” from your workspace schedule?`)) return;
            const token = getToken();
            if (!token) { setError('Your session expired. Sign in to remove this meeting.'); return; }
            setDeletingId(item.id);
            setError('');
            try {
                const res = await fetch(`${MEETINGS_ENDPOINT}/${encodeURIComponent(item.serverId)}`, {
                    method: 'DELETE',
                    headers: { Authorization: `Bearer ${token}` },
                    signal: AbortSignal.timeout(10000),
                });
                if (!res.ok && res.status !== 404) {
                    const body = await res.json().catch(() => null);
                    throw new Error(typeof body?.error === 'string' ? body.error : 'Could not remove this meeting.');
                }
                setServerMeetings(prev => prev.filter(row => row.id !== item.id));
                setNotice('Scheduled meeting removed from your workspace.');
            } catch (cause) {
                setError(cause instanceof Error ? cause.message : 'Could not remove this meeting.');
            } finally {
                setDeletingId(null);
            }
            return;
        }
        if (!storageId) return;
        try {
            const next = readSessionMeetings(storageId).filter(entry => entry.id !== item.id);
            writeSessionMeetings(storageId, next);
            setTabMeetings(next);
            setNotice('Removed from this tab. Any previously shared link can still be opened until it expires.');
        } catch {
            setError('Could not remove this meeting from the browser session.');
        }
    };

    const openRescheduleModal = (item: ScheduledListItem) => {
        const tz = item.timezone || form.timezone;
        const startMsVal = Date.parse(item.start);
        setRescheduleError('');
        setReschedule({
            item,
            title: item.title,
            date: Number.isFinite(startMsVal) ? formatDateInZone(startMsVal, tz) : form.date,
            time: Number.isFinite(startMsVal) ? formatTimeInZone(startMsVal, tz) : form.time,
            duration: durationFromRange(item.start, item.end),
            timezone: tz,
            description: item.description || '',
            notifyInvitees: true,
        });
    };

    const saveReschedule = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!reschedule?.item.serverId || rescheduleBusy) return;
        const token = getToken();
        if (!token) { setRescheduleError('Your session expired. Sign in again.'); return; }
        const nextStartMs = toZonedEpochMs(reschedule.date, reschedule.time, reschedule.timezone);
        if (!Number.isFinite(nextStartMs) || nextStartMs <= Date.now()) {
            setRescheduleError('Choose a future start date and time.');
            return;
        }
        setRescheduleBusy(true);
        setRescheduleError('');
        try {
            const res = await fetch(`${MEETINGS_ENDPOINT}/${encodeURIComponent(reschedule.item.serverId)}/schedule`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                signal: AbortSignal.timeout(12000),
                body: JSON.stringify({
                    action: 'update',
                    title: reschedule.title.trim() || reschedule.item.title,
                    scheduledStart: new Date(nextStartMs).toISOString(),
                    scheduledEnd: new Date(nextStartMs + reschedule.duration * 60_000).toISOString(),
                    notifyInvitees: reschedule.notifyInvitees,
                    settings: {
                        timezone: reschedule.timezone,
                        description: reschedule.description.trim(),
                    },
                }),
            });
            if (res.status === 401) { clearSession(token); return; }
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Could not update the schedule.');
            const mapped = mapServerMeeting(data, reschedule.timezone);
            if (mapped) {
                setServerMeetings(prev => prev.map(row => row.serverId === mapped.serverId ? mapped : row).sort((a, b) => a.start.localeCompare(b.start)));
            }
            const inviteUpdated = Number(data?.inviteUpdate?.updated || 0);
            setNotice(inviteUpdated > 0
                ? `Meeting rescheduled. Updated calendar invites sent to ${inviteUpdated} attendee${inviteUpdated === 1 ? '' : 's'}.`
                : 'Meeting rescheduled and saved to your workspace.');
            setReschedule(null);
        } catch (err) {
            setRescheduleError(err instanceof Error ? err.message : 'Could not update the schedule.');
        } finally {
            setRescheduleBusy(false);
        }
    };

    const copyInvitation = async (item: ScheduledListItem) => {
        try {
            await navigator.clipboard.writeText(`${meetingOrigin()}${item.previewPath}`);
            setCopiedId(item.id);
        } catch {
            setError('Could not copy the link automatically. Open the meeting link to copy its address.');
        }
    };

    const handleDownloadIcs = async (item: ScheduledListItem) => {
        const token = getToken();
        if (item.serverId && token) {
            try {
                const res = await fetch(`${MEETINGS_ENDPOINT}/${encodeURIComponent(item.serverId)}/calendar.ics`, {
                    headers: { Authorization: `Bearer ${token}` },
                    signal: AbortSignal.timeout(8000),
                });
                if (res.ok) {
                    const blob = await res.blob();
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = `${item.meetingCode.toLowerCase()}.ics`;
                    document.body.appendChild(link);
                    link.click();
                    document.body.removeChild(link);
                    URL.revokeObjectURL(url);
                    return;
                }
            } catch { /* Fall back to client-side ICS builder below. */ }
        }
        downloadICS(toCalendarEvent(item, form.timezone));
    };

    // ━━━ Auth & Entitlement Gates ━━━
    if (!storageId && session.status !== 'anonymous') {
        return (
            <div className="sched-studio schedule-page">
                <div className="sched-shell">
                    <section className="sched-auth-gate" role="status">
                        <ThemeSelect />
                        <LoadingMark label={session.status === 'checking' ? 'Checking your account…' : 'Account temporarily unavailable'} />
                        <h1>{session.status === 'checking' ? 'Checking your account' : 'Account unavailable'}</h1>
                        {session.status === 'unavailable' && (
                            <button type="button" className="sched-row-btn sched-row-btn--primary" onClick={() => void refreshSession()}>
                                Try again
                            </button>
                        )}
                        <Link className="sched-nav-pill" to="/app">Open meeting app</Link>
                    </section>
                </div>
            </div>
        );
    }

    if (!storageId || guest) {
        const next = encodeURIComponent(pathname + search);
        return (
            <div className="sched-studio schedule-page">
                <div className="sched-shell">
                    <div className="sched-topbar">
                        <Link className="sched-nav-pill" to="/app">
                            <span className="mi" aria-hidden="true">arrow_back</span> Back to meetings
                        </Link>
                        <ThemeSelect />
                    </div>
                    <section className="sched-auth-gate" aria-labelledby="schedule-signin-title">
                        <span className="sched-eyebrow"><span className="mi" aria-hidden="true">calendar_month</span>QS-VC Scheduler</span>
                        <h1 id="schedule-signin-title">Sign in to schedule meetings across devices.</h1>
                        <p>Save meetings directly to your Calendar Organizer, send SMTP &amp; .ics invitations, detect conflicts, and reschedule anytime.</p>
                        <div className="sched-meeting-actions" style={{ justifyContent: 'center' }}>
                            <Link className="sched-row-btn sched-row-btn--primary" to={`/login?next=${next}`}>
                                <span className="mi" aria-hidden="true">login</span> Sign in
                            </Link>
                            <Link className="sched-row-btn" to={`/signup?next=${next}`}>
                                Create a free account
                            </Link>
                        </div>
                        <Link className="sched-nav-pill" to="/app">Join a meeting as a guest instead</Link>
                    </section>
                </div>
            </div>
        );
    }

    if (entitlements.loading) {
        return (
            <div className="sched-studio schedule-page">
                <div className="sched-auth-gate" role="status"><LoadingMark label="Checking your plan…" /></div>
            </div>
        );
    }
    if (!entitlements.verified && !entitlements.isPlatformAdmin) {
        return (
            <div className="sched-studio schedule-page">
                <div className="sched-auth-gate" role="alert">
                    <h1>Plan temporarily unavailable</h1>
                    <button type="button" className="sched-row-btn sched-row-btn--primary" onClick={() => void refreshSession()}>Try again</button>
                </div>
            </div>
        );
    }
    if (!hasFeature(entitlements, 'meeting_scheduling')) return <UpgradePrompt requiredPlan="starter" blocking />;

    const invitedExtCount = recipients.filter(r => r.isExternal).length;
    const headingText = form.meetingKind === 'town_hall'
        ? 'Schedule a town hall'
        : form.meetingKind === 'webinar'
            ? 'Schedule a webinar'
            : 'Schedule a meeting';

    return (
        <div className="sched-studio schedule-page">
            <div className="sched-shell">
                {/* ── Top Bar ── */}
                <div className="sched-topbar">
                    <div className="sched-topbar-left">
                        <button type="button" className="sched-nav-pill" onClick={() => navigate('/app')}>
                            <span className="mi" aria-hidden="true">arrow_back</span> Meetings
                        </button>
                        <Link className="sched-nav-pill" to="/app">
                            <span className="mi" aria-hidden="true">calendar_month</span> Calendar
                        </Link>
                        {hasFeature(entitlements, 'webinars') && (
                            <Link className="sched-nav-pill" to="/webinars">
                                <span className="mi" aria-hidden="true">cast_for_education</span> Webinars
                            </Link>
                        )}
                    </div>
                    <div className="sched-topbar-right">
                        <a className="sched-nav-pill" href="#workspace-upcoming-title">
                            <span className="mi" aria-hidden="true">event_note</span> Upcoming ({filteredMeetings.length})
                        </a>
                        <ThemeSelect />
                    </div>
                </div>

                {/* ── Hero + Quota Meter ── */}
                <header className="sched-hero">
                    <div className="sched-hero-copy">
                        <span className="sched-eyebrow">
                            <span className="mi" aria-hidden="true">verified_user</span>
                            {limitedDates ? 'On-Premises · 72h Window' : 'Workspace Scheduler · Synced to DB'}
                        </span>
                        <h1>{headingText}</h1>
                        <p>
                            Saved directly to your QS-VC workspace and Calendar Organizer across devices. Configure format, timezone,
                            recurrence, post-quantum security, and SMTP / <code>.ics</code> invitations in one place.
                        </p>
                    </div>
                    {quota && (
                        <div className="sched-quota" data-tone={quotaTone} aria-label="Weekly scheduling quota">
                            <div className="sched-quota-row">
                                <span>Rolling weekly quota</span>
                                <strong>{quota.enforced ? `${quota.remaining} / ${quota.limit} left` : 'Unlimited'}</strong>
                            </div>
                            {quota.enforced && (
                                <>
                                    <div className="sched-quota-bar" aria-hidden="true">
                                        <div className="sched-quota-fill" style={{ width: `${quotaPercent}%` }} />
                                    </div>
                                    <span className="sched-quota-note">
                                        {quota.remaining === 0 && quota.nextSlotAt
                                            ? `Next slot opens ${formatMeetingDateTime(quota.nextSlotAt, form.timezone)}`
                                            : `Each scheduled occurrence uses 1 slot in a ${quota.windowHours}h window.`}
                                    </span>
                                </>
                            )}
                        </div>
                    )}
                </header>

                {/* ── Interactive 2-Column Studio ── */}
                <form onSubmit={handleSubmit} className="sched-layout" noValidate>
                    <div className="sched-stack">
                        {/* 1. Details & Format */}
                        <section className="sched-card" aria-labelledby="sched-step-details">
                            <div className="sched-card-head">
                                <div>
                                    <h2 id="sched-step-details"><span className="sched-step-badge">1</span>Details &amp; format</h2>
                                    <p className="sched-card-sub">Choose a title, optional agenda for calendar invites, and the right room architecture.</p>
                                </div>
                            </div>

                            <div className="sched-field">
                                <div className="sched-label-row">
                                    <label htmlFor="sched-title" className="sched-label">Meeting title</label>
                                    <span className="sched-char-count">{form.title.length}/255</span>
                                </div>
                                <input
                                    id="sched-title"
                                    type="text"
                                    className="sched-input sched-title-input"
                                    placeholder="e.g. Weekly Engineering Standup"
                                    value={form.title}
                                    onChange={e => updateField('title', e.target.value)}
                                    maxLength={255}
                                />
                                {!form.title.trim() && (
                                    <div className="sched-presets" role="group" aria-label="Quick title suggestions">
                                        {TITLE_PRESETS.map(preset => (
                                            <button key={preset} type="button" className="sched-preset-chip" onClick={() => updateField('title', preset)}>
                                                {preset}
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </div>

                            <div className="sched-field">
                                <div className="sched-label-row">
                                    <label htmlFor="sched-agenda" className="sched-label">Agenda or description <span style={{ color: 'var(--ip-muted, var(--text-secondary))', fontWeight: 400 }}>(optional)</span></label>
                                    <span className="sched-char-count">{form.description.length}/2000</span>
                                </div>
                                <textarea
                                    id="sched-agenda"
                                    className="sched-textarea"
                                    placeholder="Topics, pre-reads, or talking points included in email and .ics invitations…"
                                    value={form.description}
                                    onChange={e => updateField('description', e.target.value)}
                                    maxLength={2000}
                                />
                            </div>

                            <fieldset className="sched-format-fieldset">
                                <legend>Meeting format</legend>
                                <div className="sched-format-grid">
                                    {MEETING_FORMAT_ORDER.map(kind => {
                                        const spec = MEETING_FORMAT_SPECS[kind];
                                        const requiredFeature = MEETING_FORMAT_FEATURES[kind];
                                        const locked = Boolean(requiredFeature && !hasFeature(entitlements, requiredFeature));
                                        const selected = form.meetingKind === kind;
                                        return (
                                            <label
                                                key={kind}
                                                className="sched-format-card"
                                                data-kind={kind}
                                                data-selected={selected}
                                                data-locked={locked}
                                            >
                                                <input
                                                    type="radio"
                                                    name="schedule-meeting-kind"
                                                    value={kind}
                                                    checked={selected}
                                                    disabled={locked}
                                                    onChange={() => updateField('meetingKind', kind)}
                                                />
                                                <div className="sched-format-top">
                                                    <span className="sched-format-icon" aria-hidden="true">
                                                        <span className="mi">{spec.icon}</span>
                                                    </span>
                                                    {locked ? (
                                                        <span className="sched-format-lock">{PLAN_LABELS[spec.minPlan] || 'Upgrade'}</span>
                                                    ) : selected ? (
                                                        <span className="mi sched-format-check" aria-hidden="true">check_circle</span>
                                                    ) : null}
                                                </div>
                                                <strong>{spec.label}</strong>
                                                <span className="sched-format-desc">{spec.summary}</span>
                                                <div className="sched-format-meta">
                                                    <span className="sched-micro-pill">{spec.sizeLabel}</span>
                                                    <span className="sched-micro-pill" data-tone={spec.defaultSecurity === 'strict_e2ee' ? 'accent' : 'warn'}>
                                                        {spec.defaultSecurity === 'strict_e2ee' ? 'PQC E2EE' : 'Broadcast'}
                                                    </span>
                                                </div>
                                            </label>
                                        );
                                    })}
                                </div>
                            </fieldset>
                        </section>

                        {/* 2. Date, Time, Timezone & Duration */}
                        <section className="sched-card" aria-labelledby="sched-step-when">
                            <div className="sched-card-head">
                                <div>
                                    <h2 id="sched-step-when"><span className="sched-step-badge">2</span>Date, time &amp; timezone</h2>
                                    <p className="sched-card-sub">
                                        {limitedDates ? SCHEDULE_WINDOW_MESSAGE : 'Times convert accurately using your chosen IANA timezone and check for workspace conflicts.'}
                                    </p>
                                </div>
                                <span className="sched-micro-pill" data-tone="accent">{tzOffsetLabel}</span>
                            </div>

                            <div className="sched-slot-strip" role="group" aria-label="Quick date picks">
                                <span className="sched-slot-label">Quick date:</span>
                                {[
                                    { label: 'Today', value: todayInTz },
                                    { label: 'Tomorrow', value: tomorrowInTz },
                                    { label: 'In 2 days', value: inTwoDaysInTz },
                                    ...(!limitedDates ? [{ label: 'Next Mon', value: nextMonInTz }] : []),
                                ].map(opt => (
                                    <button
                                        key={opt.label}
                                        type="button"
                                        className="sched-preset-chip"
                                        data-active={form.date === opt.value}
                                        onClick={() => {
                                            setForm(prev => {
                                                const candidateMs = toZonedEpochMs(opt.value, prev.time, prev.timezone);
                                                if (opt.value === todayInTz && Number.isFinite(candidateMs) && candidateMs <= Date.now()) {
                                                    const nextSlot = defaultNextSlot(new Date(), prev.timezone);
                                                    return { ...prev, date: nextSlot.date, time: nextSlot.time };
                                                }
                                                return { ...prev, date: opt.value };
                                            });
                                        }}
                                    >
                                        {opt.label}
                                    </button>
                                ))}
                            </div>

                            <div className="sched-datetime-grid">
                                <div className="sched-field">
                                    <label htmlFor="sched-date" className="sched-label">Date</label>
                                    <input
                                        id="sched-date"
                                        type="date"
                                        className="sched-input"
                                        value={form.date}
                                        min={todayInTz}
                                        max={maxDateInTz}
                                        onChange={e => updateField('date', e.target.value)}
                                        required
                                    />
                                </div>
                                <div className="sched-field">
                                    <label htmlFor="sched-time" className="sched-label">Start time</label>
                                    <input
                                        id="sched-time"
                                        type="time"
                                        className="sched-input"
                                        value={form.time}
                                        onChange={e => updateField('time', e.target.value)}
                                        required
                                    />
                                </div>
                                <div className="sched-field">
                                    <label htmlFor="sched-timezone" className="sched-label">Timezone</label>
                                    <select
                                        id="sched-timezone"
                                        className="sched-select"
                                        value={form.timezone}
                                        onChange={e => updateField('timezone', e.target.value)}
                                    >
                                        {timezoneOptions.map(tz => (
                                            <option key={tz.value} value={tz.value}>{tz.label}</option>
                                        ))}
                                    </select>
                                </div>
                            </div>

                            <div className="sched-slot-strip" role="group" aria-label="Quick time slots">
                                <span className="sched-slot-label">Quick time:</span>
                                {QUICK_TIMES.map(slot => {
                                    const slotMs = toZonedEpochMs(form.date, slot, form.timezone);
                                    const slotPast = form.date === todayInTz && Number.isFinite(slotMs) && slotMs <= Date.now();
                                    return (
                                        <button
                                            key={slot}
                                            type="button"
                                            className="sched-preset-chip"
                                            data-active={form.time === slot}
                                            disabled={slotPast}
                                            onClick={() => updateField('time', slot)}
                                        >
                                            {slot}
                                        </button>
                                    );
                                })}
                            </div>

                            <div className="sched-field">
                                <span className="sched-label">Duration</span>
                                <div className="sched-segmented" role="group" aria-label="Meeting duration">
                                    {DURATION_OPTIONS.map(opt => (
                                        <button
                                            key={opt.value}
                                            type="button"
                                            className="sched-seg-btn"
                                            data-active={form.duration === opt.value}
                                            onClick={() => updateField('duration', opt.value)}
                                        >
                                            {opt.shortLabel}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            {conflicts.length > 0 && (
                                <div className="sched-conflict-banner" role="status">
                                    <div className="sched-conflict-text">
                                        <span className="mi" aria-hidden="true">warning</span>
                                        <div>
                                            <strong>
                                                {conflicts.length === 1
                                                    ? `Overlaps with “${conflicts[0].meeting.title}”`
                                                    : `${conflicts.length} scheduling overlaps detected`}
                                            </strong>
                                            <div>
                                                {formatMeetingDateTime(conflicts[0].meeting.start, form.timezone)}
                                                {conflicts.length > 1 ? ` and ${conflicts.length - 1} more conflict${conflicts.length === 2 ? '' : 's'}.` : '.'}
                                            </div>
                                        </div>
                                    </div>
                                    <button type="button" className="sched-conflict-btn" onClick={handleQuickOpenSlot}>
                                        Move to next open slot
                                    </button>
                                </div>
                            )}
                        </section>

                        {/* 3. Recurrence & Occurrence Preview */}
                        <section className="sched-card" aria-labelledby="sched-step-repeat">
                            <div className="sched-card-head">
                                <div>
                                    <h2 id="sched-step-repeat"><span className="sched-step-badge">3</span>Recurrence &amp; series preview</h2>
                                    <p className="sched-card-sub">Preview every generated occurrence before booking. Repeating meetings count individually against weekly quota.</p>
                                </div>
                                {quota?.enforced && (
                                    <span className="sched-micro-pill" data-tone={quotaExceeded ? 'warn' : 'accent'}>
                                        Uses {requestedCount} of {quota.remaining} remaining
                                    </span>
                                )}
                            </div>

                            <div className="sched-repeat-row">
                                <div className="sched-segmented" role="group" aria-label="Repeat frequency">
                                    <button
                                        type="button"
                                        className="sched-seg-btn"
                                        data-active={form.repeat === 'none'}
                                        onClick={() => updateField('repeat', 'none')}
                                    >
                                        One-time
                                    </button>
                                    <button
                                        type="button"
                                        className="sched-seg-btn"
                                        data-active={form.repeat === 'daily'}
                                        onClick={() => updateField('repeat', 'daily')}
                                    >
                                        Daily
                                    </button>
                                    <button
                                        type="button"
                                        className="sched-seg-btn"
                                        data-active={form.repeat === 'weekly'}
                                        disabled={limitedDates}
                                        onClick={() => updateField('repeat', 'weekly')}
                                    >
                                        Weekly
                                    </button>
                                </div>

                                {form.repeat !== 'none' && (
                                    <div className="sched-stepper" aria-label="Occurrence count">
                                        <button
                                            type="button"
                                            aria-label="Decrease occurrences"
                                            disabled={form.repeatCount <= 2}
                                            onClick={() => updateField('repeatCount', Math.max(2, form.repeatCount - 1))}
                                        >
                                            −
                                        </button>
                                        <span>{form.repeatCount} sessions</span>
                                        <button
                                            type="button"
                                            aria-label="Increase occurrences"
                                            disabled={form.repeatCount >= maxRepeatAllowed}
                                            onClick={() => updateField('repeatCount', Math.min(maxRepeatAllowed, form.repeatCount + 1))}
                                        >
                                            +
                                        </button>
                                    </div>
                                )}
                            </div>

                            {form.repeat !== 'none' && occurrences.length > 0 && (
                                <div className="sched-occurrences" aria-label="Generated occurrence dates">
                                    {occurrences.map(occ => {
                                        const hasConflict = conflictIndexSet.has(occ.index);
                                        return (
                                            <div key={occ.index} className="sched-occ-chip" data-conflict={hasConflict}>
                                                <span className="sched-occ-index">{occ.index + 1}</span>
                                                <div>
                                                    <strong>{occ.dateLabel}</strong>
                                                    <small>
                                                        {occ.timeLabel} – {occ.endTimeLabel}
                                                        {hasConflict ? ' · Conflict' : ''}
                                                    </small>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </section>

                        {/* 4. Security & Room Controls */}
                        <section className="sched-card" aria-labelledby="sched-step-security">
                            <div className="sched-card-head">
                                <div>
                                    <h2 id="sched-step-security"><span className="sched-step-badge">4</span>Security &amp; room controls</h2>
                                    <p className="sched-card-sub">Choose strict end-to-end post-quantum encryption or service-enabled mode for cloud recording and live broadcast.</p>
                                </div>
                            </div>

                            <div className="sched-security-grid" role="radiogroup" aria-label="Encryption mode">
                                {(['strict_e2ee', 'service_enabled'] as const).map(mode => {
                                    const details = describeSecurityMode(mode);
                                    const selected = securityModeFromE2EE(form.enableE2EE) === mode;
                                    return (
                                        <button
                                            key={mode}
                                            type="button"
                                            role="radio"
                                            aria-checked={selected}
                                            className="sched-security-card"
                                            data-selected={selected}
                                            onClick={() => {
                                                e2eeTouched.current = true;
                                                updateField('enableE2EE', e2eeRequiredForMode(mode));
                                            }}
                                        >
                                            <span className="sched-security-head">
                                                <span className="mi" aria-hidden="true">{mode === 'strict_e2ee' ? 'verified_user' : 'shield'}</span>
                                                {details.shortLabel}
                                            </span>
                                            <p>{details.broadcastAndBridgeSummary}.</p>
                                            <span className="sched-security-suite">{details.recordingSummary}</span>
                                        </button>
                                    );
                                })}
                            </div>

                            <div className="sched-controls-grid">
                                <div className="sched-toggle-row" data-disabled="true">
                                    <div className="sched-toggle-copy">
                                        <strong>Waiting room <span className="sched-micro-pill" data-tone="accent">Policy</span></strong>
                                        <small>Guests wait for host admission.</small>
                                    </div>
                                    <SelectionInput type="checkbox" checked disabled aria-label="Waiting room enforced by policy" />
                                </div>
                                <label className="sched-toggle-row">
                                    <div className="sched-toggle-copy">
                                        <strong>Allow recording</strong>
                                        <small>{form.enableE2EE ? 'Local device recording only.' : 'Cloud or local recording.'}</small>
                                    </div>
                                    <SelectionInput
                                        type="checkbox"
                                        checked={form.recordingAllowed}
                                        onChange={e => updateField('recordingAllowed', e.target.checked)}
                                    />
                                </label>
                                <label className="sched-toggle-row">
                                    <div className="sched-toggle-copy">
                                        <strong>In-meeting chat</strong>
                                        <small>Enable text chat and file notices.</small>
                                    </div>
                                    <SelectionInput
                                        type="checkbox"
                                        checked={form.chatEnabled}
                                        onChange={e => updateField('chatEnabled', e.target.checked)}
                                    />
                                </label>
                                <label className="sched-toggle-row">
                                    <div className="sched-toggle-copy">
                                        <strong>Screen sharing</strong>
                                        <small>Allow participants to present.</small>
                                    </div>
                                    <SelectionInput
                                        type="checkbox"
                                        checked={form.screenShareEnabled}
                                        onChange={e => updateField('screenShareEnabled', e.target.checked)}
                                    />
                                </label>
                            </div>

                            <div className="sched-capacity-row">
                                <div className="sched-range-wrap">
                                    <div className="sched-label-row">
                                        <label htmlFor="sched-capacity-slider" className="sched-label">Max participants</label>
                                        <span className="sched-char-count">2 – {participantLimit}</span>
                                    </div>
                                    <input
                                        id="sched-capacity-slider"
                                        type="range"
                                        min={2}
                                        max={participantLimit}
                                        value={Math.min(participantLimit, Math.max(2, Number.parseInt(participantInput, 10) || form.maxParticipants))}
                                        onChange={e => {
                                            const val = Number(e.target.value);
                                            setParticipantInput(String(val));
                                            updateField('maxParticipants', val);
                                        }}
                                    />
                                </div>
                                <input
                                    id="maxParticipants"
                                    type="number"
                                    min={2}
                                    max={participantLimit}
                                    className="sched-input"
                                    aria-label="Maximum participants"
                                    value={participantInput}
                                    onChange={e => {
                                        setParticipantInput(e.target.value);
                                        const parsed = Number.parseInt(e.target.value, 10);
                                        if (Number.isFinite(parsed) && parsed >= 2 && parsed <= participantLimit) {
                                            updateField('maxParticipants', parsed);
                                        }
                                    }}
                                    onBlur={handleParticipantBlur}
                                />
                            </div>
                        </section>

                        {/* 5. Invite Attendees */}
                        <section className="sched-card" aria-labelledby="sched-step-invite">
                            <div className="sched-card-head">
                                <div>
                                    <h2 id="sched-step-invite"><span className="sched-step-badge">5</span>Invite attendees</h2>
                                    <p className="sched-card-sub">Internal members receive in-app notices &amp; <code>.ics</code> invites. External guests get an <code>EXT</code> SMTP invite with one-click unsubscribe.</p>
                                </div>
                                {recipients.length > 0 && (
                                    <span className="sched-micro-pill" data-tone="accent">
                                        {recipients.length} selected{invitedExtCount > 0 ? ` · ${invitedExtCount} EXT` : ''}
                                    </span>
                                )}
                            </div>
                            <InviteRecipientsInput
                                recipients={recipients}
                                onChange={setRecipients}
                                draftValue={draftInviteEmail}
                                onDraftChange={setDraftInviteEmail}
                                disabled={submitting}
                                label="Attendee emails or organisation members"
                            />
                        </section>
                    </div>

                    {/* ── Sticky Right Rail — Live Pass Preview ── */}
                    <aside className="sched-rail" aria-label="Live invitation preview">
                        <div className="sched-pass" data-kind={form.meetingKind}>
                            <div className="sched-pass-accent" aria-hidden="true" />
                            <div className="sched-pass-body">
                                <div className="sched-pass-eyebrow">
                                    <span>Invitation Preview</span>
                                    <span>Saved to DB</span>
                                </div>
                                <h3 className="sched-pass-title">{form.title.trim() || (form.meetingKind === 'webinar' ? 'Webinar' : 'Scheduled Meeting')}</h3>
                                {form.description.trim() && (
                                    <p className="sched-pass-agenda">{form.description.trim()}</p>
                                )}
                                <div className="sched-pass-badges">
                                    <span className="sched-micro-pill" data-tone="accent">{selectedSpec.label}</span>
                                    <span className="sched-micro-pill" data-tone={form.enableE2EE ? 'accent' : 'warn'}>
                                        {selectedSecurity.shortLabel}
                                    </span>
                                    {form.repeat !== 'none' && (
                                        <span className="sched-micro-pill">{form.repeat === 'daily' ? 'Daily' : 'Weekly'} × {form.repeatCount}</span>
                                    )}
                                </div>

                                <ul className="sched-pass-list">
                                    <li>
                                        <span className="mi" aria-hidden="true">calendar_today</span>
                                        <div>
                                            {occurrences[0] ? occurrences[0].dateLabel : 'Select date'}
                                            <small>{form.timezone} · {tzOffsetLabel}</small>
                                        </div>
                                    </li>
                                    <li>
                                        <span className="mi" aria-hidden="true">schedule</span>
                                        <div>
                                            {occurrences[0] ? `${occurrences[0].timeLabel} – ${occurrences[0].endTimeLabel}` : form.time}
                                            <small>{form.duration} minutes{conflicts.length > 0 ? ` · ${conflicts.length} conflict${conflicts.length === 1 ? '' : 's'}` : ''}</small>
                                        </div>
                                    </li>
                                    <li>
                                        <span className="mi" aria-hidden="true">hub</span>
                                        <div>
                                            {selectedSpec.deliveryEngine}
                                            <small>Up to {form.maxParticipants} participants · Waiting room on</small>
                                        </div>
                                    </li>
                                    {recipients.length > 0 && (
                                        <li>
                                            <span className="mi" aria-hidden="true">mail</span>
                                            <div>
                                                {recipients.length} attendee{recipients.length === 1 ? '' : 's'} invited
                                                <small>{invitedExtCount > 0 ? `${invitedExtCount} external (EXT) · SMTP + .ics` : 'Organisation members · in-app + .ics'}</small>
                                                <div className="sched-avatar-stack" aria-hidden="true">
                                                    {recipients.slice(0, 5).map(r => (
                                                        <span key={r.email} className="sched-avatar-dot" data-ext={r.isExternal} title={r.email}>
                                                            {(r.displayName || r.email).slice(0, 1).toUpperCase()}
                                                        </span>
                                                    ))}
                                                    {recipients.length > 5 && <span className="sched-avatar-dot">+{recipients.length - 5}</span>}
                                                </div>
                                            </div>
                                        </li>
                                    )}
                                </ul>

                                <button
                                    type="submit"
                                    className="sched-submit-btn"
                                    disabled={submitting || !form.date || !form.time || isPastStart || isOutsideWindow || quotaExceeded}
                                >
                                    {submitting ? (
                                        <LoadingMark label="Scheduling…" />
                                    ) : (
                                        <>
                                            <span className="mi" aria-hidden="true">event_available</span>
                                            {requestedCount > 1 ? `Schedule ${requestedCount} sessions` : `Schedule ${selectedSpec.shortLabel.toLowerCase()}`}
                                        </>
                                    )}
                                </button>

                                {isPastStart && form.date && form.time && (
                                    <div className="sched-alert" data-tone="error" role="alert">
                                        <span className="mi" aria-hidden="true">error</span>
                                        <span>Choose a future start time in {form.timezone}.</span>
                                    </div>
                                )}
                                {isOutsideWindow && (
                                    <div className="sched-alert" data-tone="error" role="alert">
                                        <span className="mi" aria-hidden="true">error</span>
                                        <span>{SCHEDULE_WINDOW_MESSAGE}</span>
                                    </div>
                                )}
                                {quotaExceeded && (
                                    <div className="sched-alert" data-tone="error" role="alert">
                                        <span className="mi" aria-hidden="true">error</span>
                                        <span>Not enough rolling weekly slots remaining ({quota?.remaining ?? 0} left).</span>
                                    </div>
                                )}
                                {error && (
                                    <div id="schedule-error" className="sched-alert" data-tone="error" role="alert">
                                        <span className="mi" aria-hidden="true">error</span>
                                        <span>{error}</span>
                                    </div>
                                )}
                                {notice && !lastScheduled && (
                                    <div className="sched-alert" data-tone="success" role="status">
                                        <span className="mi" aria-hidden="true">check_circle</span>
                                        <span>{notice}</span>
                                    </div>
                                )}
                            </div>
                        </div>

                        {lastScheduled && (
                            <div ref={confirmationRef} tabIndex={-1} className="sched-quick-confirm" role="status">
                                <div className="sched-alert" data-tone="success" style={{ padding: 0, border: 0, background: 'transparent' }}>
                                    <span className="mi" aria-hidden="true">check_circle</span>
                                    <span><strong>{notice}</strong></span>
                                </div>
                                <div className="sched-quick-confirm-actions">
                                    <Link state={{ title: lastScheduled.title }} to={lastScheduled.previewPath} className="sched-row-btn sched-row-btn--primary">
                                        <span className="mi" aria-hidden="true">video_call</span> Open
                                    </Link>
                                    <button type="button" className="sched-row-btn" onClick={() => void copyInvitation(lastScheduled)}>
                                        <span className="mi" aria-hidden="true">content_copy</span> {copiedId === lastScheduled.id ? 'Copied' : 'Copy link'}
                                    </button>
                                    <button type="button" className="sched-row-btn" onClick={() => void handleDownloadIcs(lastScheduled)}>
                                        <span className="mi" aria-hidden="true">download</span> .ics
                                    </button>
                                    <button type="button" className="sched-row-btn" onClick={() => openGoogleCalendar(toCalendarEvent(lastScheduled, form.timezone))}>
                                        Google
                                    </button>
                                    <button type="button" className="sched-row-btn" onClick={() => openOutlookCalendar(toCalendarEvent(lastScheduled, form.timezone))}>
                                        Outlook
                                    </button>
                                </div>
                            </div>
                        )}

                        <p className="sched-rail-foot">
                            Private join links are cryptographically signed. Rescheduling updates attendees automatically with a new <code>.ics</code> sequence.
                        </p>
                    </aside>
                </form>

                {/* ── Saved & Upcoming Schedule ── */}
                <section className="sched-upcoming" aria-labelledby="workspace-upcoming-title">
                    <div className="sched-upcoming-head">
                        <div>
                            <h2 id="workspace-upcoming-title">Your scheduled meetings</h2>
                            <p className="sched-card-sub">
                                Loaded live from your QS-VC workspace. Reschedule, export calendar files, copy links, cancel, or remove entries directly.
                            </p>
                        </div>
                        <div className="sched-filter-row">
                            {(['upcoming', 'all', 'cancelled'] as const).map(tab => (
                                <button
                                    key={tab}
                                    type="button"
                                    className="sched-preset-chip"
                                    data-active={filter === tab}
                                    onClick={() => setFilter(tab)}
                                >
                                    {tab === 'upcoming' ? 'Upcoming' : tab === 'all' ? 'All' : 'Cancelled'}
                                </button>
                            ))}
                            <button
                                type="button"
                                className="sched-row-btn"
                                disabled={loadingSchedule}
                                onClick={() => void loadWorkspaceSchedule()}
                            >
                                <span className="mi" aria-hidden="true">refresh</span> {loadingSchedule ? 'Refreshing…' : 'Refresh'}
                            </button>
                        </div>
                    </div>

                    {filteredMeetings.length === 0 ? (
                        <div className="sched-empty">
                            <span className="mi" aria-hidden="true">event_available</span>
                            <strong>{filter === 'cancelled' ? 'No cancelled meetings' : 'No scheduled meetings here yet'}</strong>
                            <span>Use the studio above to schedule your next meeting and sync it to every device.</span>
                        </div>
                    ) : (
                        <div className="sched-meeting-list">
                            {filteredMeetings.map(item => {
                                const spec = MEETING_FORMAT_SPECS[item.meetingKind] || MEETING_FORMAT_SPECS.conference;
                                const inactive = item.status === 'cancelled' || item.status === 'expired' || item.status === 'ended';
                                return (
                                    <article
                                        key={item.id}
                                        className="sched-meeting-row"
                                        data-new={newMeetingIds.includes(item.id)}
                                        data-status={item.status}
                                    >
                                        <div className="sched-meeting-top">
                                            <div className="sched-meeting-info">
                                                <h3>{item.title}</h3>
                                                <p className="sched-meeting-time">
                                                    <time dateTime={item.start}>{formatMeetingDateTime(item.start, item.timezone || form.timezone)}</time>
                                                    <span>· {item.duration} min</span>
                                                    <span>· {item.meetingCode}</span>
                                                </p>
                                                <div className="sched-pass-badges">
                                                    <span className="sched-micro-pill" data-tone="accent">{spec.label}</span>
                                                    <span className="sched-micro-pill" data-tone={item.e2eeRequired ? 'accent' : 'warn'}>
                                                        {item.e2eeRequired ? 'Strict E2EE' : 'Service-enabled'}
                                                    </span>
                                                    <span className="sched-micro-pill">
                                                        {item.persisted ? 'Saved to workspace' : 'Browser tab only'}
                                                    </span>
                                                    {item.status === 'cancelled' && <span className="sched-micro-pill" data-tone="warn">Cancelled</span>}
                                                    {item.status === 'expired' && <span className="sched-micro-pill" data-tone="warn">Expired</span>}
                                                </div>
                                                {item.description && <p className="sched-meeting-agenda">{item.description}</p>}
                                            </div>
                                        </div>

                                        <div className="sched-meeting-actions">
                                            {!inactive && (
                                                <>
                                                    <Link state={{ title: item.title }} to={item.previewPath} className="sched-row-btn sched-row-btn--primary">
                                                        <span className="mi" aria-hidden="true">video_call</span> Open
                                                    </Link>
                                                    <button type="button" className="sched-row-btn" onClick={() => void copyInvitation(item)}>
                                                        <span className="mi" aria-hidden="true">content_copy</span> {copiedId === item.id ? 'Copied' : 'Copy link'}
                                                    </button>
                                                    <button type="button" className="sched-row-btn" onClick={() => void handleDownloadIcs(item)}>
                                                        <span className="mi" aria-hidden="true">download</span> .ics
                                                    </button>
                                                    <button type="button" className="sched-row-btn" onClick={() => openGoogleCalendar(toCalendarEvent(item, form.timezone))}>
                                                        Google
                                                    </button>
                                                    <button type="button" className="sched-row-btn" onClick={() => openOutlookCalendar(toCalendarEvent(item, form.timezone))}>
                                                        Outlook
                                                    </button>
                                                </>
                                            )}
                                            {item.serverId && item.canEdit && item.status === 'waiting' && (
                                                <>
                                                    <button type="button" className="sched-row-btn" onClick={() => openRescheduleModal(item)}>
                                                        <span className="mi" aria-hidden="true">edit_calendar</span> Reschedule
                                                    </button>
                                                    <CancelScheduledMeeting
                                                        id={item.serverId}
                                                        title={item.title}
                                                        onCancelled={() => {
                                                            setServerMeetings(prev => prev.map(row => row.id === item.id ? { ...row, status: 'cancelled' } : row));
                                                            setNotice('Meeting cancelled.');
                                                        }}
                                                    />
                                                </>
                                            )}
                                            <RemoveButton
                                                label={item.serverId ? `Remove ${item.title} from workspace` : `Remove ${item.title} from this tab`}
                                                tooltipSide="start"
                                                disabled={deletingId === item.id}
                                                onClick={() => void handleRemove(item)}
                                            />
                                        </div>
                                    </article>
                                );
                            })}
                        </div>
                    )}
                </section>
            </div>

            {/* ── Accessible Reschedule Modal ── */}
            {reschedule && (
                <div className="sched-modal-backdrop" role="presentation" onClick={e => { if (e.target === e.currentTarget && !rescheduleBusy) setReschedule(null); }}>
                    <div className="sched-modal" role="dialog" aria-modal="true" aria-labelledby="reschedule-modal-title">
                        <div className="sched-modal-head">
                            <h2 id="reschedule-modal-title">Reschedule meeting</h2>
                            <button type="button" className="sched-modal-close" aria-label="Close reschedule dialog" disabled={rescheduleBusy} onClick={() => setReschedule(null)}>
                                <span className="mi" aria-hidden="true">close</span>
                            </button>
                        </div>
                        <form onSubmit={saveReschedule} className="sched-stack" style={{ gap: 14 }}>
                            <div className="sched-field">
                                <label htmlFor="reschedule-title" className="sched-label">Title</label>
                                <input
                                    id="reschedule-title"
                                    type="text"
                                    className="sched-input"
                                    value={reschedule.title}
                                    onChange={e => setReschedule(prev => prev ? { ...prev, title: e.target.value } : null)}
                                    maxLength={255}
                                    required
                                />
                            </div>
                            <div className="sched-reschedule-grid">
                                <div className="sched-field">
                                    <label htmlFor="reschedule-date" className="sched-label">Date</label>
                                    <input
                                        id="reschedule-date"
                                        type="date"
                                        className="sched-input"
                                        value={reschedule.date}
                                        min={formatDateInZone(Date.now(), reschedule.timezone)}
                                        onChange={e => setReschedule(prev => prev ? { ...prev, date: e.target.value } : null)}
                                        required
                                    />
                                </div>
                                <div className="sched-field">
                                    <label htmlFor="reschedule-time" className="sched-label">Start time</label>
                                    <input
                                        id="reschedule-time"
                                        type="time"
                                        className="sched-input"
                                        value={reschedule.time}
                                        onChange={e => setReschedule(prev => prev ? { ...prev, time: e.target.value } : null)}
                                        required
                                    />
                                </div>
                                <div className="sched-field">
                                    <label htmlFor="reschedule-duration" className="sched-label">Duration</label>
                                    <select
                                        id="reschedule-duration"
                                        className="sched-select"
                                        value={reschedule.duration}
                                        onChange={e => setReschedule(prev => prev ? { ...prev, duration: Number(e.target.value) as MeetingDuration } : null)}
                                    >
                                        {DURATION_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                                    </select>
                                </div>
                                <div className="sched-field">
                                    <label htmlFor="reschedule-tz" className="sched-label">Timezone</label>
                                    <select
                                        id="reschedule-tz"
                                        className="sched-select"
                                        value={reschedule.timezone}
                                        onChange={e => setReschedule(prev => prev ? { ...prev, timezone: e.target.value } : null)}
                                    >
                                        {timezoneOptions.map(tz => <option key={tz.value} value={tz.value}>{tz.label}</option>)}
                                    </select>
                                </div>
                            </div>
                            <div className="sched-field">
                                <label htmlFor="reschedule-agenda" className="sched-label">Agenda</label>
                                <textarea
                                    id="reschedule-agenda"
                                    className="sched-textarea"
                                    value={reschedule.description}
                                    onChange={e => setReschedule(prev => prev ? { ...prev, description: e.target.value } : null)}
                                    maxLength={2000}
                                />
                            </div>
                            <label className="sched-toggle-row">
                                <div className="sched-toggle-copy">
                                    <strong>Notify invited attendees</strong>
                                    <small>Sends an updated email and .ics file with an incremented SEQUENCE.</small>
                                </div>
                                <SelectionInput
                                    type="checkbox"
                                    checked={reschedule.notifyInvitees}
                                    onChange={e => setReschedule(prev => prev ? { ...prev, notifyInvitees: e.target.checked } : null)}
                                />
                            </label>
                            {rescheduleError && (
                                <div className="sched-alert" data-tone="error" role="alert">
                                    <span className="mi" aria-hidden="true">error</span>
                                    <span>{rescheduleError}</span>
                                </div>
                            )}
                            <div className="sched-modal-actions">
                                <button type="button" className="sched-row-btn" disabled={rescheduleBusy} onClick={() => setReschedule(null)}>
                                    Cancel
                                </button>
                                <button type="submit" className="sched-row-btn sched-row-btn--primary" disabled={rescheduleBusy}>
                                    <ActionContents>{rescheduleBusy ? <LoadingMark label="Saving…" /> : 'Save new time'}</ActionContents>
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
};

export default ScheduleMeeting;
