import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import ParticipantsPanel from './ParticipantsPanel';

describe('ParticipantsPanel private conversation actions', () => {
    it('lets a host or co-host start a private conversation with any other participant', () => {
        const markup = renderToStaticMarkup(createElement(ParticipantsPanel, {
            peers: new Map([
                ['host-peer', { peerId: 'host-peer', displayName: 'Host', role: 'host' }],
                ['cohost-peer', { peerId: 'cohost-peer', displayName: 'Co-host', role: 'co-host' }],
                ['guest-peer', { peerId: 'guest-peer', displayName: 'Guest', role: 'guest' }],
            ]),
            displayName: 'Me',
            myPeerId: 'self',
            myRole: 'co-host',
            canStartPrivateConversation: true,
            privateConversationLimitLabel: '30 min',
            onStartPrivateConversation: () => {},
            onClose: () => {},
        }));

        expect(markup.match(/Talk privately · 30 min/g)).toHaveLength(3);
        expect(markup).toContain('Host</span>');
        expect(markup).toContain('Co-host</span>');
        expect(markup).toContain('Guest</span>');
    });

    it('displays Member tags and provides host controls when canManage is true', () => {
        const markup = renderToStaticMarkup(createElement(ParticipantsPanel, {
            peers: new Map([
                ['member-peer', { peerId: 'member-peer', displayName: 'Alice Member', role: 'member', audioMuted: false }],
                ['guest-peer', { peerId: 'guest-peer', displayName: 'Bob Guest', role: 'guest', audioMuted: false }],
            ]),
            displayName: 'Host User',
            myPeerId: 'host-self',
            myRole: 'host',
            canManage: true,
            onClose: () => {},
        }));

        expect(markup).toContain('Member</span>');
        expect(markup).toContain('Guest</span>');
        expect(markup).toContain('Mute participant');
        expect(markup).toContain('Make co-host');
        expect(markup).toContain('Remove from meeting');
    });
});


describe('ParticipantsPanel host transfer eligibility', () => {
    const peers = new Map([
        ['member', { peerId: 'member', displayName: 'Alice', role: 'member', userId: 'user-a' }],
        ['cohost', { peerId: 'cohost', displayName: 'Blair', role: 'co-host', userId: 'user-b' }],
        ['guest', { peerId: 'guest', displayName: 'Casey', role: 'guest', userId: 'user-c' }],
        ['unsigned', { peerId: 'unsigned', displayName: 'Drew', role: 'member', userId: null }],
        ['guest-flag', { peerId: 'guest-flag', displayName: 'Ellis', role: 'member', userId: 'user-e', isGuest: true }],
        ['host', { peerId: 'host', displayName: 'Other host', role: 'host', userId: 'user-h' }],
        ['self', { peerId: 'self', displayName: 'Duplicate self', role: 'member', userId: 'user-self' }],
    ]);

    const render = (myRole = 'host', canManage = true, onTransferHost: (() => Promise<void>) | undefined = async () => {}) => renderToStaticMarkup(createElement(ParticipantsPanel, {
        peers, displayName: 'Me', myPeerId: 'self', myRole, canManage, onTransferHost, onClose: () => {},
    }));

    it('offers host transfer only for signed-in remote members and co-hosts', () => {
        const markup = render();
        expect(markup.match(/class="participant-action participant-transfer-action"/g)).toHaveLength(2);
        expect(markup).toContain('aria-label="Make Alice host"');
        expect(markup).toContain('aria-label="Make Blair host"');
        for (const name of ['Casey', 'Drew', 'Ellis', 'Other host', 'Duplicate self', 'Me (You)']) {
            expect(markup).not.toContain(`aria-label="Make ${name} host"`);
        }
    });

    it.each(['co-host', 'member', 'guest'])('hides transfer from a %s', role => {
        expect(render(role)).not.toContain('participant-transfer-action');
    });

    it('hides transfer when moderation is unavailable', () => {
        expect(render('host', false)).not.toContain('participant-transfer-action');
    });

    it('hides transfer when no callback is provided', () => {
        const markup = renderToStaticMarkup(createElement(ParticipantsPanel, {
            peers, displayName: 'Me', myRole: 'host', canManage: true, onClose: () => {},
        }));
        expect(markup).not.toContain('participant-transfer-action');
    });
});

describe('ParticipantsPanel moderation boundaries', () => {
    it('lets co-hosts mute and remove members, but not other co-hosts', () => {
        const peers = new Map([
            ['cohost', { peerId: 'cohost', displayName: 'Blair', role: 'co-host', audioMuted: false }],
            ['member', { peerId: 'member', displayName: 'Alice', role: 'member', audioMuted: false }],
        ]);
        const markup = renderToStaticMarkup(createElement(ParticipantsPanel, {
            peers, displayName: 'Me', myRole: 'co-host', canManage: true, onSpotlight: () => {}, onClose: () => {},
        }));
        expect(markup).toContain('aria-label="Mute Alice"');
        expect(markup).toContain('aria-label="Remove Alice"');
        expect(markup).not.toContain('aria-label="Mute Blair"');
        expect(markup).not.toContain('aria-label="Remove Blair"');
        expect(markup).toContain('aria-label="Spotlight Blair for everyone"');
    });

    it('explains the co-host limit while keeping demotion available', () => {
        const peers = new Map(Array.from({ length: 5 }, (_, index) => [String(index), { peerId: String(index), displayName: `Co-host ${index}`, role: 'co-host' }]));
        peers.set('member', { peerId: 'member', displayName: 'Alice', role: 'member' });
        const markup = renderToStaticMarkup(createElement(ParticipantsPanel, {
            peers, displayName: 'Me', myRole: 'host', canManage: true, onClose: () => {},
        }));
        expect(markup).toContain('disabled="" aria-describedby="participants-cohost-limit" title="Make co-host"');
        expect(markup).toContain('title="Remove co-host">Remove co-host</button>');
        expect(markup).toContain('All five co-host seats are in use.');
    });

    it('renders EXT badges for external participants and a Teams-style invited list for unjoined invitees', () => {
        const peers = new Map([
            ['joined-ext', { peerId: 'joined-ext', displayName: 'Partner Lead', userId: 'u-joined', role: 'member', isExternal: true }],
        ]);
        const markup = renderToStaticMarkup(createElement(ParticipantsPanel, {
            peers,
            displayName: 'Host',
            myPeerId: 'self',
            myRole: 'host',
            canManage: true,
            initialInvitations: [
                { id: 'inv-joined', userId: 'u-joined', displayName: 'Partner Lead', email: 'lead@partner.io', assignedRole: 'participant', isExternal: true, status: 'accepted' },
                { id: 'inv-pending', userId: null, displayName: 'vendor@external.com', email: 'vendor@external.com', assignedRole: 'participant', isExternal: true, status: 'pending' },
                { id: 'inv-accepted', userId: 'u-acc', displayName: 'Priya Org', email: 'priya@org.com', assignedRole: 'co-host', isExternal: false, status: 'accepted' },
                { id: 'inv-declined', userId: 'u-dec', displayName: 'Rohan', email: 'rohan@org.com', assignedRole: 'participant', isExternal: false, status: 'declined' },
            ],
            onOpenInvite: () => {},
            onClose: () => {},
        }));

        expect(markup).toContain('qsvc-ext-badge');
        expect(markup).toContain('EXT</span>');
        expect(markup).toContain('Others invited');
        expect(markup).toContain('Invited · Awaiting response');
        expect(markup).toContain('Accepted · Not joined');
        expect(markup).toContain('Declined');
        // Joined invitee should appear in "In the meeting" and NOT duplicated under "Others invited"
        expect(markup).not.toContain('lead@partner.io');
        expect(markup).toContain('vendor@external.com');
    });
});
