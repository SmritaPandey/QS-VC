import { meetingOrigin } from '../lib/meeting-origin';
import RemoveButton from './RemoveButton';
import { extractValidEmails, INVITE_EMAIL_REGEX } from './InviteRecipientsInput';
import { useState, useEffect, useRef, useCallback } from 'react';
import { getToken } from '../lib/session';
import '../styles/invite-modal.css';
import '../styles/invite-recipients.css';

export const AUTH_API = import.meta.env.VITE_AUTH_URL || '';
export const MEETING_API = import.meta.env.VITE_MEETING_URL || import.meta.env.VITE_API_URL || '';

interface Props {
    open: boolean;
    meetingCode: string;
    meetingTitle?: string;
    inviteToken?: string;
    onInvitationsChanged?: () => void;
    onClose: () => void;
}

type TabType = 'members' | 'guest' | 'copy';

interface RegisteredUser {
    id: string;
    email: string;
    displayName: string;
    avatarUrl?: string;
    role?: string;
}

interface ExistingInvitation {
    id: string;
    userId: string | null;
    displayName: string;
    email: string;
    avatarUrl?: string;
    assignedRole: string;
    isExternal?: boolean;
    inviteType?: string;
    status: 'pending' | 'accepted' | 'declined' | 'revoked';
    createdAt: string;
}

interface ExistingGuestToken {
    id: string;
    expiresAt: string;
    revokedAt: string | null;
    registrationLink?: boolean;
    maxUses: number;
    usageCount: number;
    createdAt: string;
}

export default function InviteModal({ open, meetingCode, meetingTitle, inviteToken, onInvitationsChanged, onClose }: Props) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const [activeTab, setActiveTab] = useState<TabType>('members');

    // Method A: Members & External Emails
    const [searchQuery, setSearchQuery] = useState('');
    const [searching, setSearching] = useState(false);
    const [searchResults, setSearchResults] = useState<RegisteredUser[]>([]);
    const [selectedUsers, setSelectedUsers] = useState<Map<string, RegisteredUser>>(new Map());
    const [selectedExternalEmails, setSelectedExternalEmails] = useState<string[]>([]);
    const [assignedRole, setAssignedRole] = useState<'participant' | 'co-host'>('participant');
    const [sendingInvite, setSendingInvite] = useState(false);
    const [resendingId, setResendingId] = useState<string | null>(null);
    const [memberMessage, setMemberMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
    const [invitations, setInvitations] = useState<ExistingInvitation[]>([]);
    const [loadingInvitations, setLoadingInvitations] = useState(false);

    // Method B: Guest Links
    const [expiresInHours, setExpiresInHours] = useState(24);
    const [maxUses, setMaxUses] = useState(100);
    const [generatingGuestToken, setGeneratingGuestToken] = useState(false);
    const [latestGuestLink, setLatestGuestLink] = useState<{ id: string; url: string } | null>(null);
    const latestGuestUrl = latestGuestLink?.url ?? '';
    const [removing, setRemoving] = useState(false);
    const [copiedGuestUrl, setCopiedGuestUrl] = useState(false);
    const [guestTokens, setGuestTokens] = useState<ExistingGuestToken[]>([]);
    const [loadingGuestTokens, setLoadingGuestTokens] = useState(false);
    const [guestMessage, setGuestMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);

    // Method C: Copy Meeting Link
    const origin = typeof window !== 'undefined' ? meetingOrigin() : 'https://qsvcmeeting.com';
    const standardLink = `${origin}/meeting/${encodeURIComponent(meetingCode)}/preview${inviteToken ? `?invite=${encodeURIComponent(inviteToken)}` : ''}`;
    const [copiedStandard, setCopiedStandard] = useState(false);

    useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog) return;
        if (open && !dialog.open) {
            dialog.showModal();
        } else if (!open && dialog.open) {
            dialog.close();
        }
    }, [open]);

    // Load existing invitations
    const loadInvitations = useCallback(async () => {
        const token = getToken();
        if (!token || !meetingCode) {
            setInvitations([]);
            return;
        }
        setLoadingInvitations(true);
        try {
            const res = await fetch(`${MEETING_API}/api/meetings/${encodeURIComponent(meetingCode)}/invitations`, {
                headers: { Authorization: `Bearer ${token}` },
            });
            if (res.ok) {
                const data = await res.json();
                setInvitations(data.invitations || []);
            } else {
                setInvitations([]);
            }
        } catch {
            setInvitations([]);
        } finally {
            setLoadingInvitations(false);
        }
    }, [meetingCode]);

    // Load existing guest tokens
    const loadGuestTokens = useCallback(async () => {
        const token = getToken();
        if (!token || !meetingCode) {
            setGuestTokens([]);
            return;
        }
        setLoadingGuestTokens(true);
        try {
            const res = await fetch(`${MEETING_API}/api/meetings/${encodeURIComponent(meetingCode)}/guest-tokens`, {
                headers: { Authorization: `Bearer ${token}` },
            });
            if (res.ok) {
                const data = await res.json();
                setGuestTokens(data.guestTokens || []);
            } else {
                setGuestTokens([]);
            }
        } catch {
            setGuestTokens([]);
        } finally {
            setLoadingGuestTokens(false);
        }
    }, [meetingCode]);

    useEffect(() => {
        if (!open) return;
        const token = getToken();
        if (!token) {
            setActiveTab('copy');
            return;
        }
        if (activeTab === 'members') void loadInvitations();
        else if (activeTab === 'guest') void loadGuestTokens();
    }, [open, activeTab, loadInvitations, loadGuestTokens]);

    // User search debounce
    useEffect(() => {
        const query = searchQuery.trim();
        if (query.length < 1) {
            setSearchResults([]);
            return;
        }
        const timer = setTimeout(async () => {
            const token = getToken();
            if (!token) return;
            setSearching(true);
            try {
                const res = await fetch(`${AUTH_API}/api/users/search?q=${encodeURIComponent(query)}`, {
                    headers: { Authorization: `Bearer ${token}` },
                });
                if (res.ok) {
                    const data = await res.json();
                    setSearchResults(data.users || []);
                }
            } catch { }
            finally { setSearching(false); }
        }, 300);
        return () => clearTimeout(timer);
    }, [searchQuery]);

    const toggleSelectUser = (user: RegisteredUser) => {
        setSelectedUsers(prev => {
            const next = new Map(prev);
            if (next.has(user.id)) next.delete(user.id);
            else next.set(user.id, user);
            return next;
        });
    };

    const addExternalEmailsFromText = (raw: string) => {
        const { valid, invalid } = extractValidEmails(raw);
        if (!valid.length && invalid.length) {
            setMemberMessage({ text: `Enter a valid email address (${invalid[0]}).`, type: 'error' });
            return false;
        }
        if (!valid.length) return false;
        const addedInternal: RegisteredUser[] = [];
        const addedExt: string[] = [];
        for (const email of valid) {
            const matchedOrg = searchResults.find(u => u.email.toLowerCase() === email);
            if (matchedOrg) addedInternal.push(matchedOrg);
            else addedExt.push(email);
        }
        if (addedInternal.length) {
            setSelectedUsers(prev => {
                const next = new Map(prev);
                for (const u of addedInternal) next.set(u.id, u);
                return next;
            });
        }
        if (addedExt.length) {
            setSelectedExternalEmails(prev => [...new Set([...prev, ...addedExt])]);
        }
        setSearchQuery(invalid.join(', '));
        setMemberMessage(invalid.length ? { text: `Could not add invalid address: ${invalid[0]}`, type: 'error' } : null);
        return true;
    };

    const removeExternalEmail = (email: string) => {
        setSelectedExternalEmails(prev => prev.filter(item => item !== email));
    };

    const handleSendInvitations = async () => {
        const token = getToken();
        if (!token) return;

        // Also stage any valid email still typed in the search box.
        let extraEmails: string[] = [];
        let extraUsers: string[] = [];
        const trimmed = searchQuery.trim();
        if (trimmed) {
            const { valid } = extractValidEmails(trimmed);
            for (const email of valid) {
                const matchedOrg = searchResults.find(u => u.email.toLowerCase() === email);
                if (matchedOrg && !selectedUsers.has(matchedOrg.id)) extraUsers.push(matchedOrg.id);
                else if (!matchedOrg && !selectedExternalEmails.includes(email)) extraEmails.push(email);
            }
        }

        const inviteeUserIds = [...new Set([...Array.from(selectedUsers.keys()), ...extraUsers])];
        const inviteeEmails = [...new Set([...selectedExternalEmails, ...extraEmails])];
        if (!inviteeUserIds.length && !inviteeEmails.length) return;

        setSendingInvite(true);
        setMemberMessage(null);
        try {
            const res = await fetch(`${MEETING_API}/api/meetings/${encodeURIComponent(meetingCode)}/invitations`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    inviteeUserIds,
                    inviteeEmails,
                    assignedRole,
                }),
            });
            if (res.ok) {
                const data = await res.json();
                const email = data.emailDelivery;
                const status = email?.sent ? ` SMTP email sent to ${email.sent}.` : '';
                const failures = email?.failed ? ` Email could not be sent for ${email.failed}; they can still join from your invitation.` : '';
                setMemberMessage({ text: `Sent ${data.created} invitation(s).${status}${failures}`, type: 'success' });
                setSelectedUsers(new Map());
                setSelectedExternalEmails([]);
                setSearchQuery('');
                setSearchResults([]);
                void loadInvitations();
                onInvitationsChanged?.();
            } else {
                const err = await res.json().catch(() => null);
                setMemberMessage({
                    text: res.status === 401 ? 'Sign in again to send invitations.' : (err?.error || 'Invitations could not be sent. Try again.'),
                    type: 'error',
                });
            }
        } catch {
            setMemberMessage({ text: 'Invitations could not be sent. Try again.', type: 'error' });
        } finally {
            setSendingInvite(false);
        }
    };

    const handleResendInvitation = async (invite: ExistingInvitation) => {
        const token = getToken();
        if (!token || resendingId) return;
        setResendingId(invite.id);
        setMemberMessage(null);
        try {
            const res = await fetch(`${MEETING_API}/api/meetings/${encodeURIComponent(meetingCode)}/invitations/${encodeURIComponent(invite.id)}/resend`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}` },
            });
            if (!res.ok) throw new Error('Resend failed');
            const data = await res.json();
            setMemberMessage({
                text: data.emailStatus === 'sent'
                    ? `Reminder email sent to ${invite.email}.`
                    : data.emailStatus === 'disabled'
                        ? `SMTP email is turned off in server configuration; copy the link for ${invite.email}.`
                        : `Could not deliver SMTP email to ${invite.email}.`,
                type: data.emailStatus === 'failed' ? 'error' : 'success',
            });
        } catch {
            setMemberMessage({ text: `Could not resend invitation to ${invite.email}.`, type: 'error' });
        } finally {
            setResendingId(null);
        }
    };

    const handleRemoveInvitation = async (inviteId: string) => {
        const token = getToken();
        if (!token || removing || !window.confirm('Permanently remove this meeting invitation?')) return;
        setRemoving(true);
        setMemberMessage(null);
        try {
            const res = await fetch(`${MEETING_API}/api/meetings/${encodeURIComponent(meetingCode)}/invitations/${encodeURIComponent(inviteId)}`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${token}` },
            });
            if (!res.ok) throw new Error('Removal failed');
            setInvitations(current => current.filter(invitation => invitation.id !== inviteId));
            setMemberMessage({ text: 'Meeting invitation removed.', type: 'success' });
            onInvitationsChanged?.();
        } catch {
            setMemberMessage({ text: 'Could not remove this invitation. Refresh and try again.', type: 'error' });
        } finally {
            setRemoving(false);
        }
    };

    const handleGenerateGuestToken = async () => {
        const token = getToken();
        if (!token) return;
        setGeneratingGuestToken(true);
        setGuestMessage(null);
        try {
            const res = await fetch(`${MEETING_API}/api/meetings/${encodeURIComponent(meetingCode)}/guest-tokens`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ expiresInHours, maxUses }),
            });
            if (res.ok) {
                const data = await res.json();
                setLatestGuestLink({ id: data.id, url: data.guestUrl });
                setGuestMessage({ text: 'Your guest link is ready to share.', type: 'success' });
                void loadGuestTokens();
            } else {
                setGuestMessage({ text: res.status === 401 ? 'Sign in again to create a guest link.' : 'The guest link could not be created. Try again.', type: 'error' });
            }
        } catch {
            setGuestMessage({ text: 'The guest link could not be created. Try again.', type: 'error' });
        } finally {
            setGeneratingGuestToken(false);
        }
    };

    const handleRemoveGuestLink = async (guestLink: ExistingGuestToken) => {
        const token = getToken();
        const revoke = guestLink.registrationLink === true;
        if (!token || removing || !window.confirm(revoke ? 'Revoke this webinar registration link?' : 'Permanently remove this guest link?')) return;
        setRemoving(true);
        setGuestMessage(null);
        try {
            const res = await fetch(`${MEETING_API}/api/meetings/${encodeURIComponent(meetingCode)}/guest-tokens/${encodeURIComponent(guestLink.id)}${revoke ? '' : '?remove=true'}`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${token}` },
            });
            if (!res.ok) throw new Error('Guest link update failed');
            setLatestGuestLink(current => current?.id === guestLink.id ? null : current);
            setGuestTokens(current => revoke
                ? current.map(link => link.id === guestLink.id ? { ...link, revokedAt: new Date().toISOString() } : link)
                : current.filter(link => link.id !== guestLink.id));
            setGuestMessage({ text: revoke ? 'Registration link revoked.' : 'Guest link removed.', type: 'success' });
        } catch {
            setGuestMessage({ text: 'Could not update this guest link. Refresh and try again.', type: 'error' });
        } finally {
            setRemoving(false);
        }
    };

    const copyText = async (text: string, onDone: () => void) => {
        try {
            await navigator.clipboard.writeText(text);
            onDone();
        } catch {
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            onDone();
        }
    };

    if (!open) return null;

    const closeDialog = () => {
        dialogRef.current?.close();
        onClose();
    };

    return (
        <dialog
            ref={dialogRef}
            className="invite-dialog"
            aria-labelledby="invite-modal-title"
            onCancel={(e) => { e.preventDefault(); closeDialog(); }}
        >
            <div className="invite-modal-content">
                <div className="invite-modal-header">
                    <div className="invite-title-row">
                        <span className="mi invite-header-icon" aria-hidden="true">person_add</span>
                        <div>
                            <h2 id="invite-modal-title" title={`Invite to ${meetingTitle || 'Meeting'}`}>Invite to {meetingTitle || 'Meeting'}</h2>
                            <p className="invite-code-pill">Code: <strong>{meetingCode}</strong></p>
                        </div>
                    </div>
                    <button type="button" className="invite-modal-close" aria-label="Close invite modal" onClick={closeDialog}>
                        <span className="mi" aria-hidden="true">close</span>
                    </button>
                </div>

                <div className="invite-tabs-bar" role="tablist" aria-label="Invitation methods"
                    onKeyDown={event => {
                        const tabs: TabType[] = ['members', 'guest', 'copy'];
                        const index = tabs.indexOf(activeTab);
                        const next = event.key === 'ArrowRight' ? tabs[(index + 1) % tabs.length]
                            : event.key === 'ArrowLeft' ? tabs[(index + tabs.length - 1) % tabs.length]
                                : event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[2] : null;
                        if (!next) return;
                        event.preventDefault();
                        setActiveTab(next);
                        document.getElementById(`invite-tab-${next}`)?.focus();
                    }}>
                    <button
                        type="button"
                        role="tab"
                        id="invite-tab-members"
                        aria-controls="invite-panel-members"
                        tabIndex={activeTab === 'members' ? 0 : -1}
                        aria-selected={activeTab === 'members'}
                        className={`invite-tab-btn ${activeTab === 'members' ? 'active' : ''}`}
                        onClick={() => setActiveTab('members')}
                    >
                        <span className="mi" aria-hidden="true">group</span>
                        Members
                    </button>
                    <button
                        type="button"
                        role="tab"
                        id="invite-tab-guest"
                        aria-controls="invite-panel-guest"
                        tabIndex={activeTab === 'guest' ? 0 : -1}
                        aria-selected={activeTab === 'guest'}
                        className={`invite-tab-btn ${activeTab === 'guest' ? 'active' : ''}`}
                        onClick={() => setActiveTab('guest')}
                    >
                        <span className="mi" aria-hidden="true">link</span>
                        Guest Link
                    </button>
                    <button
                        type="button"
                        role="tab"
                        id="invite-tab-copy"
                        aria-controls="invite-panel-copy"
                        tabIndex={activeTab === 'copy' ? 0 : -1}
                        aria-selected={activeTab === 'copy'}
                        className={`invite-tab-btn ${activeTab === 'copy' ? 'active' : ''}`}
                        onClick={() => setActiveTab('copy')}
                    >
                        <span className="mi" aria-hidden="true">content_copy</span>
                        Copy Meeting Link
                    </button>
                </div>

                {/* TAB 1: REGISTERED MEMBERS & EXTERNAL EMAILS */}
                {activeTab === 'members' && (() => {
                    const trimmedSearch = searchQuery.trim().toLowerCase();
                    const emailReady = Boolean(trimmedSearch && INVITE_EMAIL_REGEX.test(trimmedSearch));
                    const matchedInOrg = searchResults.some(u => u.email.toLowerCase() === trimmedSearch);
                    const alreadyStagedExternal = selectedExternalEmails.includes(trimmedSearch);
                    const showExternalAddRow = emailReady && !matchedInOrg && !alreadyStagedExternal;
                    const totalSelected = selectedUsers.size + selectedExternalEmails.length;
                    const pendingCount = invitations.filter(i => i.status === 'pending').length;
                    const acceptedCount = invitations.filter(i => i.status === 'accepted').length;
                    const declinedCount = invitations.filter(i => i.status === 'declined').length;

                    return (
                    <div className="invite-tab-panel" role="tabpanel" id="invite-panel-members" aria-labelledby="invite-tab-members">
                        <div className="member-search-bar">
                            <span className="mi" aria-hidden="true">search</span>
                            <input
                                type="text"
                                className="member-search-input"
                                aria-label="Search members by name or email"
                                placeholder="Search by name or email, or type external email…"
                                value={searchQuery}
                                onChange={e => {
                                    const val = e.target.value;
                                    if (val.includes(',') || val.includes(';')) addExternalEmailsFromText(val);
                                    else setSearchQuery(val);
                                }}
                                onKeyDown={e => {
                                    if (e.key === 'Enter' && searchQuery.trim()) {
                                        e.preventDefault();
                                        addExternalEmailsFromText(searchQuery);
                                    }
                                }}
                                autoFocus
                            />
                            {searching && <span className="mi spin-indicator" aria-hidden="true">sync</span>}
                            {showExternalAddRow && (
                                <button
                                    type="button"
                                    className="invite-recipients-add-btn"
                                    onClick={() => addExternalEmailsFromText(trimmedSearch)}
                                >
                                    + Add EXT
                                </button>
                            )}
                        </div>

                        {totalSelected > 0 && (
                            <div className="selected-chips-area">
                                <span className="selected-chips-label">Selected ({totalSelected}):</span>
                                <div className="selected-chips-list">
                                    {Array.from(selectedUsers.values()).map(u => (
                                        <span key={u.id} className="user-chip">
                                            {u.displayName}
                                            <button type="button" onClick={() => toggleSelectUser(u)} aria-label={`Remove ${u.displayName}`}>
                                                <span className="mi" aria-hidden="true">close</span>
                                            </button>
                                        </span>
                                    ))}
                                    {selectedExternalEmails.map(email => (
                                        <span key={email} className="user-chip user-chip--external">
                                            <span>{email}</span>
                                            <span className="qsvc-ext-badge" title="External participant">EXT</span>
                                            <button type="button" onClick={() => removeExternalEmail(email)} aria-label={`Remove ${email}`}>
                                                <span className="mi" aria-hidden="true">close</span>
                                            </button>
                                        </span>
                                    ))}
                                </div>
                                <div className="assign-role-row">
                                    <label htmlFor="assign-role-select">Role:</label>
                                    <select
                                        id="assign-role-select"
                                        value={assignedRole}
                                        onChange={e => setAssignedRole(e.target.value as any)}
                                        className="role-select"
                                    >
                                        <option value="participant">Participant (Standard attendee)</option>
                                        <option value="co-host">Co-host (Org accounts only)</option>
                                    </select>
                                    <button
                                        type="button"
                                        className="btn-send-invites"
                                        disabled={sendingInvite}
                                        onClick={handleSendInvitations}
                                    >
                                        <span className="mi" aria-hidden="true">send</span>
                                        {sendingInvite ? 'Sending…' : 'Send Invitation'}
                                    </button>
                                </div>
                            </div>
                        )}

                        {memberMessage && (
                            <div className={`invite-status-message ${memberMessage.type}`}>
                                <span className="mi" aria-hidden="true">{memberMessage.type === 'success' ? 'check_circle' : 'error'}</span>
                                {memberMessage.text}
                            </div>
                        )}

                        {showExternalAddRow && (
                            <button
                                type="button"
                                className="user-result-row invite-external-direct-row"
                                onClick={() => addExternalEmailsFromText(trimmedSearch)}
                            >
                                <div className="user-avatar-bubble">
                                    <span className="mi" aria-hidden="true">mail</span>
                                </div>
                                <div className="user-result-info">
                                    <span className="user-result-name">
                                        Invite {trimmedSearch} <span className="qsvc-ext-badge">EXT</span>
                                    </span>
                                    <span className="user-result-email">External email outside your organisation · sends SMTP invitation</span>
                                </div>
                                <span className="mi select-checkbox" aria-hidden="true">add_circle</span>
                            </button>
                        )}

                        {searchResults.length > 0 && (
                            <div className="search-results-list">
                                <h4 className="subheading">Matching Organisation Members</h4>
                                {searchResults.map(user => {
                                    const isSelected = selectedUsers.has(user.id);
                                    return (
                                        <button
                                            type="button"
                                            key={user.id}
                                            aria-pressed={isSelected}
                                            className={`user-result-row ${isSelected ? 'selected' : ''}`}
                                            onClick={() => toggleSelectUser(user)}
                                        >
                                            <div className="user-avatar-bubble">
                                                {user.displayName[0]?.toUpperCase() || '?'}
                                            </div>
                                            <div className="user-result-info">
                                                <span className="user-result-name">{user.displayName}</span>
                                                <span className="user-result-email">{user.email}</span>
                                            </div>
                                            <span className="mi select-checkbox" aria-hidden="true">
                                                {isSelected ? 'check_box' : 'check_box_outline_blank'}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                        )}

                        {searchQuery && !searching && searchResults.length === 0 && !showExternalAddRow && (
                            <p className="empty-search-note">No matching members in your organisation. Enter a full external email address (name@company.com) to invite someone outside.</p>
                        )}

                        <div className="existing-invitations-area">
                            <div className="invitations-heading-row">
                                <h4 className="subheading">Invited & Response Status ({invitations.length})</h4>
                                {invitations.length > 0 && (
                                    <span className="invitations-status-summary">
                                        {pendingCount} awaiting · {acceptedCount} accepted{declinedCount ? ` · ${declinedCount} declined` : ''}
                                    </span>
                                )}
                            </div>
                            {loadingInvitations ? (
                                <p className="loading-note">Loading invitations…</p>
                            ) : invitations.length === 0 ? (
                                <p className="empty-invitations-note">No invitations have been sent yet.</p>
                            ) : (
                                <div className="invitations-table-wrapper">
                                    <table className="invitations-table">
                                        <thead>
                                            <tr>
                                                <th>Invitee</th>
                                                <th>Role</th>
                                                <th>Response</th>
                                                <th>Action</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {invitations.map(inv => {
                                                const isExternal = Boolean(inv.isExternal || inv.inviteType === 'external');
                                                const statusLabel = inv.status === 'pending'
                                                    ? 'Invited · Awaiting'
                                                    : inv.status === 'accepted'
                                                        ? 'Accepted'
                                                        : inv.status === 'declined'
                                                            ? 'Declined'
                                                            : 'Revoked';
                                                return (
                                                <tr key={inv.id}>
                                                    <td>
                                                        <div className="inv-user-cell">
                                                            <span className="inv-name-row">
                                                                <strong>{inv.displayName}</strong>
                                                                {isExternal && <span className="qsvc-ext-badge" title="External participant outside your organisation">EXT</span>}
                                                            </span>
                                                            {inv.email && <small>{inv.email}</small>}
                                                        </div>
                                                    </td>
                                                    <td><span className="role-tag">{inv.assignedRole}</span></td>
                                                    <td>
                                                        <span className={`status-pill ${inv.status}`}>
                                                            {statusLabel}
                                                        </span>
                                                    </td>
                                                    <td>
                                                        <div className="inv-row-actions">
                                                            {inv.status !== 'revoked' && inv.email && (
                                                                <button
                                                                    type="button"
                                                                    className="btn-resend-invite"
                                                                    disabled={resendingId === inv.id}
                                                                    aria-label={`Resend invitation email to ${inv.email}`}
                                                                    onClick={() => void handleResendInvitation(inv)}
                                                                >
                                                                    {resendingId === inv.id ? 'Sending…' : 'Resend'}
                                                                </button>
                                                            )}
                                                            {(inv.status === 'pending' || inv.status === 'declined' || inv.status === 'revoked') && (
                                                                <RemoveButton label={`Remove meeting invitation for ${inv.displayName || inv.email}`}
                                                                    disabled={removing} onClick={() => void handleRemoveInvitation(inv.id)} />
                                                            )}
                                                        </div>
                                                    </td>
                                                </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                        </div>
                    </div>
                    );
                })()}

                {/* TAB 2: GUEST INVITATION */}
                {activeTab === 'guest' && (
                    <div className="invite-tab-panel" role="tabpanel" id="invite-panel-guest" aria-labelledby="invite-tab-guest">
                        <div className="guest-token-creator-card">
                            <h3>Create a Secure Guest Link</h3>
                            <p className="card-lead">
                                Invite guests who don’t have a QS-VC account.
                            </p>

                            <div className="guest-options-grid">
                                <label className="input-group">
                                    <span>Expires In:</span>
                                    <select
                                        value={expiresInHours}
                                        onChange={e => setExpiresInHours(Number(e.target.value))}
                                    >
                                        <option value={2}>2 Hours</option>
                                        <option value={24}>24 Hours (1 Day)</option>
                                        <option value={72}>3 Days</option>
                                        <option value={168}>7 Days</option>
                                    </select>
                                </label>
                                <label className="input-group">
                                    <span>Max Uses:</span>
                                    <select
                                        value={maxUses}
                                        onChange={e => setMaxUses(Number(e.target.value))}
                                    >
                                        <option value={1}>Single-use (1 guest)</option>
                                        <option value={10}>Up to 10 guests</option>
                                        <option value={50}>Up to 50 guests</option>
                                        <option value={100}>Up to 100 guests</option>
                                    </select>
                                </label>
                            </div>

                            <button
                                type="button"
                                className="btn-generate-guest"
                                disabled={generatingGuestToken}
                                onClick={handleGenerateGuestToken}
                            >
                                <span className="mi" aria-hidden="true">key</span>
                                {generatingGuestToken ? 'Generating…' : 'Generate Guest Access Link'}
                            </button>
                        </div>

                        {guestMessage && (
                            <div className={`invite-status-message ${guestMessage.type}`}>
                                <span className="mi" aria-hidden="true">{guestMessage.type === 'success' ? 'check_circle' : 'error'}</span>
                                {guestMessage.text}
                            </div>
                        )}

                        {latestGuestUrl && (
                            <div className="latest-link-box">
                                <label>New Guest Joining Link:</label>
                                <div className="link-copy-row">
                                    <input type="text" readOnly value={latestGuestUrl} className="link-display-input" aria-label="Guest joining link" />
                                    <button
                                        type="button"
                                        className="btn-copy-action"
                                        onClick={() => copyText(latestGuestUrl, () => {
                                            setCopiedGuestUrl(true);
                                            setTimeout(() => setCopiedGuestUrl(false), 2000);
                                        })}
                                    >
                                        <span className="mi" aria-hidden="true">{copiedGuestUrl ? 'done' : 'content_copy'}</span>
                                        {copiedGuestUrl ? 'Copied' : 'Copy'}
                                    </button>
                                </div>
                                <div className="share-apps-row">
                                    <span>Share via:</span>
                                    <a
                                        href={`https://wa.me/?text=${encodeURIComponent(`Join my Q-SVC meeting: ${latestGuestUrl}`)}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="btn-share-app whatsapp"
                                    >
                                        WhatsApp
                                    </a>
                                    <a
                                        href={`https://t.me/share/url?url=${encodeURIComponent(latestGuestUrl)}&text=${encodeURIComponent(`Join my Q-SVC meeting: ${meetingTitle || meetingCode}`)}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="btn-share-app telegram"
                                    >
                                        Telegram
                                    </a>
                                </div>
                            </div>
                        )}

                        <div className="existing-guest-tokens-area">
                            <h4 className="subheading">Active and past guest links ({guestTokens.length})</h4>
                            {loadingGuestTokens ? (
                                <p className="loading-note">Loading guest links…</p>
                            ) : guestTokens.length === 0 ? (
                                <p className="empty-invitations-note">No guest links yet.</p>
                            ) : (
                                <div className="invitations-table-wrapper">
                                    <table className="invitations-table">
                                        <thead>
                                            <tr>
                                                <th>Created</th>
                                                <th>Expires</th>
                                                <th>Usage</th>
                                                <th>Status</th>
                                                <th>Action</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {guestTokens.map(gt => {
                                                const isRevoked = !!gt.revokedAt;
                                                const isExpired = new Date(gt.expiresAt).getTime() < Date.now();
                                                const status = isRevoked ? 'Revoked' : isExpired ? 'Expired' : 'Active';
                                                return (
                                                    <tr key={gt.id}>
                                                        <td>{new Date(gt.createdAt).toLocaleDateString()}</td>
                                                        <td>{new Date(gt.expiresAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</td>
                                                        <td>{gt.usageCount} / {gt.maxUses}</td>
                                                        <td><span className={`status-pill ${status.toLowerCase()}`}>{status}</span></td>
                                                        <td>
                                                            {!gt.registrationLink && (
                                                                <RemoveButton label={`Remove guest link created ${new Date(gt.createdAt).toLocaleString()}`}
                                                                    disabled={removing} onClick={() => void handleRemoveGuestLink(gt)} />
                                                            )}
                                                            {gt.registrationLink && !isRevoked && !isExpired && (
                                                                <button type="button" className="btn-revoke-invite" disabled={removing} onClick={() => void handleRemoveGuestLink(gt)}>
                                                                    Revoke
                                                                </button>
                                                            )}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                        </div>
                    </div>
                )}

                {/* TAB 3: COPY MEETING LINK */}
                {activeTab === 'copy' && (
                    <div className="invite-tab-panel" role="tabpanel" id="invite-panel-copy" aria-labelledby="invite-tab-copy">
                        <div className="copy-link-card">
                            <div className="copy-link-icon-bubble">
                                <span className="mi" aria-hidden="true">share</span>
                            </div>
                            <h3>Share Meeting Link</h3>
                            <p className="card-lead">
                                Anyone with this link can join directly or request entry according to the host's access policy.
                            </p>

                            <div className="link-copy-row">
                                <input type="text" readOnly value={standardLink} className="link-display-input" aria-label="Meeting joining link" />
                                <button
                                    type="button"
                                    className="btn-copy-action primary"
                                    onClick={() => copyText(standardLink, () => {
                                        setCopiedStandard(true);
                                        setTimeout(() => setCopiedStandard(false), 2000);
                                    })}
                                >
                                    <span className="mi" aria-hidden="true">{copiedStandard ? 'done' : 'content_copy'}</span>
                                    {copiedStandard ? 'Copied Link' : 'Copy Link'}
                                </button>
                            </div>

                            <div className="meeting-summary-box">
                                <div className="summary-item">
                                    <span className="summary-label">Meeting Title:</span>
                                    <span className="summary-val">{meetingTitle || 'Instant Meeting'}</span>
                                </div>
                                <div className="summary-item">
                                    <span className="summary-label">Meeting Code:</span>
                                    <span className="summary-val code">{meetingCode}</span>
                                </div>
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </dialog>
    );
}
