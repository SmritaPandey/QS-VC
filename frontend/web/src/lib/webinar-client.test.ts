import { describe, it, expect } from 'vitest';
import {
    EMPTY_WEBINAR,
    isValidClientMediaUrl,
    nextCustomFieldId,
    normalizeHexColor,
    normalizeWebinarRecord,
    prepareWebinarPayload,
    sanitizeReceiptToken,
} from './webinar-client';

const ROOM_UUID = '11111111-1111-4111-8111-111111111111';

describe('webinar-client helpers', () => {
    it('prevents empty meetingId 400 submissions with an immediate clear error', () => {
        expect(() => prepareWebinarPayload({ ...EMPTY_WEBINAR, title: 'Demo Webinar' }))
            .toThrow(/Select a webinar room or create one/i);
    });

    it('cleans trailing select newlines, strips leftover select options on text fields, and drops blank speaker userId', () => {
        const prepared = prepareWebinarPayload({
            meetingId: ROOM_UUID,
            title: '  Quantum Security Deep Dive  ',
            description: '  Overview of ML-KEM sessions. ',
            registrationLimit: 250,
            published: true,
            customFields: [
                { id: 'field_1', label: 'Track', type: 'select', required: true, options: ['Engineering', '', '   ', 'Security'] },
                { id: 'field_2', label: 'Company', type: 'text', required: false, options: ['', 'old'] },
            ],
            branding: {
                logoUrl: '/assets/logo.png',
                backgroundUrl: '',
                introVideoUrl: 'https://cdn.example.com/intro.mp4',
                accent: '#067',
            },
            speakers: [
                { name: '  Dr. Nair  ', role: 'speaker', userId: '' },
                { name: '', role: 'speaker', userId: '' },
            ],
        });

        expect(prepared.title).toBe('Quantum Security Deep Dive');
        expect(prepared.customFields[0].options).toEqual(['Engineering', 'Security']);
        expect(prepared.customFields[1]).not.toHaveProperty('options');
        expect(prepared.branding.accent).toBe('#006677');
        expect(prepared.speakers).toEqual([{ name: 'Dr. Nair', role: 'speaker' }]);
    });

    it('rejects empty select choice lists and unsafe URLs before hitting the API', () => {
        expect(() => prepareWebinarPayload({
            ...EMPTY_WEBINAR,
            meetingId: ROOM_UUID,
            title: 'Keynote',
            customFields: [{ id: 'f1', label: 'Department', type: 'select', required: true, options: ['  ', ''] }],
        })).toThrow(/Add at least one non-empty choice/i);

        expect(isValidClientMediaUrl('javascript:alert(1)')).toBe(false);
        expect(isValidClientMediaUrl('https://user:pass@host/img.png')).toBe(false);
        expect(isValidClientMediaUrl('//evil.example/img.png')).toBe(false);
        expect(isValidClientMediaUrl('https://assets.example.com/banner.webp')).toBe(true);
        expect(isValidClientMediaUrl('/assets/banner.webp')).toBe(true);
    });

    it('generates collision-free field IDs even when added rapidly in the same millisecond', () => {
        const ids = new Set<string>();
        const fields: Array<{ id: string }> = [];
        for (let i = 0; i < 12; i++) {
            const id = nextCustomFieldId(fields);
            expect(id).toMatch(/^[a-z][a-z0-9_]{0,30}$/);
            expect(ids.has(id)).toBe(false);
            ids.add(id);
            fields.push({ id });
        }
    });

    it('normalizes legacy null/partial branding rows and validates 43-char status receipts', () => {
        const normalized = normalizeWebinarRecord({
            meetingId: ROOM_UUID,
            title: 'Briefing',
            branding: { logoUrl: '', backgroundUrl: '', introVideoUrl: '', accent: '' },
            speakers: [{ name: 'Host', role: 'moderator' }],
        });
        expect(normalized.branding.accent).toBe('#006d77');
        expect(normalizeHexColor('#ABC')).toBe('#aabbcc');

        const validReceipt = 'A'.repeat(43);
        expect(sanitizeReceiptToken(`  ${validReceipt}  `)).toBe(validReceipt);
        expect(sanitizeReceiptToken('corrupted-short')).toBeNull();
        expect(sanitizeReceiptToken(null)).toBeNull();
    });
});
