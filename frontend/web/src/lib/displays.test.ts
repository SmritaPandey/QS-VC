import { describe, expect, it } from 'vitest';
import { activeSignageItems, safeSignageSource } from './displays';
import type { SignageItem } from '../components/SignageEditor';

describe('signage playback', () => {
    const now = '2026-12-08T10:00:00.000Z';
    const message: SignageItem = { id: 'welcome', type: 'text', content: 'Welcome', seconds: 10 };

    it('keeps playlist order, includes items at their start, and drops them at their end', () => {
        const items: SignageItem[] = [
            { ...message, id: 'future', startsAt: '2026-12-08T10:00:01.000Z' },
            { ...message, id: 'begins-now', startsAt: now },
            { ...message, id: 'ends-now', endsAt: now },
            message,
        ];
        expect(activeSignageItems(items, Date.parse(now)).map(item => item.id)).toEqual(['begins-now', 'welcome']);
    });

    it('only loads direct HTTPS media without embedded credentials', () => {
        expect(safeSignageSource('https://media.example/test.mp4')).toBe('https://media.example/test.mp4');
        for (const source of ['javascript:alert(1)', '//media.example/x', 'http://media.example/x', 'https://person:secret@media.example/x']) {
            expect(safeSignageSource(source)).toBeUndefined();
        }
    });
});
