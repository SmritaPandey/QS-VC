import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import MeetingSetupDialog from './MeetingSetupDialog';

describe('MeetingSetupDialog', () => {
    it('offers an instant meeting alongside conferencing, team meeting, webinar, and town hall', () => {
        const html = renderToStaticMarkup(createElement(MeetingSetupDialog, {
            action: 'link', creating: false, onClose: () => {}, onCreate: () => {},
        }));
        expect(html).toContain('Instant meeting');
        expect(html).toContain('Conferencing');
        expect(html).toContain('Team meeting');
        expect(html).toContain('Town hall');
        expect(html).toContain('Webinar');
        expect(html.match(/type="radio"/g)).toHaveLength(5);
        expect(html).toContain('Invite participants (optional)');
        expect(html).toContain('In-org or external email');
        expect(html).toContain('Strict PQC E2EE');
        expect(html).toContain('Service-enabled (Standard encryption)');
        expect(html).toContain('Guests wait until you or a co-host admits them');
        expect(html).toContain('Create invitation link');
        expect(html).not.toContain('Start meeting</button>');
    });

    it('offers guests only instant and team meetings without email invite picker', () => {
        const html = renderToStaticMarkup(createElement(MeetingSetupDialog, {
            action: 'start', guest: true, creating: false, onClose: () => {}, onCreate: () => {},
        }));
        expect(html).toContain('Instant meeting');
        expect(html).toContain('Team meeting');
        expect(html.match(/type="radio"/g)).toHaveLength(2);
        expect(html).not.toContain('Invite participants (optional)');
    });

    it('uses the start action when the host chose Start now', () => {
        const html = renderToStaticMarkup(createElement(MeetingSetupDialog, {
            action: 'start', creating: false, onClose: () => {}, onCreate: () => {},
        }));
        expect(html).toContain('Start meeting</button>');
    });
});
