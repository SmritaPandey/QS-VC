import { describe, expect, it } from 'vitest';
import {
    TERMINAL_CLOSE_CODES,
    isFatalJoinError,
    isRateLimitError,
    reconnectDelayMs,
} from './meeting-recovery';

describe('meeting recovery classification and backoff', () => {
    it('stops auto-reconnect only on explicit terminal WebSocket close codes', () => {
        expect(TERMINAL_CLOSE_CODES.has(4000)).toBe(true);
        expect(TERMINAL_CLOSE_CODES.has(4001)).toBe(true);
        expect(TERMINAL_CLOSE_CODES.has(4002)).toBe(true);
        expect(TERMINAL_CLOSE_CODES.has(4003)).toBe(true);
        for (const transient of [1000, 1001, 1005, 1006, 1011, 1012, 1013, 4008]) {
            expect(TERMINAL_CLOSE_CODES.has(transient)).toBe(false);
        }
    });

    it('treats genuine policy rejections as fatal without misclassifying transient errors', () => {
        for (const msg of [
            'Invalid meeting password',
            'Meeting is locked',
            'Meeting is full',
            'The meeting waiting room is full',
            'Host denied entry',
            'You were removed from the meeting.',
            'This meeting has ended. Ask the organiser for a new invitation.',
            'This meeting was cancelled.',
            'Your session expired. Sign in again.',
            'This meeting uses end-to-end encrypted media.',
        ]) {
            expect(isFatalJoinError(msg)).toBe(true);
        }

        for (const transient of [
            'NetworkError when attempting to fetch resource',
            'Authentication temporarily unavailable. Please retry.',
            'Signaling connection timed out.',
            'Meeting access could not be verified. Please retry.',
            'Too many meeting join attempts from this network. Try again later.',
            'Too many requests',
            'Buffer full',
            'Stream ended unexpectedly',
            'Request cancelled by browser',
        ]) {
            expect(isFatalJoinError(transient)).toBe(false);
        }
    });

    it('detects rate limits and backs off without stopping past 8 drops', () => {
        expect(isRateLimitError('Too many requests')).toBe(true);
        expect(isRateLimitError('Too many meeting join attempts from this network.')).toBe(true);
        expect(reconnectDelayMs(2, true)).toBe(15_000);

        expect(reconnectDelayMs(1)).toBe(1200);
        expect(reconnectDelayMs(2)).toBe(2400);
        expect(reconnectDelayMs(3)).toBe(4800);
        expect(reconnectDelayMs(4)).toBe(9600);
        expect(reconnectDelayMs(5)).toBe(15_000);
        expect(reconnectDelayMs(25)).toBe(15_000);
        expect(reconnectDelayMs(100)).toBe(15_000);
    });
});
