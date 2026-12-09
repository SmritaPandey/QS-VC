import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import AnimatedNumber from '../components/AnimatedNumber';
import BrandLogo from '../components/BrandLogo';
import ThemeSelect from '../components/ThemeSelect';
import {
    authFetchJson,
    CopyCodeBox,
    downloadCsvReport,
    InlineConfirmButton,
    InteractiveDailyChart,
    SeatMeter,
    StatusBanners,
    TiltCard,
    TimeWindowFilter,
    WorkspaceEnrollment,
} from '../components/GovernanceUi';
import { useEntitlements } from '../lib/entitlements';
import { setSessionToken } from '../lib/session';
import '../styles/governance-workspaces.css';

type BusinessMember = {
    userId: string;
    email: string;
    displayName: string;
    role: 'owner' | 'admin' | 'manager' | 'member';
    department: string | null;
    status: 'active' | 'deactivated';
    addedBy: string | null;
    addedByEmail: string | null;
    addedByName: string | null;
    addedByMe: boolean;
    createdAt: string;
    updatedAt: string;
};

type BusinessInvitation = {
    id: string;
    email: string;
    role: 'admin' | 'manager' | 'member';
    department: string | null;
    invitedByEmail: string | null;
    createdAt: string;
    expiresAt: string;
};

type BusinessAuditRow = {
    id: string;
    action: string;
    actor_email: string | null;
    target_email: string | null;
    details: Record<string, unknown> | null;
    created_at: string;
};

type BusinessSnapshot = {
    workspace: {
        id: string;
        tenantId: string;
        name: string;
        plan: string;
        seatLimit: number;
        seatsUsed: number;
        seatsReserved: number;
        seatsRemaining: number;
        settings: {
            allowRecording?: boolean;
            allowAiNotes?: boolean;
            defaultWaitingRoom?: boolean;
        };
        isActive: boolean;
        ownerPending?: boolean;
        pendingOwnerEmail?: string | null;
        billingSource?: 'manual' | 'checkout' | 'admin';
        planExpiresAt?: string | null;
        createdAt: string;
        owner: { id: string | null; email: string; displayName: string };
    } | null;
    eligible?: boolean;
    onboarding?: 'pending_invitation' | 'ready_to_initialize' | 'upgrade_required';
    pendingInvitation?: {
        invitationId: string;
        workspaceId: string | null;
        workspaceName: string;
        plan: string | null;
        role: 'owner' | 'admin' | 'manager' | 'member';
        department: string | null;
        expiresAt: string;
    } | null;
    plan?: string;
    defaultSeatLimit?: number;
    myRole?: 'owner' | 'admin' | 'manager' | 'member' | 'platform_admin';
    members: BusinessMember[];
    invitations: BusinessInvitation[];
    audit: BusinessAuditRow[];
};

type BusinessAnalyticsPayload = {
    workspaceName: string;
    plan: string;
    days: 7 | 30 | 90;
    totals: {
        seatLimit: number;
        activeSeats: number;
        seatUtilizationPct: number;
        meetings: number;
        minutes: number;
        avgDurationMin: number;
    };
    daily: Array<{ day: string; meetings: number; completed: number; minutes: number }>;
    memberActivity: Array<{
        userId: string;
        email: string;
        displayName: string;
        role: string;
        department: string | null;
        status: string;
        meetings: number;
        minutes: number;
    }>;
};

type BusinessTab = 'team' | 'analytics' | 'settings';
type MemberFilter = 'all' | 'addedByMe' | 'admins' | 'deactivated';

const PLAN_LABELS: Record<string, string> = {
    business_trial: 'Business Trial (5 seats)',
    business: 'Business Plan (25 seats)',
    business_plus: 'Business+ Plan (100 seats)',
};

export function BusinessWorkspace() {
    const entitlements = useEntitlements();
    const [tab, setTab] = useState<BusinessTab>('team');
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [snapshot, setSnapshot] = useState<BusinessSnapshot | null>(null);
    const [claiming, setClaiming] = useState(false);

    // Setup form
    const [setupName, setSetupName] = useState('');
    const [settingUp, setSettingUp] = useState(false);

    // Member onboarding form
    const [addEmail, setAddEmail] = useState('');
    const [addRole, setAddRole] = useState<'admin' | 'manager' | 'member'>('member');
    const [addDepartment, setAddDepartment] = useState('');
    const [adding, setAdding] = useState(false);
    const [latestInviteLink, setLatestInviteLink] = useState('');
    const [resendingInviteId, setResendingInviteId] = useState<string | null>(null);

    // Roster filtering
    const [memberFilter, setMemberFilter] = useState<MemberFilter>('all');
    const [searchQuery, setSearchQuery] = useState('');
    const [busyMemberId, setBusyMemberId] = useState<string | null>(null);

    // Analytics
    const [days, setDays] = useState<7 | 30 | 90>(30);
    const [analytics, setAnalytics] = useState<BusinessAnalyticsPayload | null>(null);
    const [analyticsLoading, setAnalyticsLoading] = useState(false);

    // Settings form
    const [editName, setEditName] = useState('');
    const [allowRecording, setAllowRecording] = useState(true);
    const [allowAiNotes, setAllowAiNotes] = useState(true);
    const [defaultWaitingRoom, setDefaultWaitingRoom] = useState(false);
    const [savingSettings, setSavingSettings] = useState(false);

    const hasPendingBusinessInvite = Boolean(
        entitlements.pendingWorkspaceInvitations?.some(item => item.kind === 'business'),
    );
    const mayAccessBusiness = entitlements.isPlatformAdmin
        || entitlements.businessWorkspace
        || entitlements.plan === 'business'
        || entitlements.plan === 'business_trial'
        || hasPendingBusinessInvite;

    const loadWorkspace = useCallback(async () => {
        if (entitlements.loading) return;
        if (entitlements.verified && !mayAccessBusiness) {
            setSnapshot({
                workspace: null,
                eligible: false,
                onboarding: 'upgrade_required',
                plan: entitlements.plan,
                defaultSeatLimit: 25,
                pendingInvitation: null,
                members: [],
                invitations: [],
                audit: [],
            });
            setLoading(false);
            return;
        }
        setLoading(true);
        setError('');
        try {
            const data = await authFetchJson<BusinessSnapshot>('/api/auth/workspace/business');
            setSnapshot(data);
            if (data.workspace) {
                setEditName(data.workspace.name);
                setAllowRecording(data.workspace.settings?.allowRecording !== false);
                setAllowAiNotes(data.workspace.settings?.allowAiNotes !== false);
                setDefaultWaitingRoom(Boolean(data.workspace.settings?.defaultWaitingRoom));
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to load Business workspace.');
        } finally {
            setLoading(false);
        }
    }, [entitlements.loading, entitlements.verified, entitlements.plan, mayAccessBusiness]);

    useEffect(() => {
        void loadWorkspace();
    }, [loadWorkspace]);

    useEffect(() => {
        if (!snapshot?.workspace || tab !== 'analytics') return;
        let cancelled = false;
        setAnalyticsLoading(true);
        authFetchJson<BusinessAnalyticsPayload>(`/api/auth/workspace/business-analytics?days=${days}`)
            .then(data => {
                if (!cancelled) setAnalytics(data);
            })
            .catch(err => {
                if (!cancelled) setError(err instanceof Error ? err.message : 'Unable to load Business team analytics.');
            })
            .finally(() => {
                if (!cancelled) setAnalyticsLoading(false);
            });
        return () => { cancelled = true; };
    }, [snapshot?.workspace, tab, days]);

    const handleClaimInvite = async (invitationId?: string) => {
        setClaiming(true);
        setError('');
        try {
            const res = await authFetchJson<{ role: string; workspaceName?: string; sessionToken?: string | null }>('/api/auth/workspace/business/claim', {
                method: 'POST',
                body: JSON.stringify(invitationId ? { invitationId } : {}),
            });
            if (res.sessionToken) setSessionToken(res.sessionToken);
            window.dispatchEvent(new Event('qsvc:entitlements-refresh'));
            setNotice(`Joined ${res.workspaceName || 'Business team'} as ${res.role}.`);
            await loadWorkspace();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to claim Business invitation.');
        } finally {
            setClaiming(false);
        }
    };

    const handleSetup = async (event: React.FormEvent) => {
        event.preventDefault();
        setSettingUp(true);
        setError('');
        try {
            const created = await authFetchJson<BusinessSnapshot>('/api/auth/workspace/business/setup', {
                method: 'POST',
                body: JSON.stringify(setupName.trim() ? { name: setupName.trim() } : {}),
            });
            setSnapshot(created);
            setNotice('Business team workspace is ready.');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not create Business workspace.');
        } finally {
            setSettingUp(false);
        }
    };

    const handleAddMember = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!addEmail.trim()) return;
        setAdding(true);
        setError('');
        setNotice('');
        setLatestInviteLink('');
        try {
            const res = await authFetchJson<{
                mode: 'added' | 'invited';
                accountExists?: boolean;
                emailDelivery?: 'sent' | 'failed' | 'disabled';
                invitation?: { email: string; joinUrl: string };
                snapshot: BusinessSnapshot;
            }>('/api/auth/workspace/business/members', {
                method: 'POST',
                body: JSON.stringify({
                    email: addEmail.trim(),
                    role: addRole,
                    department: addDepartment.trim() || null,
                }),
            });
            setSnapshot(res.snapshot);
            setAddEmail('');
            setAddDepartment('');
            if (res.mode === 'invited' && res.invitation) {
                setLatestInviteLink(res.invitation.joinUrl);
                const claimHint = res.accountExists
                    ? 'They already have a QS-VC account and can accept in one click inside QS-VC or via the link below.'
                    : 'Share the link below or let them create an account from their email to claim the seat.';
                setNotice(res.emailDelivery === 'sent'
                    ? `Invitation email sent to ${res.invitation.email}. ${claimHint}`
                    : res.emailDelivery === 'failed'
                    ? `Invitation created, but SMTP delivery failed. ${claimHint}`
                    : `Seat reserved for ${res.invitation.email}. ${claimHint}`);
            } else {
                setNotice('Team member added directly and activated on your Business workspace.');
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not add team member.');
        } finally {
            setAdding(false);
        }
    };

    const handleUpdateMember = async (
        userId: string,
        patch: { role?: 'admin' | 'manager' | 'member'; status?: 'active' | 'deactivated'; department?: string | null },
    ) => {
        setBusyMemberId(userId);
        setError('');
        setNotice('');
        try {
            const updated = await authFetchJson<BusinessSnapshot>(`/api/auth/workspace/business/members/${userId}`, {
                method: 'PATCH',
                body: JSON.stringify(patch),
            });
            setSnapshot(updated);
            setNotice('Member updated.');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not update team member.');
        } finally {
            setBusyMemberId(null);
        }
    };

    const handleRemoveMember = async (userId: string) => {
        setBusyMemberId(userId);
        setError('');
        setNotice('');
        try {
            const updated = await authFetchJson<BusinessSnapshot>(`/api/auth/workspace/business/members/${userId}`, {
                method: 'DELETE',
            });
            setSnapshot(updated);
            setNotice('Member removed and seat released.');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not remove team member.');
        } finally {
            setBusyMemberId(null);
        }
    };

    const handleResendInvite = async (invitationId: string) => {
        setResendingInviteId(invitationId);
        setError('');
        setNotice('');
        try {
            const res = await authFetchJson<{
                invitation: { id: string; email: string; joinUrl: string };
                emailDelivery?: 'sent' | 'failed' | 'disabled';
                snapshot: BusinessSnapshot;
            }>(`/api/auth/workspace/business/invitations/${invitationId}/resend`, {
                method: 'POST',
                body: JSON.stringify({}),
            });
            setSnapshot(res.snapshot);
            setLatestInviteLink(res.invitation.joinUrl);
            setNotice(
                res.emailDelivery === 'sent'
                    ? `Fresh invitation email sent to ${res.invitation.email}. Invite link copied/ready below.`
                    : `Refreshed invite link for ${res.invitation.email} (${res.emailDelivery || 'ready'}). Copy the link below.`,
            );
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not resend invitation.');
        } finally {
            setResendingInviteId(null);
        }
    };

    const handleRevokeInvite = async (invitationId: string) => {
        setError('');
        try {
            const updated = await authFetchJson<BusinessSnapshot>(`/api/auth/workspace/business/invitations/${invitationId}`, {
                method: 'DELETE',
            });
            setSnapshot(updated);
            setNotice('Invitation revoked and reserved seat released.');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not revoke invitation.');
        }
    };

    const handleSaveSettings = async (event: React.FormEvent) => {
        event.preventDefault();
        setSavingSettings(true);
        setError('');
        setNotice('');
        try {
            const updated = await authFetchJson<BusinessSnapshot>('/api/auth/workspace/business/settings', {
                method: 'PATCH',
                body: JSON.stringify({
                    name: editName.trim() || undefined,
                    settings: { allowRecording, allowAiNotes, defaultWaitingRoom },
                }),
            });
            setSnapshot(updated);
            setNotice('Business workspace settings saved.');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save settings.');
        } finally {
            setSavingSettings(false);
        }
    };

    const canManageTeam = snapshot?.myRole === 'owner' || snapshot?.myRole === 'admin' || snapshot?.myRole === 'platform_admin';

    const filteredMembers = useMemo(() => {
        const list = snapshot?.members || [];
        const q = searchQuery.trim().toLowerCase();
        const ownerId = snapshot?.workspace?.owner.id;
        return list.filter(m => {
            if (memberFilter === 'addedByMe' && (!m.addedByMe || m.userId === ownerId)) return false;
            if (memberFilter === 'admins' && m.role !== 'owner' && m.role !== 'admin') return false;
            if (memberFilter === 'deactivated' && m.status !== 'deactivated') return false;
            if (q && !m.email.toLowerCase().includes(q) && !m.displayName.toLowerCase().includes(q) && !(m.department || '').toLowerCase().includes(q)) {
                return false;
            }
            return true;
        });
    }, [snapshot?.members, memberFilter, searchQuery]);

    const addedByMeCount = useMemo(
        () => (snapshot?.members || []).filter(m => m.addedByMe && m.userId !== snapshot?.workspace?.owner.id).length,
        [snapshot?.members, snapshot?.workspace?.owner.id],
    );

    const workspace = snapshot?.workspace || null;

    return (
        <main className="gov-page gov-theme-business">
            <div className="gov-container">
                <header className="gov-topbar">
                    <div className="gov-brand-cluster">
                        <Link to="/app" className="gov-logo-link" aria-label="QS-VC Meetings">
                            <BrandLogo />
                        </Link>
                        <div className="gov-title-block">
                            <div className="gov-kicker-row">
                                <span className="gov-kicker">Business Team Console</span>
                                {workspace && (
                                    <span className="gov-badge gov-badge--accent">
                                        {PLAN_LABELS[workspace.plan] || workspace.plan}
                                    </span>
                                )}
                                {workspace?.billingSource && (
                                    <span className="gov-badge">
                                        {workspace.billingSource === 'checkout' ? 'Linked to Subscription' : workspace.billingSource === 'admin' ? 'Admin Provisioned' : 'Team Workspace'}
                                    </span>
                                )}
                                {snapshot?.myRole && (
                                    <span className="gov-badge">Role: {snapshot.myRole}</span>
                                )}
                            </div>
                            <h1 className="gov-title">
                                {workspace ? workspace.name : 'Business Workspace Setup'}
                            </h1>
                            <p className="gov-subtitle">
                                Manage Business plan seats, team admins, members added under your plan, and team meeting activity.
                            </p>
                        </div>
                    </div>

                    <div className="gov-actions-row">
                        <ThemeSelect />
                        <Link className="gov-btn" to="/organisation/meeting-admins">Meeting delegates</Link>
                        <Link className="gov-btn" to="/workspace">Plan summary</Link>
                        <Link className="gov-btn gov-btn--primary" to="/app">Meetings home</Link>
                    </div>
                </header>

                <StatusBanners error={error} notice={notice} onClearError={() => setError('')} onClearNotice={() => setNotice('')} />

                {latestInviteLink && (
                    <div className="gov-card">
                        <div className="gov-card-head">
                            <div>
                                <h2>Shareable onboarding link</h2>
                                <p>Send this secure link to the invited team member so they claim their reserved Business seat.</p>
                            </div>
                        </div>
                        <CopyCodeBox label="Invite link" value={latestInviteLink} />
                    </div>
                )}

                {loading && (
                    <section className="gov-card" aria-busy="true">
                        <p className="gov-subtitle">Loading Business team workspace…</p>
                    </section>
                )}

                {!loading && !workspace && snapshot?.pendingInvitation && (
                    <section className="gov-card">
                        <div className="gov-card-head">
                            <div>
                                <h2>Pending Business Team invitation</h2>
                                <p>
                                    You are invited to <strong>{snapshot.pendingInvitation.workspaceName}</strong> as{' '}
                                    <strong>{snapshot.pendingInvitation.role}</strong>. Claim your seat to open the Business Team Dashboard.
                                </p>
                            </div>
                        </div>
                        <div className="gov-actions-row">
                            <button
                                type="button"
                                className="gov-btn gov-btn--primary"
                                disabled={claiming}
                                onClick={() => void handleClaimInvite(snapshot.pendingInvitation?.invitationId)}
                            >
                                {claiming ? 'Activating seat…' : `Accept & Join ${snapshot.pendingInvitation.workspaceName}`}
                            </button>
                        </div>
                    </section>
                )}

                {!loading && !workspace && snapshot && !snapshot.eligible && !snapshot.pendingInvitation && (
                    <section className="gov-card">
                        <div className="gov-card-head">
                            <div>
                                <h2>Business plan required for Business Team Console</h2>
                                <p>
                                    Upgrade to Business (25 team seats, role delegation, cloud recording & analytics) to launch a linked workspace automatically.
                                </p>
                            </div>
                        </div>
                        <div className="gov-actions-row">
                            <Link className="gov-btn gov-btn--primary" to="/payment?plan=Business">Start Business Plan / Trial</Link>
                            <Link className="gov-btn" to="/pricing">Compare plans</Link>
                        </div>
                    </section>
                )}

                {!loading && !workspace && snapshot?.eligible && !snapshot.pendingInvitation && (
                    <section className="gov-card">
                        <div className="gov-card-head">
                            <div>
                                <h2>Launch your Business team workspace</h2>
                                <p>
                                    Your {PLAN_LABELS[snapshot.plan || 'business'] || 'Business'} subscription includes{' '}
                                    {snapshot.defaultSeatLimit ?? 25} team seats, role assignment, and hosting analytics.
                                </p>
                            </div>
                            {entitlements.isPlatformAdmin && (
                                <Link className="gov-btn" to="/admin">Open Platform Admin</Link>
                            )}
                        </div>
                        <form className="gov-form-grid" onSubmit={handleSetup}>
                            <div className="gov-field">
                                <label htmlFor="biz-setup-name">Team or organisation name (optional — auto-named if blank)</label>
                                <input
                                    id="biz-setup-name"
                                    className="gov-input"
                                    placeholder="e.g. NeurQ Growth & Operations"
                                    value={setupName}
                                    onChange={e => setSetupName(e.target.value)}
                                />
                            </div>
                            <button type="submit" className="gov-btn gov-btn--primary" disabled={settingUp}>
                                {settingUp ? 'Creating team…' : 'Create Business workspace'}
                            </button>
                        </form>
                    </section>
                )}

                {!loading && snapshot && workspace && (
                    <>
                        <section className="gov-kpi-grid" aria-label="Business team metrics">
                            <TiltCard>
                                <span className="gov-kpi-label">Plan seats used</span>
                                <span className="gov-kpi-value">
                                    <AnimatedNumber value={workspace.seatsUsed} /> / {workspace.seatLimit}
                                </span>
                                <SeatMeter
                                    used={workspace.seatsUsed}
                                    reserved={workspace.seatsReserved}
                                    limit={workspace.seatLimit}
                                />
                            </TiltCard>

                            <TiltCard>
                                <span className="gov-kpi-label">Available seats</span>
                                <span className="gov-kpi-value">
                                    <AnimatedNumber value={workspace.seatsRemaining} />
                                </span>
                                <span className="gov-kpi-note">
                                    {workspace.seatsReserved} pending invite{workspace.seatsReserved === 1 ? '' : 's'} reserved
                                </span>
                            </TiltCard>

                            <TiltCard>
                                <span className="gov-kpi-label">Members added by you</span>
                                <span className="gov-kpi-value">
                                    <AnimatedNumber value={addedByMeCount} />
                                </span>
                                <span className="gov-kpi-note">Direct attribution on team roster</span>
                            </TiltCard>

                            <TiltCard>
                                <span className="gov-kpi-label">Team admins</span>
                                <span className="gov-kpi-value">
                                    <AnimatedNumber value={snapshot.members.filter(m => m.status === 'active' && (m.role === 'owner' || m.role === 'admin')).length} />
                                </span>
                                <span className="gov-kpi-note">Owner: {workspace.owner.email}</span>
                            </TiltCard>
                        </section>

                        <nav className="gov-tabs" aria-label="Business dashboard sections">
                            <button
                                type="button"
                                className={`gov-tab ${tab === 'team' ? 'is-active' : ''}`}
                                onClick={() => setTab('team')}
                            >
                                Team Roster & Seats
                            </button>
                            <button
                                type="button"
                                className={`gov-tab ${tab === 'analytics' ? 'is-active' : ''}`}
                                onClick={() => setTab('analytics')}
                            >
                                Team Analytics
                            </button>
                            <button
                                type="button"
                                className={`gov-tab ${tab === 'settings' ? 'is-active' : ''}`}
                                onClick={() => setTab('settings')}
                            >
                                Preferences & Audit
                            </button>
                        </nav>

                        {tab === 'team' && (
                            <div className="gov-stack">
                                {canManageTeam && (
                                    <section className="gov-card" aria-labelledby="biz-add-member-heading">
                                        <div className="gov-card-head">
                                            <div>
                                                <h2 id="biz-add-member-heading">Add or invite team member</h2>
                                                <p>
                                                    Active QS-VC accounts in your tenant join immediately; unregistered emails get a single-use invite link.
                                                </p>
                                            </div>
                                            <span className="gov-badge">
                                                {workspace.seatsRemaining} seat{workspace.seatsRemaining === 1 ? '' : 's'} left
                                            </span>
                                        </div>
                                        <form className="gov-form-grid" onSubmit={handleAddMember}>
                                            <div className="gov-field">
                                                <label htmlFor="biz-add-email">Work email</label>
                                                <input
                                                    id="biz-add-email"
                                                    type="email"
                                                    className="gov-input"
                                                    placeholder="teammate@company.com"
                                                    value={addEmail}
                                                    onChange={e => setAddEmail(e.target.value)}
                                                    required
                                                />
                                            </div>
                                            <div className="gov-field">
                                                <label htmlFor="biz-add-role">Team role</label>
                                                <select
                                                    id="biz-add-role"
                                                    className="gov-select"
                                                    value={addRole}
                                                    onChange={e => setAddRole(e.target.value as 'admin' | 'manager' | 'member')}
                                                >
                                                    <option value="member">Member</option>
                                                    <option value="manager">Manager</option>
                                                    <option value="admin">Team Admin</option>
                                                </select>
                                            </div>
                                            <div className="gov-field">
                                                <label htmlFor="biz-add-dept">Department (optional)</label>
                                                <input
                                                    id="biz-add-dept"
                                                    className="gov-input"
                                                    placeholder="e.g. Sales, Support"
                                                    value={addDepartment}
                                                    onChange={e => setAddDepartment(e.target.value)}
                                                />
                                            </div>
                                            <button
                                                type="submit"
                                                className="gov-btn gov-btn--primary"
                                                disabled={adding || workspace.seatsRemaining === 0}
                                            >
                                                {adding ? 'Adding…' : workspace.seatsRemaining === 0 ? 'Seat limit reached' : 'Add / Invite member'}
                                            </button>
                                        </form>
                                        {latestInviteLink && <CopyCodeBox label="Latest invite link" value={latestInviteLink} />}
                                    </section>
                                )}

                                <section className="gov-card" aria-labelledby="biz-members-heading">
                                    <div className="gov-card-head">
                                        <div>
                                            <h2 id="biz-members-heading">Business team directory ({filteredMembers.length})</h2>
                                            <p>See every member provisioned under your plan, who added them, and live seat status.</p>
                                        </div>
                                        <div className="gov-actions-row">
                                            <input
                                                aria-label="Filter team members"
                                                className="gov-input"
                                                style={{ minWidth: '210px', width: 'auto' }}
                                                placeholder="Search name, email, dept…"
                                                value={searchQuery}
                                                onChange={e => setSearchQuery(e.target.value)}
                                            />
                                        </div>
                                    </div>

                                    <div className="gov-actions-row" role="group" aria-label="Member filters">
                                        {(
                                            [
                                                ['all', `All (${snapshot.members.length})`],
                                                ['addedByMe', `Added by you (${addedByMeCount})`],
                                                ['admins', `Admins (${snapshot.members.filter(m => m.role === 'owner' || m.role === 'admin').length})`],
                                                ['deactivated', `Deactivated (${snapshot.members.filter(m => m.status === 'deactivated').length})`],
                                            ] as Array<[MemberFilter, string]>
                                        ).map(([key, label]) => (
                                            <button
                                                key={key}
                                                type="button"
                                                className={`gov-btn gov-btn--compact ${memberFilter === key ? 'gov-btn--primary' : ''}`}
                                                onClick={() => setMemberFilter(key)}
                                            >
                                                {label}
                                            </button>
                                        ))}
                                    </div>

                                    <div className="gov-table-wrap">
                                        <table className="gov-table">
                                            <thead>
                                                <tr>
                                                    <th>Member</th>
                                                    <th>Role</th>
                                                    <th>Department</th>
                                                    <th>Added by</th>
                                                    <th>Status</th>
                                                    {canManageTeam && <th>Actions</th>}
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {filteredMembers.map(member => (
                                                    <tr key={member.userId}>
                                                        <td className="gov-td-primary">
                                                            <div className="gov-cell-stack">
                                                                <span className="gov-cell-title">{member.displayName}</span>
                                                                <span className="gov-cell-sub">{member.email}</span>
                                                            </div>
                                                        </td>
                                                        <td data-label="Role">
                                                            {canManageTeam && member.role !== 'owner' ? (
                                                                <select
                                                                    aria-label={`Role for ${member.email}`}
                                                                    className="gov-select"
                                                                    style={{ width: 'auto', minHeight: '44px' }}
                                                                    disabled={busyMemberId === member.userId}
                                                                    value={member.role}
                                                                    onChange={e => handleUpdateMember(member.userId, { role: e.target.value as 'admin' | 'manager' | 'member' })}
                                                                >
                                                                    <option value="member">Member</option>
                                                                    <option value="manager">Manager</option>
                                                                    <option value="admin">Team Admin</option>
                                                                </select>
                                                            ) : (
                                                                <span className="gov-badge gov-badge--accent">{member.role}</span>
                                                            )}
                                                        </td>
                                                        <td data-label="Department">{member.department || 'General'}</td>
                                                        <td data-label="Added by">
                                                            {member.userId === workspace.owner.id ? (
                                                                <span className="gov-badge">Plan Owner</span>
                                                            ) : member.addedByMe ? (
                                                                <span className="gov-badge gov-badge--accent">Added by you</span>
                                                            ) : (
                                                                <span className="gov-cell-sub">{member.addedByEmail || 'Plan Owner'}</span>
                                                            )}
                                                        </td>
                                                        <td data-label="Status">
                                                            <span className={`gov-badge ${member.status === 'active' ? 'gov-badge--success' : 'gov-badge--warn'}`}>
                                                                {member.status === 'active' ? 'Active seat' : 'Deactivated'}
                                                            </span>
                                                        </td>
                                                        {canManageTeam && (
                                                            <td data-label="Actions">
                                                                {member.role === 'owner' ? (
                                                                    <span className="gov-cell-sub">Primary Owner</span>
                                                                ) : (
                                                                    <div className="gov-actions-row">
                                                                        {member.status === 'active' ? (
                                                                            <InlineConfirmButton
                                                                                label="Deactivate"
                                                                                confirmLabel="Suspend"
                                                                                danger={false}
                                                                                busy={busyMemberId === member.userId}
                                                                                onConfirm={() => handleUpdateMember(member.userId, { status: 'deactivated' })}
                                                                            />
                                                                        ) : (
                                                                            <button
                                                                                type="button"
                                                                                className="gov-btn gov-btn--compact"
                                                                                disabled={busyMemberId === member.userId}
                                                                                onClick={() => handleUpdateMember(member.userId, { status: 'active' })}
                                                                            >
                                                                                Restore seat
                                                                            </button>
                                                                        )}
                                                                        <InlineConfirmButton
                                                                            label="Remove"
                                                                            removeLabel={`Remove workspace access for ${member.email}`}
                                                                            confirmLabel="Confirm remove"
                                                                            busy={busyMemberId === member.userId}
                                                                            onConfirm={() => handleRemoveMember(member.userId)}
                                                                        />
                                                                    </div>
                                                                )}
                                                            </td>
                                                        )}
                                                    </tr>
                                                ))}
                                                {!filteredMembers.length && (
                                                    <tr>
                                                        <td colSpan={canManageTeam ? 6 : 5}>
                                                            <span className="gov-subtitle">No team members match the current filter.</span>
                                                        </td>
                                                    </tr>
                                                )}
                                            </tbody>
                                        </table>
                                    </div>
                                </section>

                                {snapshot.invitations.length > 0 && (
                                    <section className="gov-card">
                                            <div className="gov-card-head">
                                                <div>
                                                    <h2>Pending seat invitations ({snapshot.invitations.length})</h2>
                                                    <p>Pending invitations reserve seats until accepted or revoked. Existing QS-VC users also see a one-click accept banner in their dashboard.</p>
                                                </div>
                                            </div>
                                            {latestInviteLink && <CopyCodeBox label="Invite link ready to share" value={latestInviteLink} />}
                                            <div className="gov-table-wrap">
                                            <table className="gov-table">
                                                <thead>
                                                    <tr>
                                                        <th>Invited Email</th>
                                                        <th>Role</th>
                                                        <th>Department</th>
                                                        <th>Expires</th>
                                                        {canManageTeam && <th>Action</th>}
                                                    </tr>
                                                </thead>
                                                <tbody>
                                                    {snapshot.invitations.map(inv => (
                                                        <tr key={inv.id}>
                                                            <td className="gov-td-primary">{inv.email}</td>
                                                            <td data-label="Role"><span className="gov-badge">{inv.role}</span></td>
                                                            <td data-label="Department">{inv.department || 'General'}</td>
                                                            <td data-label="Expires">{new Date(inv.expiresAt).toLocaleDateString()}</td>
                                                            {canManageTeam && (
                                                                <td data-label="Action">
                                                                    <div className="gov-actions-row">
                                                                        <button
                                                                            type="button"
                                                                            className="gov-btn gov-btn--compact"
                                                                            disabled={resendingInviteId === inv.id}
                                                                            onClick={() => void handleResendInvite(inv.id)}
                                                                        >
                                                                            {resendingInviteId === inv.id ? 'Issuing…' : 'Resend & copy link'}
                                                                        </button>
                                                                        <InlineConfirmButton
                                                                            label="Revoke"
                                                                            removeLabel={`Remove invitation for ${inv.email}`}
                                                                            confirmLabel="Cancel invite"
                                                                            onConfirm={() => handleRevokeInvite(inv.id)}
                                                                        />
                                                                    </div>
                                                                </td>
                                                            )}
                                                        </tr>
                                                    ))}
                                                </tbody>
                                            </table>
                                        </div>
                                    </section>
                                )}
                            </div>
                        )}

                        {tab === 'analytics' && (
                            <div className="gov-stack">
                                <section className="gov-card">
                                    <div className="gov-card-head">
                                        <div>
                                            <h2>Business hosting & seat analytics</h2>
                                            <p>Track seat utilization and meetings hosted by team members added under this plan.</p>
                                        </div>
                                        <div className="gov-actions-row">
                                            <TimeWindowFilter days={days} onChange={setDays} />
                                            {analytics && (
                                                <button
                                                    type="button"
                                                    className="gov-btn gov-btn--compact"
                                                    onClick={() => downloadCsvReport(
                                                        `business-team-activity-${days}d.csv`,
                                                        ['Member', 'Email', 'Role', 'Department', 'Status', 'Meetings', 'Minutes'],
                                                        analytics.memberActivity.map(m => [m.displayName, m.email, m.role, m.department || '', m.status, m.meetings, m.minutes]),
                                                    )}
                                                >
                                                    Export CSV
                                                </button>
                                            )}
                                        </div>
                                    </div>

                                    {analyticsLoading && <p className="gov-subtitle">Loading team activity…</p>}

                                    {analytics && (
                                        <>
                                            <div className="gov-kpi-grid">
                                                <TiltCard>
                                                    <span className="gov-kpi-label">Seat utilization</span>
                                                    <span className="gov-kpi-value">{analytics.totals.seatUtilizationPct}%</span>
                                                    <span className="gov-kpi-note">{analytics.totals.activeSeats} of {analytics.totals.seatLimit} active</span>
                                                </TiltCard>
                                                <TiltCard>
                                                    <span className="gov-kpi-label">Team meetings</span>
                                                    <span className="gov-kpi-value"><AnimatedNumber value={analytics.totals.meetings} /></span>
                                                    <span className="gov-kpi-note">Last {days} days</span>
                                                </TiltCard>
                                                <TiltCard>
                                                    <span className="gov-kpi-label">Total minutes hosted</span>
                                                    <span className="gov-kpi-value"><AnimatedNumber value={analytics.totals.minutes} /></span>
                                                    <span className="gov-kpi-note">Avg {analytics.totals.avgDurationMin} min/meeting</span>
                                                </TiltCard>
                                            </div>

                                            <InteractiveDailyChart
                                                title="Business daily hosted meetings"
                                                points={analytics.daily.map(d => ({
                                                    day: d.day,
                                                    meetings: d.meetings,
                                                    secondaryValue: d.minutes,
                                                    secondaryLabel: 'total minutes',
                                                }))}
                                            />

                                            <div className="gov-table-wrap">
                                                <table className="gov-table">
                                                    <thead>
                                                        <tr>
                                                            <th>Member</th>
                                                            <th>Role</th>
                                                            <th>Department</th>
                                                            <th>Meetings ({days}d)</th>
                                                            <th>Minutes</th>
                                                        </tr>
                                                    </thead>
                                                    <tbody>
                                                        {analytics.memberActivity.map(row => (
                                                            <tr key={row.userId}>
                                                                <td className="gov-td-primary">
                                                                    <div className="gov-cell-stack">
                                                                        <span className="gov-cell-title">{row.displayName}</span>
                                                                        <span className="gov-cell-sub">{row.email}</span>
                                                                    </div>
                                                                </td>
                                                                <td data-label="Role">{row.role}</td>
                                                                <td data-label="Department">{row.department || 'General'}</td>
                                                                <td data-label="Meetings">{row.meetings}</td>
                                                                <td data-label="Minutes">{row.minutes}</td>
                                                            </tr>
                                                        ))}
                                                    </tbody>
                                                </table>
                                            </div>
                                        </>
                                    )}
                                </section>
                            </div>
                        )}

                        {tab === 'settings' && (
                            <div className="gov-two-col">
                                <section className="gov-card">
                                    <div className="gov-card-head">
                                        <div>
                                            <h2>Business workspace defaults</h2>
                                            <p>Configure default meeting policies for everyone in {workspace.name}.</p>
                                        </div>
                                    </div>
                                    <form className="gov-stack" onSubmit={handleSaveSettings}>
                                        <div className="gov-field">
                                            <label htmlFor="biz-settings-name">Workspace display name</label>
                                            <input
                                                id="biz-settings-name"
                                                className="gov-input"
                                                disabled={!canManageTeam}
                                                value={editName}
                                                onChange={e => setEditName(e.target.value)}
                                            />
                                        </div>
                                        <div className="gov-checkbox-grid">
                                            <label className="gov-check-label">
                                                <input type="checkbox" disabled={!canManageTeam} checked={allowRecording} onChange={e => setAllowRecording(e.target.checked)} />
                                                Cloud recording enabled
                                            </label>
                                            <label className="gov-check-label">
                                                <input type="checkbox" disabled={!canManageTeam} checked={allowAiNotes} onChange={e => setAllowAiNotes(e.target.checked)} />
                                                AI meeting summaries
                                            </label>
                                            <label className="gov-check-label">
                                                <input type="checkbox" disabled={!canManageTeam} checked={defaultWaitingRoom} onChange={e => setDefaultWaitingRoom(e.target.checked)} />
                                                Default waiting room
                                            </label>
                                        </div>
                                        {canManageTeam && (
                                            <div className="gov-actions-row">
                                                <button type="submit" className="gov-btn gov-btn--primary" disabled={savingSettings}>
                                                    {savingSettings ? 'Saving…' : 'Save preferences'}
                                                </button>
                                            </div>
                                        )}
                                    </form>
                                </section>

                                <section className="gov-card">
                                    <div className="gov-card-head">
                                        <div>
                                            <h2>Team audit activity</h2>
                                            <p>Recent Business membership and seat changes.</p>
                                        </div>
                                    </div>
                                    <div className="gov-table-wrap">
                                        <table className="gov-table">
                                            <thead>
                                                <tr>
                                                    <th>Event</th>
                                                    <th>Actor</th>
                                                    <th>When</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {snapshot.audit.map(row => (
                                                    <tr key={row.id}>
                                                        <td className="gov-td-primary">
                                                            <div className="gov-cell-stack">
                                                                <span className="gov-cell-title">{row.action.replace(/_/g, ' ')}</span>
                                                                {row.target_email && <span className="gov-cell-sub">{row.target_email}</span>}
                                                            </div>
                                                        </td>
                                                        <td data-label="Actor">{row.actor_email || 'System'}</td>
                                                        <td data-label="When">{new Date(row.created_at).toLocaleString()}</td>
                                                    </tr>
                                                ))}
                                                {!snapshot.audit.length && (
                                                    <tr>
                                                        <td colSpan={3}><span className="gov-subtitle">No audit events recorded yet.</span></td>
                                                    </tr>
                                                )}
                                            </tbody>
                                        </table>
                                    </div>
                                </section>
                            </div>
                        )}
                    </>
                )}
            </div>
        </main>
    );
}

export function BusinessEnrollment() {
    return (
        <WorkspaceEnrollment
            themeClass="gov-theme-business"
            title="Business Team Invitation"
            pendingMessage="Verifying your Business plan invitation…"
            acceptEndpoint="/api/auth/workspace/business/accept"
            successFormat={role => `Joined Business workspace as ${role}.`}
            dashboardPath="/business"
            dashboardLabel="Open Business Dashboard"
            acceptPath="/business/accept"
        />
    );
}

export default BusinessWorkspace;
