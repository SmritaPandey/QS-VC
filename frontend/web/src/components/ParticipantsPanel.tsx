import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { isOnStage } from '../lib/meeting-layout';
import { getToken } from '../lib/session';
import { signaling } from '../lib/signaling';
import AnimatedNumber from './AnimatedNumber';
import RemoveButton from './RemoveButton';
import '../styles/invite-recipients.css';

const MEETING_API = import.meta.env.VITE_MEETING_URL || import.meta.env.VITE_API_URL || '';

export interface RosterInvitation {
    id: string;
    userId: string | null;
    displayName: string;
    email: string;
    assignedRole: string;
    isExternal?: boolean;
    inviteType?: string;
    status: 'pending' | 'accepted' | 'declined' | 'revoked';
    createdAt?: string;
}

interface PeerData {
    peerId: string;
    displayName: string;
    userId?: string | null;
    isGuest?: boolean;
    isExternal?: boolean;
    audioTrack?: MediaStreamTrack;
    videoTrack?: MediaStreamTrack;
    role?: string;
    audioMuted?: boolean;
    videoOff?: boolean;
    handRaised?: boolean;
    presenting?: boolean;
    onStage?: boolean;
}

interface Props {
    peers: Map<string, PeerData>;
    displayName: string;
    myPeerId?: string;
    myRole?: string;
    myIsExternal?: boolean;
    myOnStage?: boolean;
    audioMuted?: boolean;
    videoOff?: boolean;
    handRaised?: boolean;
    presenting?: boolean;
    speaking?: Set<string>;
    webinar?: boolean;
    spotlightId?: string | null;
    canManage?: boolean;
    meetingCode?: string;
    rosterToken?: string;
    refreshTick?: number;
    initialInvitations?: RosterInvitation[];
    onOpenInvite?: () => void;
    onSpotlight?: (peerId: string | null) => void;
    onToggleStage?: (peerId: string, onStage: boolean) => void;
    onTransferHost?: (peerId: string) => Promise<void>;
    canStartPrivateConversation?: boolean;
    privateConversationLimitLabel?: string;
    privateConversationPeerId?: string | null;
    privateConversationStatus?: 'idle' | 'outgoing' | 'active';
    onStartPrivateConversation?: (peerId: string) => void;
    onClose: () => void;
}

type Row = {
    peerId: string;
    displayName: string;
    isLocal: boolean;
    userId?: string | null;
    isGuest?: boolean;
    isExternal?: boolean;
    role?: string;
    micOn: boolean;
    camOn: boolean;
    handRaised: boolean;
    presenting: boolean;
    onStage?: boolean;
};

const INVITE_STATUS_ORDER: Record<string, number> = { accepted: 0, pending: 1, declined: 2, revoked: 3 };

function inviteStatusCopy(status: RosterInvitation['status']): string {
    if (status === 'accepted') return 'Accepted · Not joined';
    if (status === 'declined') return 'Declined';
    if (status === 'revoked') return 'Revoked';
    return 'Invited · Awaiting response';
}

export default function ParticipantsPanel({
    peers,
    displayName,
    myPeerId = 'self',
    myRole = 'member',
    myIsExternal = false,
    myOnStage = false,
    audioMuted = false,
    videoOff = false,
    handRaised = false,
    presenting = false,
    speaking = new Set(),
    webinar = false,
    spotlightId = null,
    canManage = false,
    meetingCode,
    rosterToken,
    refreshTick = 0,
    initialInvitations,
    onOpenInvite,
    onSpotlight,
    onToggleStage,
    onTransferHost,
    canStartPrivateConversation = false,
    privateConversationLimitLabel = '2 min',
    privateConversationPeerId = null,
    privateConversationStatus = 'idle',
    onStartPrivateConversation,
    onClose,
}: Props) {
    const [searchQuery, setSearchQuery] = useState('');
    const [transferringPeerId, setTransferringPeerId] = useState<string | null>(null);
    const [actionError, setActionError] = useState('');
    const [invitations, setInvitations] = useState<RosterInvitation[]>(() => initialInvitations || []);
    const [inviteNotice, setInviteNotice] = useState('');
    const [resendingInviteId, setResendingInviteId] = useState<string | null>(null);
    const [removingInviteId, setRemovingInviteId] = useState<string | null>(null);
    const closeRef = useRef<HTMLButtonElement>(null);
    useEffect(() => { closeRef.current?.focus(); }, []);
    const transferInFlight = useRef(false);

    const loadInvitations = useCallback(async () => {
        if (!meetingCode) return;
        const token = getToken();
        if (!token && !rosterToken) return;
        try {
            const headers: Record<string, string> = {};
            if (token) headers.Authorization = `Bearer ${token}`;
            if (rosterToken) headers['x-qsvc-roster-token'] = rosterToken;
            const res = await fetch(`${MEETING_API}/api/meetings/${encodeURIComponent(meetingCode)}/invitations`, { headers });
            if (!res.ok) return;
            const data = await res.json();
            if (Array.isArray(data.invitations)) {
                setInvitations(data.invitations);
            }
        } catch {
            // Non-blocking: live participants stay responsive even if invite status endpoint is unreachable.
        }
    }, [meetingCode, rosterToken]);

    useEffect(() => {
        if (!meetingCode) return;
        void loadInvitations();
        const offNew = signaling.on('newPeer', () => { void loadInvitations(); });
        const offLeft = signaling.on('peerLeft', () => { void loadInvitations(); });
        const timer = typeof window !== 'undefined' ? window.setInterval(() => { void loadInvitations(); }, 20000) : undefined;
        return () => {
            offNew();
            offLeft();
            if (timer !== undefined) window.clearInterval(timer);
        };
    }, [meetingCode, refreshTick, loadInvitations]);

    const all: Row[] = [
        { peerId: myPeerId, displayName: `${displayName} (You)`, isLocal: true, isExternal: myIsExternal, role: myRole, micOn: !audioMuted, camOn: !videoOff, handRaised, presenting, onStage: myOnStage },
        ...Array.from(peers.values()).map(p => ({
            peerId: p.peerId,
            displayName: p.displayName,
            isLocal: false,
            userId: p.userId,
            isGuest: p.isGuest,
            isExternal: p.isExternal,
            role: p.role,
            onStage: p.onStage,
            micOn: p.audioMuted !== undefined ? !p.audioMuted : !!p.audioTrack,
            camOn: p.videoOff !== undefined ? !p.videoOff && !!p.videoTrack : !!p.videoTrack,
            handRaised: !!p.handRaised,
            presenting: !!p.presenting,
        })),
    ];
    // Presenters and people speaking float to the top; raised hands next (as in Google Meet).
    const rank = (p: Row) => (p.presenting ? 0 : speaking.has(p.peerId) ? 1 : p.handRaised ? 2 : p.isLocal ? 3 : 4);
    const query = searchQuery.trim().toLowerCase();
    const filtered = (query ? all.filter(p => p.displayName.toLowerCase().includes(query)) : all)
        .sort((a, b) => rank(a) - rank(b));
    const groups: Array<[string, Row[]]> = webinar
        ? [['On stage', filtered.filter(p => isOnStage(p))], ['Audience', filtered.filter(p => !isOnStage(p))]]
        : [['In the meeting', filtered]];

    const activeUserIds = new Set(all.map(p => p.userId).filter((id): id is string => Boolean(id)));
    const activeNames = new Set(all.map(p => p.displayName.replace(/\s*\(You\)$/, '').trim().toLowerCase()));
    const notJoinedInvitations = invitations
        .filter(inv => {
            if (inv.status === 'revoked') return false;
            if (inv.userId && activeUserIds.has(inv.userId)) return false;
            if (!inv.userId && inv.displayName && activeNames.has(inv.displayName.trim().toLowerCase())) return false;
            return true;
        })
        .sort((a, b) => (INVITE_STATUS_ORDER[a.status] ?? 9) - (INVITE_STATUS_ORDER[b.status] ?? 9));

    const filteredNotJoined = query
        ? notJoinedInvitations.filter(inv =>
            inv.displayName.toLowerCase().includes(query) ||
            (inv.email && inv.email.toLowerCase().includes(query))
        )
        : notJoinedInvitations;

    const coHostLimitReached = all.filter(p => p.role === 'co-host').length >= 5;

    const handleMutePeer = async (peerId: string) => {
        setActionError('');
        try {
            await signaling.request('hostMutePeer', { targetPeerId: peerId, kind: 'audio' });
        } catch {
            setActionError('Could not mute the participant. Try again.');
        }
    };

    const handleKickPeer = async (peerId: string, name: string) => {
        if (typeof window !== 'undefined' && !window.confirm(`Remove ${name} from this meeting?`)) return;
        setActionError('');
        try {
            await signaling.request('kickPeer', { targetPeerId: peerId });
        } catch {
            setActionError('Could not remove the participant. Try again.');
        }
    };

    const handleChangeRole = async (peerId: string, newRole: string) => {
        setActionError('');
        try {
            await signaling.request('changeRole', { targetPeerId: peerId, newRole });
        } catch {
            setActionError('Could not change the participant’s role. Try again.');
        }
    };

    const handleTransferHost = async (p: Row) => {
        if (transferInFlight.current || !onTransferHost) return;
        if (!window.confirm(`Make ${p.displayName} the host? They will receive host controls and you will no longer be the host. The meeting organiser will stay the same.`)) return;
        transferInFlight.current = true;
        setTransferringPeerId(p.peerId);
        setActionError('');
        try {
            await onTransferHost(p.peerId);
        } catch (error) {
            setActionError(error instanceof Error && error.message ? error.message : 'Could not transfer host controls. Please try again.');
        } finally {
            transferInFlight.current = false;
            setTransferringPeerId(null);
        }
    };

    const handleResendInvite = async (inv: RosterInvitation) => {
        const token = getToken();
        if (!token || !meetingCode || resendingInviteId) return;
        setResendingInviteId(inv.id);
        setInviteNotice('');
        setActionError('');
        try {
            const res = await fetch(`${MEETING_API}/api/meetings/${encodeURIComponent(meetingCode)}/invitations/${encodeURIComponent(inv.id)}/resend`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}` },
            });
            if (!res.ok) throw new Error('Resend failed');
            const data = await res.json();
            setInviteNotice(
                data.emailStatus === 'sent'
                    ? `Reminder email sent to ${inv.email}.`
                    : data.emailStatus === 'disabled'
                        ? `SMTP is disabled on the server; share the meeting link with ${inv.email}.`
                        : `Could not deliver email to ${inv.email}.`
            );
        } catch {
            setActionError(`Could not resend invitation to ${inv.email}.`);
        } finally {
            setResendingInviteId(null);
        }
    };

    const handleRemoveInvite = async (inv: RosterInvitation) => {
        const token = getToken();
        if (!token || !meetingCode || removingInviteId) return;
        if (typeof window !== 'undefined' && !window.confirm(`Remove invitation for ${inv.email || inv.displayName}?`)) return;
        setRemovingInviteId(inv.id);
        setActionError('');
        try {
            const res = await fetch(`${MEETING_API}/api/meetings/${encodeURIComponent(meetingCode)}/invitations/${encodeURIComponent(inv.id)}`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${token}` },
            });
            if (!res.ok) throw new Error('Remove failed');
            setInvitations(prev => prev.filter(item => item.id !== inv.id));
        } catch {
            setActionError(`Could not remove invitation for ${inv.email || inv.displayName}.`);
        } finally {
            setRemovingInviteId(null);
        }
    };

    const row = (p: Row) => {
        const isSpeaking = speaking.has(p.peerId) && p.micOn;
        const manageable = canManage && !p.isLocal && p.role !== 'host';
        const canMuteOrRemove = manageable && (myRole === 'host' || p.role !== 'co-host');
        const promotionBlocked = p.role !== 'co-host' && coHostLimitReached;
        const canTransferHost = manageable && myRole === 'host' && p.peerId !== myPeerId && !!p.userId && !p.isGuest && p.role !== 'guest' && !!onTransferHost;
        const isPrivateConversationPeer = privateConversationPeerId === p.peerId;
        const canMuteBtn = canMuteOrRemove && p.micOn;
        const canStageBtn = manageable && webinar && onToggleStage && p.role !== 'co-host';
        const canPrivateBtn = canStartPrivateConversation && !p.isLocal && onStartPrivateConversation;
        const canSpotlightBtn = manageable && onSpotlight && (!webinar || isOnStage(p));
        const canCoHostBtn = manageable && myRole === 'host';
        const hasActions = Boolean(canMuteBtn || canStageBtn || canPrivateBtn || canSpotlightBtn || canCoHostBtn || canTransferHost || canMuteOrRemove);
        return <div key={p.peerId} className="participant-item" data-speaking={isSpeaking || undefined}>
            <div className="participant-avatar" data-speaking={isSpeaking || undefined}>{p.displayName[0]?.toUpperCase() || '?'}</div>
            <div className="participant-info">
                <span className="participant-name">{p.displayName}</span>
                <span className="participant-tags">
                    {p.role === 'host' && <span className="participant-role">Host</span>}
                    {p.role === 'co-host' && <span className="participant-role">Co-host</span>}
                    {p.role === 'guest' && <span className="participant-role host-guest-label">Guest</span>}
                    {(!p.role || p.role === 'member') && !p.isLocal && <span className="participant-role host-member-label">Member</span>}
                    {p.isExternal && <span className="qsvc-ext-badge" title="External participant outside your organisation">EXT</span>}
                    {p.presenting && <span className="participant-tag participant-tag--present">Presenting</span>}
                    {spotlightId === p.peerId && <span className="participant-tag">Spotlight</span>}
                    {isSpeaking && <span className="participant-tag participant-tag--speaking">Speaking</span>}
                </span>
            </div>
            <div className="participant-status">
                {p.handRaised && <span className="status-icon mi mi-sm is-hand" title="Hand raised">front_hand</span>}
                {p.presenting && <span className="status-icon mi mi-sm" title="Presenting">present_to_all</span>}
                {isSpeaking ? <span className="qsvc-speaking" data-speaking="true" style={{ '--voice-level': '0.8' } as CSSProperties} role="img" aria-label="Speaking"><i /><i /><i /></span>
                    : <span className={`status-icon mi mi-sm ${p.micOn ? '' : 'is-off'}`} title={p.micOn ? 'Microphone on' : 'Microphone off'}>{p.micOn ? 'mic' : 'mic_off'}</span>}
                <span className={`status-icon mi mi-sm ${p.camOn ? '' : 'is-off'}`} title={p.camOn ? 'Camera on' : 'Camera off'}>{p.camOn ? 'videocam' : 'videocam_off'}</span>
            </div>
            {hasActions && (
                <div className="participant-actions">
                    {canMuteBtn && (
                        <button type="button" className="participant-icon-action" aria-label={`Mute ${p.displayName}`} title="Mute participant" onClick={() => void handleMutePeer(p.peerId)}>
                            <span className="mi mi-sm" aria-hidden="true">mic_off</span>
                        </button>
                    )}
                    {canStageBtn && <button type="button" className="participant-action" onClick={() => onToggleStage!(p.peerId, !p.onStage)}>{p.onStage ? 'Move to audience' : 'Invite to stage'}</button>}
                    {canPrivateBtn && <button type="button" className="participant-action participant-private-action" disabled={privateConversationStatus !== 'idle'} onClick={() => onStartPrivateConversation!(p.peerId)}>
                        {privateConversationStatus === 'active' && isPrivateConversationPeer ? 'In conversation' : privateConversationStatus === 'outgoing' && isPrivateConversationPeer ? 'Invite sent' : `Talk privately · ${privateConversationLimitLabel}`}
                    </button>}
                    {canSpotlightBtn && <button type="button" className="participant-icon-action" aria-label={spotlightId === p.peerId ? `Remove spotlight from ${p.displayName}` : `Spotlight ${p.displayName} for everyone`} title={spotlightId === p.peerId ? 'Remove spotlight' : 'Spotlight for everyone'} aria-pressed={spotlightId === p.peerId} onClick={() => onSpotlight!(spotlightId === p.peerId ? null : p.peerId)}><span className="mi mi-sm" aria-hidden="true">star</span></button>}
                    {canCoHostBtn && (
                        <button type="button" className="participant-action" disabled={promotionBlocked} aria-describedby={promotionBlocked ? 'participants-cohost-limit' : undefined} title={p.role === 'co-host' ? 'Remove co-host' : 'Make co-host'} onClick={() => void handleChangeRole(p.peerId, p.role === 'co-host' ? 'member' : 'co-host')}>
                            {p.role === 'co-host' ? 'Remove co-host' : 'Make co-host'}
                        </button>
                    )}
                    {canTransferHost && <button type="button" className="participant-action participant-transfer-action" aria-label={`Make ${p.displayName} host`} disabled={transferringPeerId !== null} onClick={() => void handleTransferHost(p)}>
                        {transferringPeerId === p.peerId ? 'Transferring…' : 'Make host'}
                    </button>}
                    {canMuteOrRemove && (
                        <button type="button" className="participant-icon-action host-danger" aria-label={`Remove ${p.displayName}`} title="Remove from meeting" onClick={() => void handleKickPeer(p.peerId, p.displayName)}>
                            <span className="mi mi-sm" aria-hidden="true">person_remove</span>
                        </button>
                    )}
                </div>
            )}
        </div>;
    };

    return (
        <aside id="meeting-participants-panel" className="side-panel participants-panel" aria-labelledby="meeting-participants-heading"
            onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
            <div className="panel-header">
                <h3 id="meeting-participants-heading">{webinar ? 'People' : 'Participants'} (<AnimatedNumber value={all.length} />)</h3>
                <div className="panel-header-actions">
                    {onOpenInvite && (
                        <button type="button" className="participants-invite-trigger" onClick={onOpenInvite}>
                            <span className="mi mi-sm" aria-hidden="true">person_add</span>
                            Invite
                        </button>
                    )}
                    <button type="button" ref={closeRef} className="panel-close" aria-label="Close participants" onClick={onClose}>
                        <span className="mi mi-sm" aria-hidden="true">close</span>
                    </button>
                </div>
            </div>

            <div className="participants-search">
                <input
                    type="text"
                    aria-label="Search participants" placeholder="Search participants…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="participants-search-input"
                />
            </div>

            {actionError && <p className="participant-transfer-error" role="alert">{actionError}</p>}
            {inviteNotice && <p className="participants-empty" role="status">{inviteNotice}</p>}
            {canManage && myRole === 'host' && coHostLimitReached && <p id="participants-cohost-limit" className="participants-empty">All five co-host seats are in use. Remove a co-host before promoting someone else.</p>}
            <p className="sr-only" role="status">{transferringPeerId ? 'Transferring host controls. Please wait.' : ''}</p>
            <div className="participants-list">
                {query && filtered.length === 0 && filteredNotJoined.length === 0 && (
                    <p className="participants-empty" role="status">No participants match your search.</p>
                )}
                {(!query || filtered.length > 0) && groups.map(([title, rows]) => <section key={title} aria-label={title}>
                    {(webinar || notJoinedInvitations.length > 0) && <h4 className="participants-group">{title} · <AnimatedNumber value={rows.length} /></h4>}
                    {rows.length ? rows.map(row) : webinar && <p className="participants-empty">{query ? 'No matches in this group.' : title === 'Audience' ? 'No one in the audience yet.' : 'No one on stage.'}</p>}
                </section>)}

                {filteredNotJoined.length > 0 && (
                    <section className="participants-invited-section" aria-label="Invited but not yet in the meeting">
                        <h4 className="participants-group">
                            Others invited · <AnimatedNumber value={filteredNotJoined.length} />
                        </h4>
                        {filteredNotJoined.map(inv => {
                            const isExternal = Boolean(inv.isExternal || inv.inviteType === 'external');
                            const showEmailLine = inv.email && inv.displayName.toLowerCase() !== inv.email.toLowerCase();
                            return (
                                <div key={inv.id} className="participant-item participant-item--invited">
                                    <div className="participant-avatar participant-avatar--invited">
                                        {(inv.displayName || inv.email || '?')[0]?.toUpperCase()}
                                    </div>
                                    <div className="participant-info">
                                        <span className="participant-name">{inv.displayName || inv.email}</span>
                                        {showEmailLine && <span className="participant-invite-email">{inv.email}</span>}
                                        <span className="participant-tags">
                                            {isExternal && <span className="qsvc-ext-badge" title="External invitee outside your organisation">EXT</span>}
                                            <span className={`participant-invite-status participant-invite-status--${inv.status}`}>
                                                {inviteStatusCopy(inv.status)}
                                            </span>
                                            {inv.assignedRole === 'co-host' && <span className="participant-role">Co-host</span>}
                                        </span>
                                    </div>
                                    {canManage && getToken() && (
                                        <div className="participant-invite-actions">
                                            {inv.email && (
                                                <button
                                                    type="button"
                                                    className="participant-resend-btn"
                                                    disabled={resendingInviteId === inv.id}
                                                    aria-label={`Resend invitation email to ${inv.email}`}
                                                    onClick={() => void handleResendInvite(inv)}
                                                >
                                                    {resendingInviteId === inv.id ? 'Sending…' : 'Resend'}
                                                </button>
                                            )}
                                            <RemoveButton
                                                label={`Remove invitation for ${inv.email || inv.displayName}`}
                                                disabled={removingInviteId === inv.id}
                                                tooltipSide="start"
                                                onClick={() => void handleRemoveInvite(inv)}
                                            />
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </section>
                )}
            </div>
        </aside>
    );
}
