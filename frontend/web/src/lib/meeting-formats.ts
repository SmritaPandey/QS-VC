import type { MeetingKind } from '../components/MeetingSetupDialog';
import type { ViewMode } from '../components/VideoGrid';

export type FormatAction = 'breakouts' | 'notes' | 'board' | 'questions' | 'polls' | 'captions' | 'host';
export type PlanTierKey = 'guest' | 'basic' | 'starter' | 'pro' | 'business' | 'enterprise';

export const MEETING_FORMATS = {
    instant: { label: 'Instant meeting', icon: 'video_call', layout: 'auto', actions: [] },
    conference: { label: 'Conference', icon: 'groups', layout: 'sidebar', actions: ['breakouts'] },
    team: { label: 'Team meeting', icon: 'workspaces', layout: 'tiled', actions: ['notes', 'board'] },
    webinar: { label: 'Webinar', icon: 'cast_for_education', layout: 'spotlight', actions: ['questions', 'polls', 'board', 'captions', 'host'] },
    town_hall: { label: 'Town hall', icon: 'podium', layout: 'sidebar', actions: ['questions', 'captions', 'host'] },
} as const satisfies Record<MeetingKind, { label: string; icon: string; layout: ViewMode; actions: readonly FormatAction[] }>;

export interface MeetingFormatSpec {
    kind: MeetingKind;
    label: string;
    shortLabel: string;
    icon: string;
    sizeLabel: string;
    whoSpeaks: string;
    joinFlow: string;
    deliveryEngine: string;
    invitationMode: string;
    defaultSecurity: 'strict_e2ee' | 'service_enabled';
    minPlan: PlanTierKey;
    summary: string;
    highlights: readonly string[];
}

export const MEETING_FORMAT_ORDER: readonly MeetingKind[] = ['instant', 'team', 'conference', 'town_hall', 'webinar'];

export const MEETING_FORMAT_FEATURES = {
    instant: null, team: 'team_meetings', conference: 'conference_meetings', town_hall: 'town_halls', webinar: 'webinars',
} as const satisfies Record<MeetingKind, string | null>;

export const MEETING_FORMAT_SPECS: Record<MeetingKind, MeetingFormatSpec> = {
    instant: {
        kind: 'instant',
        label: 'Instant meeting',
        shortLabel: 'Instant',
        icon: 'video_call',
        sizeLabel: '2–25 peers',
        whoSpeaks: 'Everyone',
        joinFlow: 'One link, guests allowed',
        deliveryEngine: 'SFU (or P2P for 2 people)',
        invitationMode: 'Direct link share — skips calendar queues & reminders',
        defaultSecurity: 'strict_e2ee',
        minPlan: 'guest',
        summary: 'One-click ad-hoc room created on demand that cleans up after exit.',
        highlights: ['No scheduling overhead', 'Strict PQC E2EE default', 'Guest join link'],
    },
    team: {
        kind: 'team',
        label: 'Team meeting',
        shortLabel: 'Team',
        icon: 'workspaces',
        sizeLabel: '3–100 peers',
        whoSpeaks: 'Everyone',
        joinFlow: 'Calendar link, org login or lobby',
        deliveryEngine: 'SFU',
        invitationMode: 'Calendar .ics (UID & SEQUENCE) + recurring series',
        defaultSecurity: 'strict_e2ee',
        minPlan: 'basic',
        summary: 'Collaborative workspace sessions with recurring schedules, notes and whiteboard.',
        highlights: ['Recurring RRULE series', 'Whiteboard & shared notes', 'Waiting room control'],
    },
    conference: {
        kind: 'conference',
        label: 'Conference',
        shortLabel: 'Conference',
        icon: 'groups',
        sizeLabel: 'Multi-session tracks',
        whoSpeaks: 'Speakers per session',
        joinFlow: 'Registration & session invites',
        deliveryEngine: 'Multi-room SFU',
        invitationMode: 'Calendar .ics + external [EXT] email invitations',
        defaultSecurity: 'strict_e2ee',
        minPlan: 'starter',
        summary: 'Speaker-led multi-room sessions with breakout rooms and co-host delegation.',
        highlights: ['Breakout rooms', 'Delegated co-host controls', 'Calendar sync'],
    },
    town_hall: {
        kind: 'town_hall',
        label: 'Town hall',
        shortLabel: 'Town hall',
        icon: 'podium',
        sizeLabel: 'Stage + wide org',
        whoSpeaks: 'Leaders on stage; Q&A for others',
        joinFlow: 'Company sign-in / invited link',
        deliveryEngine: 'SFU stage + HLS / broadcast',
        invitationMode: 'Batched directory & email invitations',
        defaultSecurity: 'service_enabled',
        minPlan: 'pro',
        summary: 'All-hands stage with moderated Q&A, live captions and broadcast readiness.',
        highlights: ['Service-enabled broadcast', 'Moderated Q&A', 'Live captions'],
    },
    webinar: {
        kind: 'webinar',
        label: 'Webinar',
        shortLabel: 'Webinar',
        icon: 'cast_for_education',
        sizeLabel: 'Host & panelists + audience',
        whoSpeaks: 'Host & panelists only',
        joinFlow: 'Registration page + unique pass',
        deliveryEngine: 'SFU stage + HLS / RTMPS',
        invitationMode: 'Branded registration emails + approval pass + .ics',
        defaultSecurity: 'service_enabled',
        minPlan: 'starter',
        summary: 'Structured broadcast event with public registration, Q&A and live polls.',
        highlights: ['Registration approval flow', 'Q&A & live polls', 'Attendance tracking'],
    },
};

export const FORMAT_ACTIONS: Record<FormatAction, { label: string; icon: string }> = {
    breakouts: { label: 'Breakout rooms', icon: 'meeting_room' },
    notes: { label: 'Shared notes', icon: 'description' },
    board: { label: 'Whiteboard', icon: 'draw' },
    questions: { label: 'Q&A', icon: 'forum' },
    polls: { label: 'Polls', icon: 'poll' },
    captions: { label: 'Captions', icon: 'closed_caption' },
    host: { label: 'Moderation', icon: 'shield_person' },
};

export function roomFormat(settings?: { meetingKind?: string; webinar?: boolean }): MeetingKind {
    const kind = settings?.meetingKind;
    return kind === 'instant' || kind === 'conference' || kind === 'team' || kind === 'town_hall' || kind === 'webinar'
        ? kind
        : settings?.webinar ? 'town_hall' : 'conference';
}
