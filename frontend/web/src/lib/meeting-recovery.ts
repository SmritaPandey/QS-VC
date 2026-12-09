export type ReconnectMode = 'idle' | 'reconnecting' | 'offline';

/**
 * WebSocket close codes where automatic reconnection must stop:
 * 4000 = meeting ended/cancelled, 4001 = removed by host,
 * 4002 = superseded by another connection, 4003 = session invalid/expired.
 */
export const TERMINAL_CLOSE_CODES = new Set([4000, 4001, 4002, 4003]);

const FATAL_JOIN_ERROR_PATTERN =
    /\b(?:invalid meeting password|meeting is locked|meeting is full|room is full|waiting room is full|host denied entry|host declined|you were removed|removed from the meeting|meeting has ended|meeting is ending|meeting ended or was cancelled|this meeting was cancelled|meeting invitation has expired|invitation is missing or expired|ask the organiser to start|ask the organizer to start|signaling ticket is valid for a different meeting|valid session ticket is required|your session expired|sign in to|guest hosting is unavailable|end-to-end encrypted media|enter a breakout through)\b/i;

const RATE_LIMIT_ERROR_PATTERN = /\b(?:too many requests|too many meeting join attempts)\b/i;

/** True when a join/rejoin error reflects an explicit meeting policy block rather than a transient outage. */
export function isFatalJoinError(message: string): boolean {
    return FATAL_JOIN_ERROR_PATTERN.test(message);
}

/** True when a server rate limit advises cooling down slightly before retrying. */
export function isRateLimitError(message: string): boolean {
    return RATE_LIMIT_ERROR_PATTERN.test(message);
}

/** Smooth Google Meet-style bounded exponential backoff that keeps retrying while transient outages last. */
export function reconnectDelayMs(failures: number, rateLimited = false): number {
    if (rateLimited) return 15_000;
    const step = Math.max(0, failures - 1);
    return Math.min(1200 * 2 ** Math.min(step, 4), 15_000);
}
