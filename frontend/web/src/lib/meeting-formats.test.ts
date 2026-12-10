import { expect, it } from 'vitest';
import { MEETING_FORMATS, MEETING_FORMAT_ORDER, MEETING_FORMAT_SPECS, roomFormat } from './meeting-formats';

it('keeps each format distinct and recognises legacy staged meetings', () => {
    expect(roomFormat({ meetingKind: 'webinar', webinar: true })).toBe('webinar');
    expect(roomFormat({ webinar: true })).toBe('town_hall');
    expect(roomFormat({ meetingKind: 'team' })).toBe('team');
    expect(roomFormat({ meetingKind: 'instant' })).toBe('instant');
    expect(MEETING_FORMATS.instant.layout).toBe('auto');
    expect(roomFormat()).toBe('conference');
    expect(MEETING_FORMATS.conference.actions).toContain('breakouts');
    expect(MEETING_FORMATS.team.actions).toContain('notes');
    expect(MEETING_FORMATS.webinar.actions).toContain('polls');
    expect(MEETING_FORMATS.town_hall.actions).toContain('host');
    expect(MEETING_FORMAT_ORDER).toEqual(['instant', 'team', 'conference', 'town_hall', 'webinar']);
    expect(MEETING_FORMAT_SPECS.instant.deliveryEngine).toContain('P2P');
    expect(MEETING_FORMAT_SPECS.town_hall.deliveryEngine).toContain('HLS');
    expect(MEETING_FORMAT_SPECS.webinar.whoSpeaks).toContain('panelists');
});
