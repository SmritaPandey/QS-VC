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
    MODE_META,
    PeakHoursHistogram,
    RESIDENCY_LABELS,
    SeatMeter,
    StatusBanners,
    TiltCard,
    TimeWindowFilter,
    WorkspaceEnrollment,
    type DeploymentMode,
} from '../components/GovernanceUi';
import { setSessionToken } from '../lib/session';
import '../styles/governance-workspaces.css';

type EnterpriseRole = 'owner' | 'admin' | 'manager' | 'member';

type EnterpriseMember = {
    id: string;
    email: string;
    displayName: string;
    role: EnterpriseRole;
    department: string | null;
    isActive: boolean;
    createdAt: string;
    updatedAt: string;
};

type EnterpriseGroup = {
    id: string;
    name: string;
    permissions: {
        canRecord?: boolean;
        canCreateExternalMeetings?: boolean;
        canExportReports?: boolean;
    };
    created_at: string;
};

type EnterpriseAudit = {
    id: string;
    action: string;
    actor_email: string | null;
    target_email: string | null;
    details: Record<string, unknown> | null;
    created_at: string;
};

type EnterpriseSnapshot = {
    enterprise: {
        tenantId: string;
        slug: string;
        name: string;
        isActive: boolean;
        deploymentMode: DeploymentMode;
        plan: string;
        seatLimit: number;
        seatsUsed: number;
        seatsReserved: number;
        seatsRemaining: number;
        dataResidencyRegion: string;
        counterpartOrigin: string | null;
        licenseExpiresAt: string | null;
        agentVersion: string | null;
        lastHeartbeatAt: string | null;
        hasPairingToken: boolean;
        pairingTokenExpiresAt: string | null;
        featureFlags: Record<string, boolean>;
        policies: {
            allowExternalGuests?: boolean;
            requireWaitingRoom?: boolean;
            retentionDays?: number;
            allowedDomains?: string[];
            defaultRecordingRule?: 'host_only' | 'all_participants' | 'disabled';
        };
    } | null;
    callerRole: EnterpriseRole | 'platform_admin' | null;
    onboarding?: 'pending_invitation' | 'enterprise_required';
    pendingInvitation?: {
        invitationId: string;
        tenantId: string;
        workspaceName: string;
        tenantSlug: string | null;
        role: EnterpriseRole;
        department: string | null;
        deploymentMode: string | null;
        expiresAt: string;
    } | null;
    members: EnterpriseMember[];
    invitations: Array<{
        id: string;
        email: string;
        role: EnterpriseRole;
        department: string | null;
        batch_id: string | null;
        created_at: string;
        expires_at: string;
    }>;
    groups: EnterpriseGroup[];
    audit: EnterpriseAudit[];
};

type EnterpriseAnalyticsSummary = {
    days: 7 | 30 | 90;
    daily: Array<{
        day: string;
        meetings: number;
        attendance: number;
        incompleteMeetings: number;
        participantMinutes: number;
    }>;
    totals: {
        meetings: number;
        attendance: number;
        participantMinutes: number;
        totalHours: number;
        avgAttendance: number;
        avgDurationMin: number;
        activeUsers: number;
        totalUsers: number;
        peakHourUtc: number | null;
    };
    peakHours: Array<{ hour: number; meetings: number }>;
    byDepartment: Array<{
        department: string;
        members: number;
        activeMembers: number;
        hostedMeetings: number;
        totalMinutes: number;
    }>;
    quality: {
        sampleCount: number;
        avgLatencyMs: number | null;
        avgPacketLossPct: number | null;
    };
};

type EnterpriseTab = 'analytics' | 'people' | 'departments' | 'policies';

export function EnterpriseWorkspace() {
    const [tab, setTab] = useState<EnterpriseTab>('analytics');
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [snapshot, setSnapshot] = useState<EnterpriseSnapshot | null>(null);

    // Analytics state
    const [days, setDays] = useState<7 | 30 | 90>(30);
    const [analytics, setAnalytics] = useState<EnterpriseAnalyticsSummary | null>(null);
    const [analyticsLoading, setAnalyticsLoading] = useState(false);

    // Single invite + CSV bulk onboarding
    const [inviteEmail, setInviteEmail] = useState('');
    const [inviteRole, setInviteRole] = useState<EnterpriseRole>('member');
    const [inviteDept, setInviteDept] = useState('');
    const [inviting, setInviting] = useState(false);
    const [csvText, setCsvText] = useState('email,role,department\n');
    const [bulkResult, setBulkResult] = useState<{ created: Array<{ id: string; email: string; joinUrl: string }>; rejected: Array<{ value: string; reason: string }> } | null>(null);
    const [latestInvite, setLatestInvite] = useState<{ id: string; email?: string; joinUrl: string } | null>(null);
    const [removingInvite, setRemovingInvite] = useState(false);
    const [resendingInviteId, setResendingInviteId] = useState<string | null>(null);

    // Directory filters
    const [roleFilter, setRoleFilter] = useState<'all' | EnterpriseRole>('all');
    const [deptFilter, setDeptFilter] = useState('all');
    const [searchMember, setSearchMember] = useState('');
    const [busyMemberId, setBusyMemberId] = useState<string | null>(null);

    // Departments / groups form
    const [groupName, setGroupName] = useState('');
    const [groupCanRecord, setGroupCanRecord] = useState(true);
    const [groupCanExternal, setGroupCanExternal] = useState(true);
    const [groupCanExport, setGroupCanExport] = useState(false);

    // Policies form
    const [allowExternalGuests, setAllowExternalGuests] = useState(true);
    const [requireWaitingRoom, setRequireWaitingRoom] = useState(false);
    const [retentionDays, setRetentionDays] = useState(365);
    const [allowedDomainsText, setAllowedDomainsText] = useState('');
    const [recordingRule, setRecordingRule] = useState<'host_only' | 'all_participants' | 'disabled'>('host_only');
    const [flagRecording, setFlagRecording] = useState(true);
    const [flagAiNotes, setFlagAiNotes] = useState(true);
    const [flagExport, setFlagExport] = useState(true);
    const [savingPolicies, setSavingPolicies] = useState(false);
    const [claiming, setClaiming] = useState(false);

    const loadSnapshot = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const data = await authFetchJson<EnterpriseSnapshot>('/api/auth/workspace/enterprise');
            setSnapshot(data);
            if (data.enterprise) {
                const p = data.enterprise.policies || {};
                const f = data.enterprise.featureFlags || {};
                setAllowExternalGuests(p.allowExternalGuests !== false);
                setRequireWaitingRoom(Boolean(p.requireWaitingRoom));
                setRetentionDays(Number(p.retentionDays || 365));
                setAllowedDomainsText(Array.isArray(p.allowedDomains) ? p.allowedDomains.join(', ') : '');
                setRecordingRule(p.defaultRecordingRule || 'host_only');
                setFlagRecording(f.recording !== false);
                setFlagAiNotes(f.aiNotes !== false);
                setFlagExport(f.analyticsExport !== false);
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to load Enterprise console.');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void loadSnapshot();
    }, [loadSnapshot]);

    useEffect(() => {
        if (!snapshot?.enterprise || tab !== 'analytics') return;
        let cancelled = false;
        setAnalyticsLoading(true);
        authFetchJson<EnterpriseAnalyticsSummary>(`/api/auth/workspace/enterprise-analytics/summary?days=${days}`)
            .then(data => {
                if (!cancelled) setAnalytics(data);
            })
            .catch(() => {
                if (!cancelled) setAnalytics(null);
            })
            .finally(() => {
                if (!cancelled) setAnalyticsLoading(false);
            });
        return () => { cancelled = true; };
    }, [snapshot?.enterprise, tab, days]);

    const handleClaimInvite = async (invitationId?: string) => {
        setClaiming(true);
        setError('');
        try {
            const res = await authFetchJson<{ workspaceName?: string; role?: string; sessionToken?: string | null }>(
                '/api/auth/workspace/enterprise/claim',
                { method: 'POST', body: JSON.stringify(invitationId ? { invitationId } : {}) },
            );
            if (res.sessionToken) setSessionToken(res.sessionToken);
            window.dispatchEvent(new Event('qsvc:entitlements-refresh'));
            setNotice(`Activated Enterprise access for ${res.workspaceName || 'your organisation'} (${res.role || 'member'}).`);
            await loadSnapshot();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to claim Enterprise invitation.');
        } finally {
            setClaiming(false);
        }
    };

    const ew = snapshot?.enterprise || null;
    const callerRole = snapshot?.callerRole || 'member';
    const isAdminOrOwner = callerRole === 'owner' || callerRole === 'admin' || callerRole === 'platform_admin';
    const canInvite = isAdminOrOwner || callerRole === 'manager';
    const removableInviteRoles: EnterpriseRole[] = callerRole === 'owner' ? ['member', 'manager', 'admin', 'owner']
        : callerRole === 'admin' ? ['member', 'manager']
        : callerRole === 'manager' ? ['member'] : [];

    const departments = useMemo(() => {
        const set = new Set<string>();
        snapshot?.members.forEach(m => set.add(m.department || 'General'));
        snapshot?.groups.forEach(g => set.add(g.name));
        return [...set].sort();
    }, [snapshot?.members, snapshot?.groups]);

    const filteredMembers = useMemo(() => {
        const q = searchMember.trim().toLowerCase();
        return (snapshot?.members || []).filter(m => {
            if (roleFilter !== 'all' && m.role !== roleFilter) return false;
            if (deptFilter !== 'all' && (m.department || 'General') !== deptFilter) return false;
            if (q && !m.email.toLowerCase().includes(q) && !m.displayName.toLowerCase().includes(q)) return false;
            return true;
        });
    }, [snapshot?.members, roleFilter, deptFilter, searchMember]);

    const handleSingleInvite = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!inviteEmail.trim()) return;
        setInviting(true);
        setError('');
        setNotice('');
        setLatestInvite(null);
        try {
            const res = await authFetchJson<{
                mode?: 'added' | 'invited';
                accountExists?: boolean;
                member?: { id: string; email: string; role: string };
                invitation?: { id: string; email: string; joinUrl: string };
                emailDelivery?: 'sent' | 'failed' | 'disabled';
            }>('/api/auth/workspace/enterprise/members', {
                method: 'POST',
                body: JSON.stringify({
                    email: inviteEmail.trim(),
                    role: inviteRole,
                    department: inviteDept.trim() || null,
                }),
            });
            setInviteEmail('');
            setInviteDept('');
            if (res.mode === 'added' && res.member) {
                setNotice(`Added ${res.member.email} directly to Enterprise (${res.member.role}).`);
            } else if (res.invitation) {
                setLatestInvite(res.invitation);
                const claimHint = res.accountExists
                    ? 'They already have a QS-VC account and can accept with one click on sign-in or via the link below.'
                    : 'Share the link below or let them create an account from their invite email to activate their license.';
                setNotice(
                    res.emailDelivery === 'sent'
                        ? `Invitation email sent to ${res.invitation.email}. ${claimHint}`
                        : res.emailDelivery === 'failed'
                        ? `Invitation created, but SMTP delivery failed. ${claimHint}`
                        : `Enterprise seat reserved for ${res.invitation.email}. ${claimHint}`,
                );
            }
            await loadSnapshot();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to add or invite Enterprise member.');
        } finally {
            setInviting(false);
        }
    };

    const handleBulkCsv = async (event: React.FormEvent) => {
        event.preventDefault();
        setInviting(true);
        setError('');
        setBulkResult(null);
        try {
            const res = await authFetchJson<{
                created: Array<{ id: string; email: string; joinUrl: string }>;
                rejected: Array<{ value: string; reason: string }>;
            }>('/api/auth/workspace/enterprise/invitations/bulk', {
                method: 'POST',
                body: JSON.stringify({ csv: csvText }),
            });
            setBulkResult(res);
            setNotice(`Bulk import finished: ${res.created.length} invitations created, ${res.rejected.length} skipped.`);
            await loadSnapshot();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Bulk CSV invite failed.');
        } finally {
            setInviting(false);
        }
    };

    const handleCsvFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        if (!file) return;
        const text = await file.text();
        setCsvText(text);
    };

    const handleUpdateMember = async (
        id: string,
        patch: { active?: boolean; role?: EnterpriseRole; department?: string | null },
    ) => {
        setBusyMemberId(id);
        setError('');
        try {
            await authFetchJson(`/api/auth/workspace/enterprise/members/${id}`, {
                method: 'PATCH',
                body: JSON.stringify(patch),
            });
            setNotice(patch.active === false ? 'User deactivated and active sessions revoked (history retained).' : 'Member updated.');
            await loadSnapshot();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not update member.');
        } finally {
            setBusyMemberId(null);
        }
    };

    const handleRemoveMember = async (memberId: string, email: string) => {
        setBusyMemberId(memberId);
        setError('');
        setNotice('');
        try {
            await authFetchJson(`/api/auth/workspace/enterprise/members/${encodeURIComponent(memberId)}`, {
                method: 'DELETE',
            });
            setNotice(`Removed ${email} from enterprise workspace and released their seat.`);
            await loadSnapshot();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not remove enterprise member.');
        } finally {
            setBusyMemberId(null);
        }
    };

    const handleSaveGroup = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!groupName.trim()) return;
        setError('');
        try {
            await authFetchJson('/api/auth/workspace/enterprise/groups', {
                method: 'POST',
                body: JSON.stringify({
                    name: groupName.trim(),
                    permissions: {
                        canRecord: groupCanRecord,
                        canCreateExternalMeetings: groupCanExternal,
                        canExportReports: groupCanExport,
                    },
                }),
            });
            setGroupName('');
            setNotice('Department group permissions saved.');
            await loadSnapshot();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save group.');
        }
    };

    const handleResendInvitation = async (id: string) => {
        setResendingInviteId(id);
        setError('');
        setNotice('');
        try {
            const res = await authFetchJson<{
                invitation: { id: string; email: string; joinUrl: string };
                emailDelivery?: 'sent' | 'failed' | 'disabled';
            }>(`/api/auth/workspace/enterprise/invitations/${encodeURIComponent(id)}/resend`, {
                method: 'POST',
                body: JSON.stringify({}),
            });
            setLatestInvite(res.invitation);
            setNotice(
                res.emailDelivery === 'sent'
                    ? `Fresh invitation email sent to ${res.invitation.email}. Invite link updated below.`
                    : `Refreshed invite link for ${res.invitation.email} (${res.emailDelivery || 'ready'}). Copy the link below.`,
            );
            await loadSnapshot();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not resend Enterprise invitation.');
        } finally {
            setResendingInviteId(null);
        }
    };

    const handleRemoveInvitation = async (id: string) => {
        setRemovingInvite(true);
        setError('');
        setNotice('');
        try {
            await authFetchJson(`/api/auth/workspace/enterprise/invitations/${encodeURIComponent(id)}`, {
                method: 'DELETE',
            });
            setSnapshot(current => current ? {
                ...current,
                invitations: current.invitations.filter(invitation => invitation.id !== id),
            } : current);
            setLatestInvite(current => current?.id === id ? null : current);
            setBulkResult(current => current ? {
                ...current,
                created: current.created.filter(invitation => invitation.id !== id),
            } : current);
            setNotice('Invitation removed. Its join link can no longer be used.');
            await loadSnapshot();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not remove invitation.');
        } finally {
            setRemovingInvite(false);
        }
    };

    const handleDeleteGroup = async (groupId: string) => {
        setError('');
        try {
            await authFetchJson(`/api/auth/workspace/enterprise/groups/${groupId}`, { method: 'DELETE' });
            setNotice('Department group deleted.');
            await loadSnapshot();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not delete group.');
        }
    };

    const handleSavePolicies = async (event: React.FormEvent) => {
        event.preventDefault();
        setSavingPolicies(true);
        setError('');
        try {
            const allowedDomains = allowedDomainsText
                .split(/[\s,;]+/)
                .map(s => s.trim().toLowerCase())
                .filter(Boolean);
            await authFetchJson('/api/auth/workspace/enterprise/policies', {
                method: 'PATCH',
                body: JSON.stringify({
                    featureFlags: {
                        recording: flagRecording,
                        aiNotes: flagAiNotes,
                        analyticsExport: flagExport,
                    },
                    policies: {
                        allowExternalGuests,
                        requireWaitingRoom,
                        retentionDays: Math.max(7, Math.min(3650, retentionDays)),
                        allowedDomains,
                        defaultRecordingRule: recordingRule,
                    },
                }),
            });
            setNotice('Enterprise governance policies updated.');
            await loadSnapshot();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save policies.');
        } finally {
            setSavingPolicies(false);
        }
    };

    const modeInfo = ew ? MODE_META[ew.deploymentMode] || MODE_META.cloud : MODE_META.cloud;

    return (
        <main className="gov-page gov-theme-enterprise">
            <div className="gov-container">
                <header className="gov-topbar">
                    <div className="gov-brand-cluster">
                        <Link to="/app" className="gov-logo-link" aria-label="QS-VC Meetings">
                            <BrandLogo />
                        </Link>
                        <div className="gov-title-block">
                            <div className="gov-kicker-row">
                                <span className="gov-kicker">Enterprise Control Console</span>
                                {ew && (
                                    <span className={`gov-badge ${modeInfo.badgeClass}`}>
                                        {modeInfo.code} · {modeInfo.label}
                                    </span>
                                )}
                                {ew && (
                                    <span className="gov-badge">
                                        {RESIDENCY_LABELS[ew.dataResidencyRegion] || ew.dataResidencyRegion}
                                    </span>
                                )}
                                {ew && <span className="gov-badge">RBAC: {callerRole}</span>}
                            </div>
                            <h1 className="gov-title">{ew ? ew.name : 'Enterprise Workspace'}</h1>
                            <p className="gov-subtitle">{modeInfo.summary}</p>
                        </div>
                    </div>

                    <div className="gov-actions-row">
                        <ThemeSelect />
                        <Link className="gov-btn" to="/organisation/sso">SSO Broker</Link>
                        <Link className="gov-btn" to="/workspace">Workspace overview</Link>
                        <Link className="gov-btn gov-btn--primary" to="/app">Meetings</Link>
                    </div>
                </header>

                <StatusBanners error={error} notice={notice} onClearError={() => setError('')} onClearNotice={() => setNotice('')} />

                {loading && (
                    <section className="gov-card" aria-busy="true">
                        <p className="gov-subtitle">Loading Enterprise control plane state…</p>
                    </section>
                )}

                {!loading && !ew && snapshot?.pendingInvitation && (
                    <section className="gov-card">
                        <div className="gov-card-head">
                            <div>
                                <h2>Enterprise invitation awaiting activation</h2>
                                <p>
                                    You have an active Enterprise invitation to <strong>{snapshot.pendingInvitation.workspaceName}</strong> as{' '}
                                    <strong>{snapshot.pendingInvitation.role}</strong>. Claim access below to switch your session into this organisation.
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
                                {claiming ? 'Activating Enterprise session…' : `Accept & Open ${snapshot.pendingInvitation.workspaceName}`}
                            </button>
                        </div>
                    </section>
                )}

                {!loading && !ew && !snapshot?.pendingInvitation && (
                    <section className="gov-card">
                        <div className="gov-card-head">
                            <div>
                                <h2>Enterprise Control Console</h2>
                                <p>
                                    This workspace is provisioned per Enterprise tenant (Cloud, Hybrid, or Intranet). Ask a QS-VC Platform Admin to assign or invite your email, or sign in via your organisation’s SSO broker.
                                </p>
                            </div>
                        </div>
                        <div className="gov-actions-row">
                            <Link className="gov-btn gov-btn--primary" to="/organisation/sso">Sign in with Organisation SSO</Link>
                            <Link className="gov-btn" to="/contact?interest=Enterprise">Request Enterprise onboarding</Link>
                            <Link className="gov-btn" to="/workspace">Back to Plan Overview</Link>
                        </div>
                    </section>
                )}

                {!loading && ew && (
                    <>
                        <section className="gov-kpi-grid" aria-label="Enterprise capacity and topology">
                            <TiltCard>
                                <span className="gov-kpi-label">Licensed seats</span>
                                <span className="gov-kpi-value">
                                    <AnimatedNumber value={ew.seatsUsed} /> / {ew.seatLimit}
                                </span>
                                <SeatMeter used={ew.seatsUsed} reserved={ew.seatsReserved} limit={ew.seatLimit} />
                            </TiltCard>

                            <TiltCard>
                                <span className="gov-kpi-label">Control plane topology</span>
                                <span className="gov-kpi-value">{modeInfo.code}</span>
                                <span className="gov-kpi-note">
                                    {ew.deploymentMode === 'hybrid'
                                        ? ew.counterpartOrigin
                                            ? `Cascade: ${ew.counterpartOrigin}`
                                            : ew.hasPairingToken ? 'Edge sync pairing active' : 'Awaiting edge sync agent'
                                        : ew.deploymentMode === 'intranet'
                                            ? ew.licenseExpiresAt ? `License valid until ${new Date(ew.licenseExpiresAt).toLocaleDateString()}` : 'Signed offline license'
                                            : `Residency: ${RESIDENCY_LABELS[ew.dataResidencyRegion] || ew.dataResidencyRegion}`}
                                </span>
                            </TiltCard>

                            <TiltCard>
                                <span className="gov-kpi-label">Departments & groups</span>
                                <span className="gov-kpi-value"><AnimatedNumber value={snapshot?.groups.length || departments.length} /></span>
                                <span className="gov-kpi-note">Scoped RBAC policies enforced via RLS</span>
                            </TiltCard>

                            <TiltCard>
                                <span className="gov-kpi-label">Feature entitlements</span>
                                <div className="gov-actions-row">
                                    <span className={`gov-badge ${ew.featureFlags?.recording !== false ? 'gov-badge--success' : ''}`}>Recording</span>
                                    <span className={`gov-badge ${ew.featureFlags?.aiNotes !== false ? 'gov-badge--success' : ''}`}>AI Notes</span>
                                    <span className={`gov-badge ${ew.featureFlags?.e2ee !== false ? 'gov-badge--success' : ''}`}>E2EE</span>
                                </div>
                                <span className="gov-kpi-note">Tenant slug: {ew.slug}</span>
                            </TiltCard>
                        </section>

                        <nav className="gov-tabs" aria-label="Enterprise governance sections">
                            <button type="button" className={`gov-tab ${tab === 'analytics' ? 'is-active' : ''}`} onClick={() => setTab('analytics')}>
                                Analytics & Reports
                            </button>
                            <button type="button" className={`gov-tab ${tab === 'people' ? 'is-active' : ''}`} onClick={() => setTab('people')}>
                                Directory & Bulk CSV
                            </button>
                            <button type="button" className={`gov-tab ${tab === 'departments' ? 'is-active' : ''}`} onClick={() => setTab('departments')}>
                                Departments & Groups
                            </button>
                            <button type="button" className={`gov-tab ${tab === 'policies' ? 'is-active' : ''}`} onClick={() => setTab('policies')}>
                                Policies, SSO & Audit
                            </button>
                        </nav>

                        {tab === 'analytics' && (
                            <div className="gov-stack">
                                <section className="gov-card">
                                    <div className="gov-card-head">
                                        <div>
                                            <h2>Enterprise usage & quality telemetry</h2>
                                            <p>Scoped analytics across your tenant sessions, departments, peak UTC hours, and call quality.</p>
                                        </div>
                                        <div className="gov-actions-row">
                                            <TimeWindowFilter days={days} onChange={setDays} />
                                            {analytics && (
                                                <button
                                                    type="button"
                                                    className="gov-btn gov-btn--compact"
                                                    onClick={() => downloadCsvReport(
                                                        `enterprise-${ew.slug}-analytics-${days}d.csv`,
                                                        ['Day', 'Meetings', 'Attendance', 'ParticipantMinutes', 'Incomplete'],
                                                        analytics.daily.map(d => [d.day, d.meetings, d.attendance, d.participantMinutes, d.incompleteMeetings]),
                                                    )}
                                                >
                                                    Export CSV
                                                </button>
                                            )}
                                            <button type="button" className="gov-btn gov-btn--compact" onClick={() => window.print()}>
                                                Print / PDF
                                            </button>
                                        </div>
                                    </div>

                                    {analyticsLoading && <p className="gov-subtitle">Loading Enterprise analytics…</p>}

                                    {!analyticsLoading && analytics && (
                                        <>
                                            <div className="gov-kpi-grid">
                                                <TiltCard>
                                                    <span className="gov-kpi-label">Meetings ({days}d)</span>
                                                    <span className="gov-kpi-value"><AnimatedNumber value={analytics.totals.meetings} /></span>
                                                    <span className="gov-kpi-note">{analytics.totals.totalHours} meeting hours</span>
                                                </TiltCard>
                                                <TiltCard>
                                                    <span className="gov-kpi-label">Avg attendance & length</span>
                                                    <span className="gov-kpi-value">{analytics.totals.avgAttendance} peers</span>
                                                    <span className="gov-kpi-note">Avg duration {analytics.totals.avgDurationMin} min</span>
                                                </TiltCard>
                                                <TiltCard>
                                                    <span className="gov-kpi-label">Peak hour (UTC)</span>
                                                    <span className="gov-kpi-value">
                                                        {analytics.totals.peakHourUtc !== null
                                                            ? `${String(analytics.totals.peakHourUtc).padStart(2, '0')}:00`
                                                            : '—'}
                                                    </span>
                                                    <span className="gov-kpi-note">{analytics.totals.activeUsers} active workspace members</span>
                                                </TiltCard>
                                                <TiltCard>
                                                    <span className="gov-kpi-label">Call quality (WebRTC)</span>
                                                    <span className="gov-kpi-value">
                                                        {analytics.quality.avgLatencyMs !== null ? `${analytics.quality.avgLatencyMs} ms` : 'Waiting telemetry'}
                                                    </span>
                                                    <span className="gov-kpi-note">
                                                        {analytics.quality.sampleCount > 0
                                                            ? `Packet loss ${analytics.quality.avgPacketLossPct ?? 0}% (${analytics.quality.sampleCount} samples)`
                                                            : 'Latency & packet loss populate after WebRTC sessions'}
                                                    </span>
                                                </TiltCard>
                                            </div>

                                            <div className="gov-two-col">
                                                <div className="gov-card">
                                                    <div className="gov-card-head">
                                                        <h3>Meetings per day</h3>
                                                    </div>
                                                    <InteractiveDailyChart
                                                        title="Enterprise daily meetings"
                                                        points={analytics.daily.map(d => ({
                                                            day: d.day,
                                                            meetings: d.meetings,
                                                            secondaryValue: d.attendance,
                                                            secondaryLabel: 'participants',
                                                        }))}
                                                    />
                                                </div>

                                                <div className="gov-card">
                                                    <div className="gov-card-head">
                                                        <h3>Peak hours distribution</h3>
                                                    </div>
                                                    <PeakHoursHistogram buckets={analytics.peakHours} />
                                                </div>
                                            </div>

                                            <div className="gov-card">
                                                <div className="gov-card-head">
                                                    <div>
                                                        <h3>Adoption by department</h3>
                                                        <p>Active licensed members and hosted sessions across departments.</p>
                                                    </div>
                                                </div>
                                                <div className="gov-stack">
                                                    {analytics.byDepartment.map(dept => {
                                                        const pct = analytics.totals.totalUsers > 0
                                                            ? Math.round((dept.activeMembers / analytics.totals.totalUsers) * 100)
                                                            : 0;
                                                        return (
                                                            <div key={dept.department} className="gov-dept-row">
                                                                <div className="gov-dept-meta">
                                                                    <strong>{dept.department}</strong>
                                                                    <span>
                                                                        {dept.activeMembers}/{dept.members} active · {dept.hostedMeetings} meetings · {dept.totalMinutes} min
                                                                    </span>
                                                                </div>
                                                                <SeatMeter
                                                                    used={pct}
                                                                    limit={100}
                                                                    label={`${dept.department} share`}
                                                                    legendText={`${pct}% of organization directory`}
                                                                />
                                                            </div>
                                                        );
                                                    })}
                                                    {!analytics.byDepartment.length && (
                                                        <p className="gov-subtitle">Assign departments to workspace members to view adoption breakdowns.</p>
                                                    )}
                                                </div>
                                            </div>
                                        </>
                                    )}
                                </section>
                            </div>
                        )}

                        {tab === 'people' && (
                            <div className="gov-stack">
                                {canInvite && (
                                    <div className="gov-asymmetric-grid">
                                        <section className="gov-card">
                                            <div className="gov-card-head">
                                                <div>
                                                    <h2>Add or invite member (RBAC)</h2>
                                                    <p>Same-tenant or previously removed members activate immediately; new or external accounts receive a single-use license invite.</p>
                                                </div>
                                            </div>
                                            <form className="gov-stack" onSubmit={handleSingleInvite}>
                                                <div className="gov-form-grid">
                                                    <div className="gov-field">
                                                        <label htmlFor="ew-invite-email">Email</label>
                                                        <input
                                                            id="ew-invite-email"
                                                            type="email"
                                                            className="gov-input"
                                                            placeholder="user@enterprise.org"
                                                            value={inviteEmail}
                                                            onChange={e => setInviteEmail(e.target.value)}
                                                            required
                                                        />
                                                    </div>
                                                    <div className="gov-field">
                                                        <label htmlFor="ew-invite-role">Role</label>
                                                        <select
                                                            id="ew-invite-role"
                                                            className="gov-select"
                                                            value={inviteRole}
                                                            onChange={e => setInviteRole(e.target.value as EnterpriseRole)}
                                                        >
                                                            <option value="member">Member</option>
                                                            {isAdminOrOwner && <option value="manager">Manager</option>}
                                                            {callerRole === 'owner' && <option value="admin">Admin</option>}
                                                            {callerRole === 'owner' && <option value="owner">Owner</option>}
                                                        </select>
                                                    </div>
                                                    <div className="gov-field">
                                                        <label htmlFor="ew-invite-dept">Department</label>
                                                        <input
                                                            id="ew-invite-dept"
                                                            className="gov-input"
                                                            placeholder="Engineering, Finance…"
                                                            value={inviteDept}
                                                            onChange={e => setInviteDept(e.target.value)}
                                                        />
                                                    </div>
                                                </div>
                                                <div className="gov-actions-row">
                                                    <button type="submit" className="gov-btn gov-btn--primary" disabled={inviting || ew.seatsRemaining === 0}>
                                                        {inviting ? 'Processing…' : ew.seatsRemaining === 0 ? 'Seat limit reached' : 'Add / Send invite'}
                                                    </button>
                                                </div>
                                            </form>
                                            {latestInvite && <CopyCodeBox label="Invite link" value={latestInvite.joinUrl} />}
                                        </section>

                                        {isAdminOrOwner && (
                                            <section className="gov-card">
                                                <div className="gov-card-head">
                                                    <div>
                                                        <h2>Bulk CSV onboarding</h2>
                                                        <p>Upload a CSV or paste lines as <code>email,role,department</code>.</p>
                                                    </div>
                                                    <label className="gov-btn gov-btn--compact" style={{ cursor: 'pointer' }}>
                                                        Upload CSV
                                                        <input type="file" accept=".csv,.txt" hidden onChange={handleCsvFileUpload} />
                                                    </label>
                                                </div>
                                                <form className="gov-stack" onSubmit={handleBulkCsv}>
                                                    <textarea
                                                        aria-label="Bulk CSV rows"
                                                        className="gov-textarea"
                                                        value={csvText}
                                                        onChange={e => setCsvText(e.target.value)}
                                                    />
                                                    <div className="gov-actions-row">
                                                        <button
                                                            type="button"
                                                            className="gov-btn gov-btn--compact"
                                                            onClick={() => setCsvText('email,role,department\nalice@acme.test,admin,Security\nbob@acme.test,manager,Engineering')}
                                                        >
                                                            Insert sample
                                                        </button>
                                                        <button type="submit" className="gov-btn gov-btn--primary" disabled={inviting}>
                                                            Import batch
                                                        </button>
                                                    </div>
                                                </form>
                                                {bulkResult && (
                                                    <div className="gov-banner gov-banner--success">
                                                        <span>Created {bulkResult.created.length} invites · Skipped {bulkResult.rejected.length}</span>
                                                        {bulkResult.created.length > 0 && (
                                                            <button
                                                                type="button"
                                                                className="gov-btn gov-btn--compact"
                                                                onClick={() => downloadCsvReport(
                                                                    `${ew.slug}-bulk-invites.csv`,
                                                                    ['Email', 'JoinURL'],
                                                                    bulkResult.created.map(c => [c.email, c.joinUrl]),
                                                                )}
                                                            >
                                                                Download links CSV
                                                            </button>
                                                        )}
                                                    </div>
                                                )}
                                            </section>
                                        )}
                                    </div>
                                )}

                                {canInvite && snapshot && (
                                    <section className="gov-card">
                                        <div className="gov-card-head">
                                            <div>
                                                <h2>Pending invitations ({snapshot.invitations.length})</h2>
                                                <p>Existing QS-VC accounts also see a one-click claim card upon sign-in, or use the invite link directly.</p>
                                            </div>
                                        </div>
                                        {latestInvite && <CopyCodeBox label={`Invite link${latestInvite.email ? ` (${latestInvite.email})` : ''}`} value={latestInvite.joinUrl} />}
                                        {snapshot.invitations.length === 0 ? (
                                            <p className="gov-subtitle">No pending invitations.</p>
                                        ) : (
                                            <div className="gov-table-wrap">
                                                <table className="gov-table">
                                                    <thead>
                                                        <tr><th>Email</th><th>Role</th><th>Department</th><th>Expires</th><th>Action</th></tr>
                                                    </thead>
                                                    <tbody>
                                                        {snapshot.invitations.map(invitation => (
                                                            <tr key={invitation.id}>
                                                                <td className="gov-td-primary">{invitation.email}</td>
                                                                <td data-label="Role"><span className="gov-badge">{invitation.role}</span></td>
                                                                <td data-label="Department">{invitation.department || 'General'}</td>
                                                                <td data-label="Expires">{new Date(invitation.expires_at).toLocaleDateString()}</td>
                                                                <td data-label="Action">
                                                                    {removableInviteRoles.includes(invitation.role) && (
                                                                        <div className="gov-actions-row">
                                                                            <button
                                                                                type="button"
                                                                                className="gov-btn gov-btn--compact"
                                                                                disabled={resendingInviteId === invitation.id}
                                                                                onClick={() => void handleResendInvitation(invitation.id)}
                                                                            >
                                                                                {resendingInviteId === invitation.id ? 'Issuing…' : 'Resend & copy link'}
                                                                            </button>
                                                                            <InlineConfirmButton
                                                                                label="Remove"
                                                                                removeLabel={`Remove invitation for ${invitation.email}`}
                                                                                confirmLabel="Revoke link"
                                                                                busy={removingInvite}
                                                                                onConfirm={() => handleRemoveInvitation(invitation.id)}
                                                                            />
                                                                        </div>
                                                                    )}
                                                                </td>
                                                            </tr>
                                                        ))}
                                                    </tbody>
                                                </table>
                                            </div>
                                        )}
                                    </section>
                                )}

                                <section className="gov-card">
                                    <div className="gov-card-head">
                                        <div>
                                            <h2>Enterprise directory ({filteredMembers.length})</h2>
                                            <p>Deactivating revokes tokens immediately while keeping past meeting history intact.</p>
                                        </div>
                                        <div className="gov-actions-row">
                                            <input
                                                aria-label="Search enterprise members"
                                                className="gov-input"
                                                style={{ width: '210px' }}
                                                placeholder="Search name or email…"
                                                value={searchMember}
                                                onChange={e => setSearchMember(e.target.value)}
                                            />
                                            <select aria-label="Filter by role" className="gov-select" style={{ width: 'auto' }} value={roleFilter} onChange={e => setRoleFilter(e.target.value as 'all' | EnterpriseRole)}>
                                                <option value="all">All roles</option>
                                                <option value="owner">Owner</option>
                                                <option value="admin">Admin</option>
                                                <option value="manager">Manager</option>
                                                <option value="member">Member</option>
                                            </select>
                                            <select aria-label="Filter by department" className="gov-select" style={{ width: 'auto' }} value={deptFilter} onChange={e => setDeptFilter(e.target.value)}>
                                                <option value="all">All departments</option>
                                                {departments.map(d => <option key={d} value={d}>{d}</option>)}
                                            </select>
                                        </div>
                                    </div>

                                    <div className="gov-table-wrap">
                                        <table className="gov-table">
                                            <thead>
                                                <tr>
                                                    <th>Member</th>
                                                    <th>Role</th>
                                                    <th>Department</th>
                                                    <th>Status</th>
                                                    {isAdminOrOwner && <th>Actions</th>}
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {filteredMembers.map(member => (
                                                    <tr key={member.id}>
                                                        <td className="gov-td-primary">
                                                            <div className="gov-cell-stack">
                                                                <span className="gov-cell-title">{member.displayName}</span>
                                                                <span className="gov-cell-sub">{member.email}</span>
                                                            </div>
                                                        </td>
                                                        <td data-label="Role">
                                                            {isAdminOrOwner && member.role !== 'owner' ? (
                                                                <select
                                                                    aria-label={`Role for ${member.email}`}
                                                                    className="gov-select"
                                                                    style={{ width: 'auto' }}
                                                                    disabled={busyMemberId === member.id}
                                                                    value={member.role}
                                                                    onChange={e => handleUpdateMember(member.id, { role: e.target.value as EnterpriseRole })}
                                                                >
                                                                    <option value="member">Member</option>
                                                                    <option value="manager">Manager</option>
                                                                    {callerRole === 'owner' && <option value="admin">Admin</option>}
                                                                </select>
                                                            ) : (
                                                                <span className="gov-badge gov-badge--accent">{member.role}</span>
                                                            )}
                                                        </td>
                                                        <td data-label="Department">{member.department || 'General'}</td>
                                                        <td data-label="Status">
                                                            <span className={`gov-badge ${member.isActive ? 'gov-badge--success' : 'gov-badge--warn'}`}>
                                                                {member.isActive ? 'Active' : 'Deactivated'}
                                                            </span>
                                                        </td>
                                                        {isAdminOrOwner && (
                                                            <td data-label="Actions">
                                                                {member.role === 'owner' ? (
                                                                    <span className="gov-cell-sub">Owner</span>
                                                                ) : (
                                                                    <div className="gov-actions-row">
                                                                        {member.isActive ? (
                                                                            <InlineConfirmButton
                                                                                label="Deactivate"
                                                                                confirmLabel="Revoke & deactivate"
                                                                                busy={busyMemberId === member.id}
                                                                                onConfirm={() => handleUpdateMember(member.id, { active: false })}
                                                                            />
                                                                        ) : (
                                                                            <button
                                                                                type="button"
                                                                                className="gov-btn gov-btn--compact"
                                                                                disabled={busyMemberId === member.id}
                                                                                onClick={() => handleUpdateMember(member.id, { active: true })}
                                                                            >
                                                                                Reactivate
                                                                            </button>
                                                                        )}
                                                                        <InlineConfirmButton
                                                                            label="Remove"
                                                                            removeLabel={`Remove ${member.email} from workspace`}
                                                                            confirmLabel="Confirm remove"
                                                                            busy={busyMemberId === member.id}
                                                                            onConfirm={() => void handleRemoveMember(member.id, member.email)}
                                                                        />
                                                                    </div>
                                                                )}
                                                            </td>
                                                        )}
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                </section>
                            </div>
                        )}

                        {tab === 'departments' && (
                            <div className="gov-two-col">
                                {isAdminOrOwner && (
                                    <section className="gov-card">
                                        <div className="gov-card-head">
                                            <div>
                                                <h2>Create or update department group</h2>
                                                <p>Control default recording, external meeting, and report export permissions per group.</p>
                                            </div>
                                        </div>
                                        <form className="gov-stack" onSubmit={handleSaveGroup}>
                                            <div className="gov-field">
                                                <label htmlFor="ew-group-name">Department / group name</label>
                                                <input
                                                    id="ew-group-name"
                                                    className="gov-input"
                                                    placeholder="e.g. Security Engineering"
                                                    value={groupName}
                                                    onChange={e => setGroupName(e.target.value)}
                                                    required
                                                />
                                            </div>
                                            <div className="gov-checkbox-grid">
                                                <label className="gov-check-label">
                                                    <input type="checkbox" checked={groupCanRecord} onChange={e => setGroupCanRecord(e.target.checked)} />
                                                    Allow recording
                                                </label>
                                                <label className="gov-check-label">
                                                    <input type="checkbox" checked={groupCanExternal} onChange={e => setGroupCanExternal(e.target.checked)} />
                                                    External guests allowed
                                                </label>
                                                <label className="gov-check-label">
                                                    <input type="checkbox" checked={groupCanExport} onChange={e => setGroupCanExport(e.target.checked)} />
                                                    Export audit & analytics
                                                </label>
                                            </div>
                                            <div className="gov-actions-row">
                                                <button type="submit" className="gov-btn gov-btn--primary">Save department group</button>
                                            </div>
                                        </form>
                                    </section>
                                )}

                                <section className="gov-card">
                                    <div className="gov-card-head">
                                        <div>
                                            <h2>Configured groups ({snapshot?.groups.length || 0})</h2>
                                            <p>Permission profiles mapped to departments inside {ew.name}.</p>
                                        </div>
                                    </div>
                                    <div className="gov-stack">
                                        {snapshot?.groups.map(group => (
                                            <div key={group.id} className="gov-dept-row">
                                                <div className="gov-dept-meta">
                                                    <strong>{group.name}</strong>
                                                    {isAdminOrOwner && (
                                                        <InlineConfirmButton
                                                            label="Delete"
                                                            removeLabel={`Remove group ${group.name}`}
                                                            confirmLabel="Remove group"
                                                            onConfirm={() => handleDeleteGroup(group.id)}
                                                        />
                                                    )}
                                                </div>
                                                <div className="gov-actions-row">
                                                    <span className={`gov-badge ${group.permissions?.canRecord ? 'gov-badge--success' : ''}`}>
                                                        Record: {group.permissions?.canRecord ? 'On' : 'Off'}
                                                    </span>
                                                    <span className={`gov-badge ${group.permissions?.canCreateExternalMeetings ? 'gov-badge--success' : ''}`}>
                                                        External: {group.permissions?.canCreateExternalMeetings ? 'On' : 'Off'}
                                                    </span>
                                                    <span className={`gov-badge ${group.permissions?.canExportReports ? 'gov-badge--accent' : ''}`}>
                                                        Exports: {group.permissions?.canExportReports ? 'Allowed' : 'Restricted'}
                                                    </span>
                                                </div>
                                            </div>
                                        ))}
                                        {!snapshot?.groups.length && (
                                            <p className="gov-subtitle">No department groups created yet.</p>
                                        )}
                                    </div>
                                </section>
                            </div>
                        )}

                        {tab === 'policies' && (
                            <div className="gov-two-col">
                                <section className="gov-card">
                                    <div className="gov-card-head">
                                        <div>
                                            <h2>Security, retention & feature flags</h2>
                                            <p>Governance controls enforced across {modeInfo.code}.</p>
                                        </div>
                                        <Link className="gov-btn gov-btn--compact" to="/organisation/sso">Configure OIDC / SAML</Link>
                                    </div>
                                    <form className="gov-stack" onSubmit={handleSavePolicies}>
                                        <div className="gov-form-grid">
                                            <div className="gov-field">
                                                <label htmlFor="ew-retention">Retention period (days)</label>
                                                <input
                                                    id="ew-retention"
                                                    type="number"
                                                    min={7}
                                                    max={3650}
                                                    disabled={!isAdminOrOwner}
                                                    className="gov-input"
                                                    value={retentionDays}
                                                    onChange={e => setRetentionDays(Number(e.target.value) || 365)}
                                                />
                                            </div>
                                            <div className="gov-field">
                                                <label htmlFor="ew-rec-rule">Default recording rule</label>
                                                <select
                                                    id="ew-rec-rule"
                                                    className="gov-select"
                                                    disabled={!isAdminOrOwner}
                                                    value={recordingRule}
                                                    onChange={e => setRecordingRule(e.target.value as 'host_only' | 'all_participants' | 'disabled')}
                                                >
                                                    <option value="host_only">Host initiates only</option>
                                                    <option value="all_participants">Participants may record with notice</option>
                                                    <option value="disabled">Disabled tenant-wide</option>
                                                </select>
                                            </div>
                                        </div>
                                        <div className="gov-field">
                                            <label htmlFor="ew-domains">Allowed email domains (comma-separated)</label>
                                            <input
                                                id="ew-domains"
                                                className="gov-input"
                                                disabled={!isAdminOrOwner}
                                                placeholder="acme.com, acme.in"
                                                value={allowedDomainsText}
                                                onChange={e => setAllowedDomainsText(e.target.value)}
                                            />
                                        </div>
                                        <div className="gov-checkbox-grid">
                                            <label className="gov-check-label">
                                                <input type="checkbox" disabled={!isAdminOrOwner} checked={allowExternalGuests} onChange={e => setAllowExternalGuests(e.target.checked)} />
                                                External guests allowed
                                            </label>
                                            <label className="gov-check-label">
                                                <input type="checkbox" disabled={!isAdminOrOwner} checked={requireWaitingRoom} onChange={e => setRequireWaitingRoom(e.target.checked)} />
                                                Mandatory waiting room
                                            </label>
                                            <label className="gov-check-label">
                                                <input type="checkbox" disabled={!isAdminOrOwner} checked={flagRecording} onChange={e => setFlagRecording(e.target.checked)} />
                                                Cloud / Edge Recording
                                            </label>
                                            <label className="gov-check-label">
                                                <input type="checkbox" disabled={!isAdminOrOwner} checked={flagAiNotes} onChange={e => setFlagAiNotes(e.target.checked)} />
                                                AI Meeting Summary
                                            </label>
                                            <label className="gov-check-label">
                                                <input type="checkbox" disabled={!isAdminOrOwner} checked={flagExport} onChange={e => setFlagExport(e.target.checked)} />
                                                CSV / PDF Analytics Exports
                                            </label>
                                        </div>
                                        {isAdminOrOwner && (
                                            <div className="gov-actions-row">
                                                <button type="submit" className="gov-btn gov-btn--primary" disabled={savingPolicies}>
                                                    {savingPolicies ? 'Saving…' : 'Save tenant policies'}
                                                </button>
                                            </div>
                                        )}
                                    </form>
                                </section>

                                <section className="gov-card">
                                    <div className="gov-card-head">
                                        <div>
                                            <h2>Enterprise audit trail</h2>
                                            <p>Immutable admin actions for user access, policy updates, and tenant lifecycle.</p>
                                        </div>
                                    </div>
                                    <div className="gov-table-wrap">
                                        <table className="gov-table">
                                            <thead>
                                                <tr>
                                                    <th>Action</th>
                                                    <th>Actor</th>
                                                    <th>Target</th>
                                                    <th>When</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {snapshot?.audit.map(row => (
                                                    <tr key={row.id}>
                                                        <td className="gov-td-primary">{row.action.replace(/_/g, ' ')}</td>
                                                        <td data-label="Actor">{row.actor_email || 'Platform Control'}</td>
                                                        <td data-label="Target">{row.target_email || '—'}</td>
                                                        <td data-label="When">{new Date(row.created_at).toLocaleString()}</td>
                                                    </tr>
                                                ))}
                                                {!snapshot?.audit.length && (
                                                    <tr><td colSpan={4}><span className="gov-subtitle">No audit events recorded yet.</span></td></tr>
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

export function EnterpriseEnrollment() {
    return (
        <WorkspaceEnrollment
            themeClass="gov-theme-enterprise"
            title="Enterprise Workspace Enrollment"
            pendingMessage="Verifying your enterprise enrollment…"
            acceptEndpoint="/api/auth/workspace/enterprise/accept"
            successFormat={role => `Enterprise workspace activated (role: ${role}).`}
            dashboardPath="/enterprise"
            dashboardLabel="Open Enterprise Console"
            acceptPath="/enterprise/accept"
        />
    );
}

export default EnterpriseWorkspace;
