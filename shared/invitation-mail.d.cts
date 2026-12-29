export type EmailDelivery = 'sent' | 'failed' | 'disabled';

export function sendInvitation(
    message: { to: string; kind: 'meeting' | 'Business' | 'Enterprise'; path: string },
    env?: NodeJS.ProcessEnv,
): Promise<EmailDelivery>;

export function sendWorkspaceInvitation(
    invitation: { email: string; joinUrl: string },
    kind: 'Business' | 'Enterprise',
    env?: NodeJS.ProcessEnv,
): Promise<EmailDelivery>;

export function sendSmtpMail(
    message: {
        to: string;
        subject: string;
        text: string;
        html?: string;
        replyTo?: string;
        category?: string;
        fromName?: string;
        headers?: Record<string, string>;
        icalEvent?: { filename?: string; method?: 'REQUEST' | 'CANCEL' | 'PUBLISH'; content: string };
    },
    env?: NodeJS.ProcessEnv,
): Promise<EmailDelivery>;

export function sendTransactionalMail(
    message: {
        to: string;
        subject: string;
        text: string;
        html?: string;
        replyTo?: string;
        category?: string;
        fromName?: string;
        headers?: Record<string, string>;
        icalEvent?: { filename?: string; method?: 'REQUEST' | 'CANCEL' | 'PUBLISH'; content: string };
    },
    env?: NodeJS.ProcessEnv,
): Promise<EmailDelivery>;

export function sendMeetingInvitationEmail(
    opts: {
        to: string;
        path: string;
        title?: string;
        description?: string;
        meetingCode?: string;
        scheduledStart?: string | null;
        scheduledEnd?: string | null;
        inviterName?: string;
        role?: string;
        isExternal?: boolean;
        isReminder?: boolean;
        isUpdate?: boolean;
        meetingKind?: 'instant' | 'conference' | 'team' | 'town_hall' | 'webinar';
        sequence?: number;
        icsMethod?: 'REQUEST' | 'CANCEL' | 'PUBLISH';
        rrule?: string;
        unsubscribePath?: string;
    },
    env?: NodeJS.ProcessEnv,
): Promise<EmailDelivery>;

export function buildMeetingIcs(opts: {
    meetingCode?: string;
    title?: string;
    description?: string;
    scheduledStart?: string | Date | null;
    scheduledEnd?: string | Date | null;
    joinUrl?: string;
    inviterName?: string;
    organizerEmail?: string;
    attendeeEmail?: string;
    meetingKind?: string;
    sequence?: number;
    method?: 'REQUEST' | 'CANCEL' | 'PUBLISH';
    rrule?: string;
}): string | null;

export function sendWebinarEmail(
    opts: {
        to: string;
        type: 'registered' | 'approved' | 'rejected';
        webinarTitle: string;
        meetingCode?: string;
        scheduledStart?: string | null;
        name?: string;
        statusPath?: string;
    },
    env?: NodeJS.ProcessEnv,
): Promise<EmailDelivery>;
