/**
 * Admin Dashboard — Real-time monitoring, user management, and analytics.
 */
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import OrganisationBranding from '../components/OrganisationBranding';
import AdminMeetingControls from '../components/AdminMeetingControls';
import AdminSsoPanel from '../components/AdminSsoPanel';
import AdminIntranetUpdatesPanel from '../components/AdminIntranetUpdatesPanel';
import DownloadLeads from '../components/DownloadLeads';
import AdminAnalytics from '../components/AdminAnalytics';
import AnimatedNumber from '../components/AnimatedNumber';
import ThemeSelect from '../components/ThemeSelect';
import BrandLogo from '../components/BrandLogo';
import EnterpriseAccessTerms from '../components/EnterpriseAccessTerms';
import { AUTH_API, clearSession, getToken } from '../lib/session';
import { useSession } from '../lib/use-session';
import { downloadCsvRows } from '../lib/activity-reports';
import { AdminBusinessDirectory, AdminEnterpriseDirectory } from '../components/AdminTenantGovernance';
import { InlineConfirmButton } from '../components/GovernanceUi';
import '../styles/admin-workspace.css';

interface UserRecord {
    id: string;
    email: string;
    displayName: string;
    phoneNumber: string | null;
    tenantId?: string;
    tenantName?: string | null;
    enterpriseRole?: string | null;
    enterpriseStatus?: string | null;
    businessWorkspaceId?: string | null;
    businessWorkspaceName?: string | null;
    businessWorkspaceRole?: string | null;
    planSource?: 'checkout' | 'admin_assigned' | 'workspace_team' | 'free';
    role: 'admin' | 'user' | 'guest';
    plan: string;
    planStatus: string;
    billingProvider: 'razorpay' | 'paypal' | 'cashfree' | null;
    billingStatus: string | null;
    subscriptionEndsAt: string | null;
    billingAmount: string | null;
    billingCurrency: string | null;
    createdAt: string;
    lastLogin: string;
    meetingCount: number;
    status: 'active' | 'suspended' | 'invited';
}

type UserDirectory = { totalUsers: number; total: number; planCounts: Record<string, number>; users: UserRecord[] };
type UserSortField = 'displayName' | 'role' | 'plan' | 'status' | 'createdAt' | 'lastLogin' | 'meetingCount';

const USER_PAGE_SIZE = 50;
const userPlanLabels: Record<string, string> = {
    admin: 'Admin', guest: 'Free', basic_trial: 'Basic trial', business_trial: 'Business trial', starter_trial: 'Starter trial', pro_trial: 'Pro trial', trial_expired: 'Trial expired',
    basic: 'Basic', starter: 'Starter', pro: 'Pro', business: 'Business', paid_expired: 'Expired', enterprise: 'Enterprise',
};

function formatBillingAmount(amount: string, currency: string) {
    const value = Number(amount);
    if (!Number.isFinite(value)) return `${currency} ${amount}`;
    try { return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(value); }
    catch { return `${currency} ${value.toFixed(2)}`; }
}

type TabName = 'overview' | 'meetings' | 'users' | 'recordings' | 'leads' | 'sso' | 'updates' | 'system' | 'enterprises' | 'business';
type DeploymentMode = 'hosted-online' | 'onprem-intranet' | 'onprem-online';
type AdminDeployment = {
    mode: DeploymentMode;
    publicMeetingOrigin: string | null;
    ssoConfigured: boolean;
    localAiEnabled: boolean;
    canIssueLicense: boolean;
};
const deploymentLabels: Record<DeploymentMode, string> = {
    'hosted-online': 'Online website',
    'onprem-intranet': 'On-prem intranet',
    'onprem-online': 'On-prem online',
};
const tabs: { id: TabName; label: string; icon: string }[] = [
    { id: 'overview', label: 'Overview', icon: 'dashboard' },
    { id: 'meetings', label: 'Conference control', icon: 'videocam' },
    { id: 'enterprises', label: 'Enterprises', icon: 'domain' },
    { id: 'business', label: 'Business teams', icon: 'groups' },
    { id: 'users', label: 'Accounts', icon: 'group' },
    { id: 'recordings', label: 'Recordings', icon: 'video_library' },
    { id: 'leads', label: 'Download leads', icon: 'contact_mail' },
    { id: 'sso', label: 'Single sign-on', icon: 'verified_user' },
    { id: 'updates', label: 'Updates & air-gap', icon: 'system_update_alt' },
    { id: 'system', label: 'Deployment settings', icon: 'settings' },
];

function isAdminDeployment(value: AdminDeployment | undefined): value is AdminDeployment {
    return Boolean(value && Object.prototype.hasOwnProperty.call(deploymentLabels, value.mode) &&
        typeof value.ssoConfigured === 'boolean' && typeof value.localAiEnabled === 'boolean' &&
        typeof value.canIssueLicense === 'boolean' &&
        (value.publicMeetingOrigin === null || (typeof value.publicMeetingOrigin === 'string' && value.publicMeetingOrigin.startsWith('https://'))));
}

function AdminDashboard({ deployment }: { deployment: AdminDeployment }) {
    const navigate = useNavigate();
    const hosted = deployment.mode === 'hosted-online';
    const internetOnPrem = deployment.mode === 'onprem-online';
    const label = deploymentLabels[deployment.mode];

    const [railCollapsed, setRailCollapsed] = useState(false);
    const navRef = useRef<HTMLElement | null>(null);
    const [users, setUsers] = useState<UserRecord[]>([]);
    const [totalUsers, setTotalUsers] = useState<number | null>(null);
    const [recordingCode, setRecordingCode] = useState('');
    const [publicCode, setPublicCode] = useState('');
    const [activeTab, setActiveTab] = useState<TabName>('overview');

    const [userSearch, setUserSearch] = useState('');
    const [userRoleFilter, setUserRoleFilter] = useState<string>('all');
    const [userPlanFilter, setUserPlanFilter] = useState<string>('all');
    const [userSearchQuery, setUserSearchQuery] = useState('');
    const [userPage, setUserPage] = useState(0);
    const [usersTotal, setUsersTotal] = useState(0);
    const [planCounts, setPlanCounts] = useState<Record<string, number>>({});
    const [userDirectoryError, setUserDirectoryError] = useState('');
    const [userDirectoryLoading, setUserDirectoryLoading] = useState(false);
    const [directoryAttempt, setDirectoryAttempt] = useState(0);

    // Interactive table sorting, row inspection, and quick prefill to EnterpriseAccessTerms
    const [userSort, setUserSort] = useState<{ field: UserSortField; dir: 'asc' | 'desc' }>({
        field: 'createdAt',
        dir: 'desc',
    });
    const [inspectedUserId, setInspectedUserId] = useState<string | null>(null);
    const [accessPrefill, setAccessPrefill] = useState<{ email: string; signal: number }>({ email: '', signal: 0 });
    const [assignPlanTarget, setAssignPlanTarget] = useState<string>('business');
    const [assignSeatLimit, setAssignSeatLimit] = useState<number>(25);
    const [assignTeamName, setAssignTeamName] = useState<string>('');
    const [assignTenantId, setAssignTenantId] = useState<string>('');
    const [enterpriseTenants, setEnterpriseTenants] = useState<Array<{ tenantId: string; name: string; slug: string }>>([]);
    const [assignBusy, setAssignBusy] = useState(false);
    const [assignMessage, setAssignMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
    const [accountActionBusyId, setAccountActionBusyId] = useState<string | null>(null);
    const [accountActionMessage, setAccountActionMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

    const openAccountDrawer = (u: UserRecord) => {
        if (inspectedUserId === u.id) {
            setInspectedUserId(null);
            return;
        }
        setInspectedUserId(u.id);
        setAssignMessage(null);
        setAccountActionMessage(null);
        const normalizedPlan = ['free', 'basic', 'starter', 'pro', 'business_trial', 'business', 'business_plus', 'enterprise'].includes(u.plan)
            ? u.plan
            : (u.plan === 'guest' ? 'free' : 'business');
        setAssignPlanTarget(normalizedPlan);
        setAssignTeamName(u.businessWorkspaceName || `${u.displayName} Team`);
        setAssignSeatLimit(normalizedPlan === 'business_trial' ? 5 : normalizedPlan === 'business_plus' ? 100 : 25);
        setAssignTenantId(u.enterpriseRole ? (u.tenantId || '') : '');
        if (!enterpriseTenants.length) {
            const token = getToken();
            fetch(`${AUTH_API}/api/auth/workspace/enterprise/tenants`, { headers: { Authorization: `Bearer ${token}` } })
                .then(r => (r.ok ? r.json() : null))
                .then(data => {
                    if (Array.isArray(data?.tenants)) {
                        setEnterpriseTenants(data.tenants.map((t: { tenantId: string; name: string; slug: string }) => ({
                            tenantId: t.tenantId,
                            name: t.name,
                            slug: t.slug,
                        })));
                    }
                })
                .catch(() => {});
        }
    };

    const handleAssignUserPlan = async (u: UserRecord) => {
        setAssignBusy(true);
        setAssignMessage(null);
        try {
            const token = getToken();
            const res = await fetch(`${AUTH_API}/api/auth/admin/users/${encodeURIComponent(u.id)}/plan`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                body: JSON.stringify({
                    plan: assignPlanTarget,
                    ...(assignPlanTarget.startsWith('business') ? {
                        seatLimit: Number(assignSeatLimit) || 25,
                        ...(assignTeamName.trim() ? { teamName: assignTeamName.trim() } : {}),
                    } : {}),
                    ...(assignPlanTarget === 'enterprise' && assignTenantId ? { tenantId: assignTenantId } : {}),
                }),
            });
            const body = await res.json().catch(() => ({}));
            if (!res.ok) {
                setAssignMessage({ kind: 'err', text: typeof body?.error === 'string' ? body.error : `Could not assign plan (${res.status})` });
                return;
            }
            setAssignMessage({ kind: 'ok', text: `Plan linked (${assignPlanTarget.replace(/_/g, ' ')}) and workspace synced.` });
            setDirectoryAttempt(prev => prev + 1);
        } catch {
            setAssignMessage({ kind: 'err', text: 'Failed to connect to plan service.' });
        } finally {
            setAssignBusy(false);
        }
    };

    const handleToggleUserStatus = async (u: UserRecord, active: boolean) => {
        setAccountActionBusyId(u.id);
        setAccountActionMessage(null);
        try {
            const token = getToken();
            const res = await fetch(`${AUTH_API}/api/auth/admin/users/${encodeURIComponent(u.id)}/status`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                body: JSON.stringify({ active }),
            });
            const body = await res.json().catch(() => ({}));
            if (!res.ok) {
                setAccountActionMessage({ kind: 'err', text: typeof body?.error === 'string' ? body.error : `Could not update status (${res.status})` });
                return;
            }
            setUsers(current => current.map(item => item.id === u.id ? { ...item, status: active ? 'active' : 'suspended' } : item));
            setAccountActionMessage({ kind: 'ok', text: active ? `Reactivated ${u.email}.` : `Suspended ${u.email} and cleared active sessions.` });
            setDirectoryAttempt(prev => prev + 1);
        } catch {
            setAccountActionMessage({ kind: 'err', text: 'Failed to update account status.' });
        } finally {
            setAccountActionBusyId(null);
        }
    };

    const handleDeleteUser = async (u: UserRecord) => {
        setAccountActionBusyId(u.id);
        setAccountActionMessage(null);
        try {
            const token = getToken();
            const res = await fetch(`${AUTH_API}/api/auth/admin/users/${encodeURIComponent(u.id)}`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${token}` },
            });
            const body = await res.json().catch(() => ({}));
            if (!res.ok) {
                setAccountActionMessage({ kind: 'err', text: typeof body?.error === 'string' ? body.error : `Could not remove user (${res.status})` });
                return;
            }
            setUsers(current => current.filter(item => item.id !== u.id));
            setUsersTotal(total => Math.max(0, total - 1));
            setInspectedUserId(null);
            setDirectoryAttempt(prev => prev + 1);
        } catch {
            setAccountActionMessage({ kind: 'err', text: 'Failed to remove user account.' });
        } finally {
            setAccountActionBusyId(null);
        }
    };

    useEffect(() => {
        const raf = window.requestAnimationFrame(() => {
            const activeButton = navRef.current?.querySelector<HTMLButtonElement>('[aria-current="page"]');
            activeButton?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'auto' });
        });
        return () => window.cancelAnimationFrame(raf);
    }, [activeTab]);

    useEffect(() => {
        const timer = window.setTimeout(() => { setUserSearchQuery(userSearch); setUserPage(0); }, 250);
        return () => window.clearTimeout(timer);
    }, [userSearch]);

    useEffect(() => {
        if (activeTab !== 'users') return;
        const controller = new AbortController();
        const token = getToken();
        setUserDirectoryLoading(true);
        setUserDirectoryError('');
        const query = new URLSearchParams({
            limit: String(USER_PAGE_SIZE), offset: String(userPage * USER_PAGE_SIZE),
            search: userSearchQuery, role: userRoleFilter,
        });
        if (userPlanFilter !== 'all') query.set('plan', userPlanFilter);
        fetch(`${AUTH_API}/api/auth/admin/users?${query}`, {
            headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        }).then(async response => {
            if (response.status === 401) { clearSession(token); return null; }
            if (!response.ok) throw new Error('The admin account directory is unavailable.');
            return await response.json() as Partial<UserDirectory>;
        }).then(data => {
            if (!data || controller.signal.aborted || getToken() !== token) return;
            setUsers(Array.isArray(data?.users) ? data.users : []);
            setUsersTotal(Number(data?.total) || 0);
            setPlanCounts(data?.planCounts && typeof data.planCounts === 'object' ? data.planCounts : {});
            setTotalUsers(typeof data?.totalUsers === 'number' ? data.totalUsers : 0);
            setUserDirectoryError('');
        }).catch(() => {
            if (controller.signal.aborted) return;
            setUserDirectoryError('The account directory is unavailable.');
        }).finally(() => { if (!controller.signal.aborted) setUserDirectoryLoading(false); });
        return () => controller.abort();
    }, [activeTab, directoryAttempt, userPage, userPlanFilter, userRoleFilter, userSearchQuery]);

    const sortedUsers = useMemo(() => {
        const factor = userSort.dir === 'asc' ? 1 : -1;
        return [...users].sort((a, b) => {
            if (userSort.field === 'meetingCount') return ((Number(a.meetingCount) || 0) - (Number(b.meetingCount) || 0)) * factor;
            if (userSort.field === 'createdAt' || userSort.field === 'lastLogin') {
                const ta = a[userSort.field] ? (Date.parse(a[userSort.field]) || 0) : 0;
                const tb = b[userSort.field] ? (Date.parse(b[userSort.field]) || 0) : 0;
                return (ta - tb) * factor;
            }
            if (userSort.field === 'plan') {
                const la = userPlanLabels[a.plan] || a.plan || '';
                const lb = userPlanLabels[b.plan] || b.plan || '';
                return la.localeCompare(lb) * factor;
            }
            return (a[userSort.field] ?? '').localeCompare(b[userSort.field] ?? '') * factor;
        });
    }, [users, userSort]);

    const activePlanChips = useMemo(() => {
        return Object.entries(userPlanLabels)
            .filter(([key]) => (planCounts[key] || 0) > 0 || userPlanFilter === key)
            .sort((a, b) => (planCounts[b[0]] || 0) - (planCounts[a[0]] || 0));
    }, [planCounts, userPlanFilter]);

    const toggleUserSort = (field: UserSortField) => {
        setUserSort(prev =>
            prev.field === field
                ? { field, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
                : { field, dir: field === 'meetingCount' || field === 'createdAt' || field === 'lastLogin' ? 'desc' : 'asc' },
        );
    };

    const currentTabTitle = activeTab === 'overview' ? 'Admin overview' : tabs.find(tab => tab.id === activeTab)?.label;
    const totalPages = Math.max(1, Math.ceil(usersTotal / USER_PAGE_SIZE));

    return (
        <div
            className={`admin-dashboard admin-workspace${railCollapsed ? ' is-rail-collapsed' : ''}`}
            data-profile={deployment.mode}
        >
            <aside className="admin-workspace-rail" aria-label="Admin sidebar navigation">
                <div className="admin-rail-brand-row">
                    <Link to="/app" className="admin-logo" aria-label="QS-VC meetings">
                        <BrandLogo iconOnly={railCollapsed} />
                    </Link>
                    <button
                        type="button"
                        className="admin-rail-toggle"
                        aria-label={railCollapsed ? 'Expand sidebar navigation' : 'Collapse sidebar navigation'}
                        aria-expanded={!railCollapsed}
                        title={railCollapsed ? 'Expand navigation' : 'Collapse navigation'}
                        onClick={() => setRailCollapsed(prev => !prev)}
                    >
                        <span className="mi mi-sm" aria-hidden="true">{railCollapsed ? 'chevron_right' : 'chevron_left'}</span>
                    </button>
                </div>

                <nav ref={navRef} className="admin-nav" aria-label="Admin sections">
                    {tabs.filter(tab => hosted || tab.id !== 'leads').map(tab => (
                        <button
                            key={tab.id}
                            type="button"
                            aria-current={activeTab === tab.id ? 'page' : undefined}
                            aria-label={tab.label}
                            title={tab.label}
                            className={`admin-nav-btn ${activeTab === tab.id ? 'active' : ''}`}
                            onClick={() => setActiveTab(tab.id)}
                        >
                            <span className="mi mi-sm" aria-hidden="true">{tab.icon}</span>
                            <span className="admin-nav-label">{tab.label}</span>
                        </button>
                    ))}
                </nav>

                {!railCollapsed && (
                    <div className="admin-rail-footer">
                        <span className="admin-rail-profile-kicker">Environment</span>
                        <span className="admin-rail-profile-val">{label}</span>
                    </div>
                )}
            </aside>

            <div className="admin-workspace-body">
                <header className="admin-header">
                    <div className="admin-workspace-title">
                        <h1>{currentTabTitle}</h1>
                        <span className="admin-deployment-label">{label}</span>
                    </div>
                    <div className="admin-header-actions">
                        <ThemeSelect />
                        <Link className="admin-btn admin-btn--secondary" to="/schedule">
                            <span className="mi mi-sm" aria-hidden="true">calendar_today</span>
                            Schedule
                        </Link>
                        <Link className="admin-btn admin-btn--primary" to="/app">
                            Meetings workspace
                            <span className="mi mi-sm" aria-hidden="true">arrow_forward</span>
                        </Link>
                    </div>
                </header>

                <main className="admin-content" id="admin-workspace-content">
                    {activeTab === 'enterprises' && <AdminEnterpriseDirectory />}
                    {activeTab === 'business' && <AdminBusinessDirectory />}
                    {hosted && activeTab === 'leads' && <DownloadLeads />}
                    {activeTab === 'overview' && <AdminAnalytics hosted={hosted} onManageAccess={() => setActiveTab('users')} />}
                    {activeTab === 'meetings' && <AdminMeetingControls />}
                    {activeTab === 'sso' && <AdminSsoPanel />}
                    {activeTab === 'updates' && <AdminIntranetUpdatesPanel hosted={hosted} />}

                    {activeTab === 'users' && (
                        <div className="admin-users">
                            <EnterpriseAccessTerms
                                canIssueLicense={hosted && deployment.canIssueLicense}
                                prefillEmail={accessPrefill.email}
                                prefillSignal={accessPrefill.signal}
                            />

                            <div className="tab-header">
                                <div>
                                    <h2>Account directory</h2>
                                    <p>Click any column header to sort or select an account row to inspect details and subscription terms.</p>
                                </div>
                                <div className="admin-users-header-actions">
                                    <span className="badge">
                                        {totalUsers === null ? 'Account count unavailable' : <><AnimatedNumber value={totalUsers} /> total users</>}
                                    </span>
                                    <button
                                        type="button"
                                        className="admin-btn admin-btn--secondary admin-btn--compact"
                                        disabled={!sortedUsers.length}
                                        onClick={() => downloadCsvRows(
                                            `qsvc-accounts-${new Date().toISOString().slice(0, 10)}.csv`,
                                            [
                                                ['Name', 'Email', 'Phone', 'Role', 'Plan', 'Plan status', 'Status', 'Joined', 'Last login', 'Meetings'],
                                                ...sortedUsers.map(u => [
                                                    u.displayName,
                                                    u.email,
                                                    u.phoneNumber || '',
                                                    u.role,
                                                    userPlanLabels[u.plan] || u.plan,
                                                    u.planStatus || '',
                                                    u.status,
                                                    u.createdAt,
                                                    u.lastLogin || '',
                                                    u.meetingCount,
                                                ]),
                                            ],
                                        )}
                                    >
                                        <span className="mi mi-sm" aria-hidden="true">download</span>
                                        Export CSV
                                    </button>
                                </div>
                            </div>

                            {activePlanChips.length > 0 && (
                                <div className="admin-plan-chips" role="group" aria-label="Quick filter by plan">
                                    <button
                                        type="button"
                                        className={`admin-plan-chip ${userPlanFilter === 'all' ? 'is-active' : ''}`}
                                        aria-pressed={userPlanFilter === 'all'}
                                        onClick={() => { setUserPlanFilter('all'); setUserPage(0); }}
                                    >
                                        <span>All plans</span>
                                        <strong><AnimatedNumber value={totalUsers ?? usersTotal} /></strong>
                                    </button>
                                    {activePlanChips.map(([key, planLabel]) => {
                                        const active = userPlanFilter === key;
                                        return (
                                            <button
                                                key={key}
                                                type="button"
                                                className={`admin-plan-chip ${active ? 'is-active' : ''}`}
                                                aria-pressed={active}
                                                onClick={() => { setUserPlanFilter(active ? 'all' : key); setUserPage(0); }}
                                            >
                                                <span>{planLabel}</span>
                                                <strong><AnimatedNumber value={planCounts[key] || 0} /></strong>
                                            </button>
                                        );
                                    })}
                                </div>
                            )}

                            <div className="filter-bar admin-account-filters">
                                <input
                                    type="search"
                                    aria-label="Search accounts"
                                    placeholder="Search by name or email"
                                    value={userSearch}
                                    onChange={e => setUserSearch(e.target.value)}
                                    className="form-input search-input"
                                />
                                <select
                                    value={userRoleFilter}
                                    aria-label="Filter by role"
                                    onChange={e => { setUserRoleFilter(e.target.value); setUserPage(0); }}
                                    className="form-input role-filter"
                                >
                                    <option value="all">All Roles</option>
                                    <option value="admin">Admin</option>
                                    <option value="user">User</option>
                                    <option value="guest">Guest</option>
                                </select>
                                <select
                                    value={userPlanFilter}
                                    onChange={e => { setUserPlanFilter(e.target.value); setUserPage(0); }}
                                    className="form-input role-filter"
                                    aria-label="Filter by plan"
                                >
                                    <option value="all">All Plans</option>
                                    {Object.entries(userPlanLabels).map(([key, planLabel]) => <option key={key} value={key}>{planLabel}</option>)}
                                </select>
                            </div>

                            {userDirectoryError && (
                                <div className="admin-feedback-banner is-error" role="alert">
                                    <span>{userDirectoryError}</span>
                                    <button type="button" className="admin-btn admin-btn--secondary admin-btn--compact" onClick={() => setDirectoryAttempt(attempt => attempt + 1)}>
                                        Retry
                                    </button>
                                </div>
                            )}
                            {userDirectoryLoading && <p className="admin-inline-status" role="status">Loading accounts…</p>}

                            {!userDirectoryError && !userDirectoryLoading && (sortedUsers.length === 0 ? (
                                <div className="empty-state">
                                    <div className="empty-icon"><span className="mi" aria-hidden="true">person</span></div>
                                    <p>{userSearch || userPlanFilter !== 'all' || userRoleFilter !== 'all' ? 'No users match these filters' : 'No users registered yet'}</p>
                                    {(userSearch || userPlanFilter !== 'all' || userRoleFilter !== 'all') && (
                                        <button
                                            type="button"
                                            className="admin-btn admin-btn--secondary"
                                            onClick={() => { setUserSearch(''); setUserSearchQuery(''); setUserRoleFilter('all'); setUserPlanFilter('all'); setUserPage(0); }}
                                        >
                                            Clear filters
                                        </button>
                                    )}
                                </div>
                            ) : (
                                <>
                                <div className="admin-mobile-sort">
                                    <label htmlFor="admin-users-mobile-sort">Sort accounts</label>
                                    <select
                                        id="admin-users-mobile-sort"
                                        className="form-input"
                                        value={`${userSort.field}:${userSort.dir}`}
                                        onChange={e => {
                                            const [field, dir] = e.target.value.split(':') as [UserSortField, 'asc' | 'desc'];
                                            setUserSort({ field, dir });
                                        }}
                                    >
                                        <option value="createdAt:desc">Joined (newest)</option>
                                        <option value="displayName:asc">Account (A–Z)</option>
                                        <option value="displayName:desc">Account (Z–A)</option>
                                        <option value="plan:asc">Plan (A–Z)</option>
                                        <option value="status:asc">Status</option>
                                        <option value="lastLogin:desc">Last login (recent)</option>
                                        <option value="meetingCount:desc">Meetings (highest)</option>
                                    </select>
                                </div>
                                <div className="admin-table-scroll" tabIndex={0} role="region" aria-label="Account directory">
                                    <table className="admin-table admin-account-table">
                                        <thead>
                                            <tr>
                                                <th scope="col" aria-sort={userSort.field === 'displayName' ? (userSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                                    <button type="button" className="admin-sort-btn" onClick={() => toggleUserSort('displayName')}>
                                                        Account <span className="mi mi-sm" aria-hidden="true">{userSort.field === 'displayName' ? (userSort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                                    </button>
                                                </th>
                                                <th scope="col" aria-sort={userSort.field === 'role' ? (userSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                                    <button type="button" className="admin-sort-btn" onClick={() => toggleUserSort('role')}>
                                                        Role <span className="mi mi-sm" aria-hidden="true">{userSort.field === 'role' ? (userSort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                                    </button>
                                                </th>
                                                <th scope="col" aria-sort={userSort.field === 'plan' ? (userSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                                    <button type="button" className="admin-sort-btn" onClick={() => toggleUserSort('plan')}>
                                                        Plan <span className="mi mi-sm" aria-hidden="true">{userSort.field === 'plan' ? (userSort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                                    </button>
                                                </th>
                                                {hosted && <th scope="col">Payment</th>}
                                                <th scope="col" aria-sort={userSort.field === 'status' ? (userSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                                    <button type="button" className="admin-sort-btn" onClick={() => toggleUserSort('status')}>
                                                        Status <span className="mi mi-sm" aria-hidden="true">{userSort.field === 'status' ? (userSort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                                    </button>
                                                </th>
                                                <th scope="col" aria-sort={userSort.field === 'lastLogin' ? (userSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                                    <button type="button" className="admin-sort-btn" onClick={() => toggleUserSort('lastLogin')}>
                                                        Last login <span className="mi mi-sm" aria-hidden="true">{userSort.field === 'lastLogin' ? (userSort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                                    </button>
                                                </th>
                                                <th scope="col" className="admin-account-count" aria-sort={userSort.field === 'meetingCount' ? (userSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                                    <button type="button" className="admin-sort-btn is-end" onClick={() => toggleUserSort('meetingCount')}>
                                                        Meetings <span className="mi mi-sm" aria-hidden="true">{userSort.field === 'meetingCount' ? (userSort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                                    </button>
                                                </th>
                                                <th scope="col" className="admin-row-action-col"><span className="sr-only">Inspect</span></th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {sortedUsers.map(u => {
                                                const inspected = inspectedUserId === u.id;
                                                return (
                                                    <Fragment key={u.id}>
                                                        <tr className={inspected ? 'is-expanded-row' : undefined}>
                                                            <td className="admin-account-name">
                                                                <div className="user-name">
                                                                    <span className="avatar-sm" aria-hidden="true">{u.displayName?.[0]?.toUpperCase() || '?'}</span>
                                                                    <div className="admin-user-identity">
                                                                        <span>{u.displayName}</span>
                                                                        <small>{u.email}</small>
                                                                    </div>
                                                                </div>
                                                            </td>
                                                            <td data-label="Role">
                                                                <span className={`role-badge role-${u.role}`}>{u.role}</span>
                                                            </td>
                                                            <td data-label="Plan">
                                                                <div className="admin-plan-cell">
                                                                    <span>{userPlanLabels[u.plan] || u.plan}</span>
                                                                    <small>{u.planStatus?.replace(/_/g, ' ') || '—'}</small>
                                                                </div>
                                                            </td>
                                                            {hosted && (
                                                                <td data-label="Payment">
                                                                    <div className="admin-billing-cell">
                                                                        {u.billingProvider ? (
                                                                            <>
                                                                                <span>{({ razorpay: 'Razorpay', paypal: 'PayPal', cashfree: 'Cashfree' } as Record<string, string>)[u.billingProvider] || u.billingProvider} · {u.billingStatus || 'pending'}</span>
                                                                                {u.billingAmount && u.billingCurrency ? <small>{formatBillingAmount(u.billingAmount, u.billingCurrency)}</small> : null}
                                                                            </>
                                                                        ) : '—'}
                                                                    </div>
                                                                </td>
                                                            )}
                                                            <td data-label="Status">
                                                                <span className={`status-badge status-${u.status}`}>
                                                                    <span className="admin-status-dot" aria-hidden="true" />
                                                                    {u.status}
                                                                </span>
                                                            </td>
                                                            <td data-label="Last login" className="admin-account-compact">
                                                                {u.lastLogin ? new Date(u.lastLogin).toLocaleDateString() : '—'}
                                                            </td>
                                                            <td data-label="Meetings" className="admin-account-count">{(Number(u.meetingCount) || 0).toLocaleString()}</td>
                                                            <td className="admin-row-action-col">
                                                                <button
                                                                    type="button"
                                                                    className={`admin-icon-btn ${inspected ? 'is-active' : ''}`}
                                                                    aria-expanded={inspected}
                                                                    aria-label={`${inspected ? 'Hide' : 'Inspect'} details for ${u.displayName}`}
                                                                    onClick={() => openAccountDrawer(u)}
                                                                >
                                                                    <span className="mi mi-sm" aria-hidden="true">{inspected ? 'expand_less' : 'expand_more'}</span>
                                                                </button>
                                                            </td>
                                                        </tr>
                                                        {inspected && (
                                                            <tr className="admin-account-drawer-row">
                                                                <td colSpan={hosted ? 8 : 7}>
                                                                    <div className="admin-account-drawer">
                                                                        <dl>
                                                                            <div><dt>Account ID</dt><dd><code>{u.id}</code></dd></div>
                                                                            <div><dt>Phone</dt><dd>{u.phoneNumber || 'Not provided'}</dd></div>
                                                                            <div><dt>Joined</dt><dd>{new Date(u.createdAt).toLocaleString()}</dd></div>
                                                                            <div><dt>Subscription window</dt><dd>{u.subscriptionEndsAt ? `Through ${new Date(u.subscriptionEndsAt).toLocaleDateString()}` : 'No fixed end date'}</dd></div>
                                                                            <div>
                                                                                <dt>Plan source</dt>
                                                                                <dd>
                                                                                    {u.planSource === 'checkout' ? 'Self-serve Checkout'
                                                                                        : u.planSource === 'workspace_team' ? 'Inherited from Business Team'
                                                                                            : u.planSource === 'admin_assigned' ? 'Admin Provisioned'
                                                                                                : 'Free Account'}
                                                                                </dd>
                                                                            </div>
                                                                            <div>
                                                                                <dt>Linked Workspace</dt>
                                                                                <dd>
                                                                                    {u.businessWorkspaceName
                                                                                        ? `Business: ${u.businessWorkspaceName} (${u.businessWorkspaceRole || 'member'})`
                                                                                        : u.tenantName && u.enterpriseRole
                                                                                            ? `Enterprise: ${u.tenantName} (${u.enterpriseRole})`
                                                                                            : u.tenantName || 'Personal'}
                                                                                </dd>
                                                                            </div>
                                                                        </dl>
                                                                        <div className="admin-plan-link-box" style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', marginTop: '12px', paddingTop: '12px', borderTop: '1px solid var(--border-subtle, rgba(148,163,184,0.2))' }}>
                                                                            <label className="sr-only" htmlFor={`admin-plan-${u.id}`}>Assign plan</label>
                                                                            <select
                                                                                id={`admin-plan-${u.id}`}
                                                                                className="form-input"
                                                                                value={assignPlanTarget}
                                                                                onChange={e => {
                                                                                    const next = e.target.value;
                                                                                    setAssignPlanTarget(next);
                                                                                    if (next === 'business_trial') setAssignSeatLimit(5);
                                                                                    else if (next === 'business') setAssignSeatLimit(25);
                                                                                    else if (next === 'business_plus') setAssignSeatLimit(100);
                                                                                }}
                                                                            >
                                                                                <option value="free">Free (guest)</option>
                                                                                <option value="basic">Basic</option>
                                                                                <option value="starter">Starter</option>
                                                                                <option value="pro">Pro</option>
                                                                                <option value="business_trial">Business Trial (5 seats)</option>
                                                                                <option value="business">Business (25 seats)</option>
                                                                                <option value="business_plus">Business+ (100 seats)</option>
                                                                                <option value="enterprise">Enterprise</option>
                                                                            </select>
                                                                            {assignPlanTarget.startsWith('business') && (
                                                                                <>
                                                                                    <input
                                                                                        type="text"
                                                                                        aria-label="Business team name"
                                                                                        className="form-input"
                                                                                        placeholder="Team name"
                                                                                        value={assignTeamName}
                                                                                        onChange={e => setAssignTeamName(e.target.value)}
                                                                                        style={{ maxWidth: '180px' }}
                                                                                    />
                                                                                    <input
                                                                                        type="number"
                                                                                        aria-label="Seat limit"
                                                                                        className="form-input"
                                                                                        min={1}
                                                                                        max={500}
                                                                                        value={assignSeatLimit}
                                                                                        onChange={e => setAssignSeatLimit(Number(e.target.value) || 25)}
                                                                                        style={{ maxWidth: '90px' }}
                                                                                    />
                                                                                </>
                                                                            )}
                                                                            {assignPlanTarget === 'enterprise' && enterpriseTenants.length > 0 && (
                                                                                <select
                                                                                    aria-label="Link enterprise tenant"
                                                                                    className="form-input"
                                                                                    value={assignTenantId}
                                                                                    onChange={e => setAssignTenantId(e.target.value)}
                                                                                >
                                                                                    <option value="">Keep current tenant</option>
                                                                                    {enterpriseTenants.map(t => (
                                                                                        <option key={t.tenantId} value={t.tenantId}>{t.name} ({t.slug})</option>
                                                                                    ))}
                                                                                </select>
                                                                            )}
                                                                            <button
                                                                                type="button"
                                                                                className="admin-btn admin-btn--secondary admin-btn--compact"
                                                                                disabled={assignBusy}
                                                                                onClick={() => void handleAssignUserPlan(u)}
                                                                            >
                                                                                {assignBusy ? 'Saving…' : 'Assign & Sync Workspace'}
                                                                            </button>
                                                                            {assignMessage && (
                                                                                <span role={assignMessage.kind === 'err' ? 'alert' : 'status'} style={{ fontSize: '0.85rem', color: assignMessage.kind === 'err' ? 'var(--color-danger, #dc2626)' : 'var(--color-success, #059669)' }}>
                                                                                    {assignMessage.text}
                                                                                </span>
                                                                            )}
                                                                        </div>
                                                                        <div className="admin-drawer-actions">
                                                                            <button
                                                                                type="button"
                                                                                className="admin-btn admin-btn--primary admin-btn--compact"
                                                                                onClick={() => setAccessPrefill(prev => ({ email: u.email, signal: prev.signal + 1 }))}
                                                                            >
                                                                                <span className="mi mi-sm" aria-hidden="true">domain</span>
                                                                                Manage access terms
                                                                            </button>
                                                                            {u.role !== 'admin' && (
                                                                                <>
                                                                                    <InlineConfirmButton
                                                                                        label={u.status === 'suspended' ? 'Reactivate user' : 'Suspend user'}
                                                                                        confirmLabel={u.status === 'suspended' ? 'Confirm reactivate' : 'Confirm suspend'}
                                                                                        danger={u.status !== 'suspended'}
                                                                                        busy={accountActionBusyId === u.id}
                                                                                        onConfirm={() => void handleToggleUserStatus(u, u.status === 'suspended')}
                                                                                    />
                                                                                    <InlineConfirmButton
                                                                                        label="Delete user"
                                                                                        removeLabel={`Delete account for ${u.email}`}
                                                                                        confirmLabel="Confirm delete"
                                                                                        busy={accountActionBusyId === u.id}
                                                                                        onConfirm={() => void handleDeleteUser(u)}
                                                                                    />
                                                                                </>
                                                                            )}
                                                                            {accountActionMessage && (
                                                                                <span role={accountActionMessage.kind === 'err' ? 'alert' : 'status'} style={{ fontSize: '0.85rem', color: accountActionMessage.kind === 'err' ? 'var(--color-danger, #dc2626)' : 'var(--color-success, #059669)' }}>
                                                                                    {accountActionMessage.text}
                                                                                </span>
                                                                            )}
                                                                        </div>
                                                                    </div>
                                                                </td>
                                                            </tr>
                                                        )}
                                                    </Fragment>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                                </>
                            ))}

                            <div className="admin-user-pagination">
                                <span>
                                    {usersTotal ? (
                                        <>
                                            Showing <AnimatedNumber value={userPage * USER_PAGE_SIZE + 1} />–<AnimatedNumber value={Math.min((userPage + 1) * USER_PAGE_SIZE, usersTotal)} /> of <AnimatedNumber value={usersTotal} /> (Page {userPage + 1} of {totalPages})
                                        </>
                                    ) : (
                                        <><AnimatedNumber value={0} /> matching users</>
                                    )}
                                </span>
                                <div>
                                    <button type="button" className="admin-btn admin-btn--secondary admin-btn--compact" disabled={userPage === 0} onClick={() => setUserPage(page => Math.max(0, page - 1))}>
                                        Previous
                                    </button>
                                    <button type="button" className="admin-btn admin-btn--secondary admin-btn--compact" disabled={(userPage + 1) * USER_PAGE_SIZE >= usersTotal} onClick={() => setUserPage(page => page + 1)}>
                                        Next
                                    </button>
                                </div>
                            </div>
                        </div>
                    )}

                    {activeTab === 'recordings' && (
                        <section className="admin-deployment-panel admin-recordings-card" aria-labelledby="admin-recordings-title">
                            <header>
                                <h2 id="admin-recordings-title">Find a meeting recording</h2>
                                <p>Use the meeting code to open the recording library. Playback requires the meeting owner’s access.</p>
                            </header>
                            <form className="admin-workspace-links" onSubmit={event => {
                                event.preventDefault();
                                const code = recordingCode.trim();
                                if (code) navigate(`/recordings/${encodeURIComponent(code)}`);
                            }}>
                                <label>
                                    Meeting code
                                    <input
                                        className="form-input"
                                        required
                                        placeholder="e.g. QS-ABCD-EFGH-1234"
                                        value={recordingCode}
                                        onChange={event => setRecordingCode(event.target.value)}
                                    />
                                </label>
                                <button type="submit" className="admin-btn admin-btn--primary" disabled={!recordingCode.trim()}>
                                    Open recordings
                                </button>
                            </form>
                        </section>
                    )}

                    {activeTab === 'system' && (
                        <div className="admin-system">
                            <div className="admin-system-col">
                                <section className="admin-deployment-panel" aria-labelledby="admin-deployment-title">
                                    <header>
                                        <h2 id="admin-deployment-title">Hosting profile · {label}</h2>
                                        <p>{hosted
                                            ? 'Manage accounts and commercial activity for the hosted website.'
                                            : internetOnPrem ? 'Manage this appliance from the organisation network. Public access applies to meetings.'
                                                : 'Manage meetings and accounts on this private installation.'}</p>
                                    </header>
                                    <dl>
                                        <div><dt>Meeting access</dt><dd>{hosted ? 'Hosted website' : internetOnPrem ? 'Public HTTPS gateway' : 'Private workspace'}</dd></div>
                                        <div><dt>Single sign-on</dt><dd>{deployment.ssoConfigured ? 'Configured' : 'Off'}</dd></div>
                                        {hosted ? <div><dt>License issuance</dt><dd>{deployment.canIssueLicense ? 'Signing configured' : 'Signing unavailable'}</dd></div>
                                            : <div><dt>Local AI gateway</dt><dd>{deployment.localAiEnabled ? 'Enabled' : 'Off'}</dd></div>}
                                        {internetOnPrem && <div><dt>Public meeting origin</dt><dd>{deployment.publicMeetingOrigin || 'HTTPS origin needs configuration'}</dd></div>}
                                    </dl>
                                    <div className="admin-workspace-links">
                                        {internetOnPrem && deployment.publicMeetingOrigin && (
                                            <a className="admin-btn admin-btn--secondary" href={deployment.publicMeetingOrigin + '/app'} target="_blank" rel="noopener noreferrer">
                                                Open public workspace
                                            </a>
                                        )}
                                        {deployment.mode === 'onprem-intranet' && <Link className="admin-btn admin-btn--secondary" to="/app">Open private workspace</Link>}
                                        {hosted && <button type="button" className="admin-btn admin-btn--secondary" onClick={() => setActiveTab('leads')}>Review download leads</button>}
                                        {!hosted && <button type="button" className="admin-btn admin-btn--secondary" onClick={() => setActiveTab('users')}>Manage access terms</button>}
                                        <button type="button" className="admin-btn admin-btn--secondary" onClick={() => setActiveTab('sso')}>Configure SSO</button>
                                        <button type="button" className="admin-btn admin-btn--primary" onClick={() => setActiveTab('meetings')}>Check live meetings</button>
                                    </div>
                                </section>

                                {internetOnPrem && deployment.publicMeetingOrigin && (
                                    <section className="admin-deployment-panel" aria-labelledby="public-meeting-link">
                                        <header>
                                            <h2 id="public-meeting-link">Public meeting preview</h2>
                                            <p>Open a meeting code through the configured gateway. On-prem sign-in and meeting admission still apply.</p>
                                        </header>
                                        <form className="admin-workspace-links" action={deployment.publicMeetingOrigin + '/app'} onSubmit={event => {
                                            event.preventDefault();
                                            const code = publicCode.trim();
                                            if (code) window.open(deployment.publicMeetingOrigin + '/meeting/' + encodeURIComponent(code) + '/preview', '_blank', 'noopener,noreferrer');
                                        }}>
                                            <label>
                                                Meeting code
                                                <input className="form-input" required value={publicCode} onChange={event => setPublicCode(event.target.value)} />
                                            </label>
                                            <button type="submit" className="admin-btn admin-btn--primary" disabled={!publicCode.trim()}>Open meeting preview</button>
                                        </form>
                                    </section>
                                )}

                                <aside className="admin-deployment-panel admin-profile-guidance" aria-labelledby="admin-profile-guidance-title">
                                    <header>
                                        <h2 id="admin-profile-guidance-title">Changing this deployment</h2>
                                        <p>The current profile comes from the installed server configuration. It cannot be switched safely from this dashboard.</p>
                                    </header>
                                    {hosted ? (
                                        <p>The hosted website is operated as a separate service. To move this organisation to an on-premises edition, provision an on-prem installation and migrate its data with the platform operator.</p>
                                    ) : (
                                        <>
                                            <p>To make an on-prem installation public, the platform operator must configure public HTTPS, DNS, certificates, proxy and firewall rules, then run the signed setup with public meeting exposure and the private LAN or VPN ranges for administration. Leave the exposure private for intranet use.</p>
                                            <p>The offline intranet profile is available only through the signed offline Enterprise package. It stays private and must be changed through an approved package/configuration update.</p>
                                        </>
                                    )}
                                </aside>
                            </div>

                            <div className="system-sections">
                                <OrganisationBranding />
                            </div>
                        </div>
                    )}
                </main>
            </div>
        </div>
    );
}

function VerifiedAdminDashboard({ token }: { token: string }) {
    const [access, setAccess] = useState<'checking' | 'allowed' | 'denied' | 'unavailable'>('checking');
    const [deployment, setDeployment] = useState<AdminDeployment | null>(null);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        let active = true;
        fetch(`${AUTH_API}/api/auth/admin/access`, {
            headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
        }).then(async response => {
            if (!active || getToken() !== token) return;
            if (response.status === 401) clearSession(token);
            if (!response.ok) { setAccess(response.status === 403 ? 'denied' : 'unavailable'); return; }
            const payload = await response.json();
            if (!active || getToken() !== token) return;
            if (!isAdminDeployment(payload.deployment)) { setAccess('unavailable'); return; }
            setDeployment(payload.deployment);
            setAccess('allowed');
        }).catch(() => { if (active) setAccess('unavailable'); }).finally(() => clearTimeout(timeout));
        return () => { active = false; clearTimeout(timeout); controller.abort(); };
    }, [token, attempt]);

    if (access === 'allowed' && deployment) return <AdminDashboard deployment={deployment} />;
    const title = access === 'checking'
        ? 'Checking administrator access'
        : access === 'denied'
            ? 'Administrator access is required'
            : 'We couldn’t verify administrator access';
    const message = access === 'checking'
        ? 'Please wait while we confirm this account.'
        : access === 'denied'
            ? 'This account does not have platform administrator access. Go to On-prem to check whether workspace access is enabled for your account.'
            : 'Your sign-in is still active, but the admin access check did not complete. Try again or open the On-prem page for workspace and app downloads.';
    return (
        <main className="admin-dashboard admin-access-page">
            <section className="admin-access-panel" aria-labelledby="admin-access-title">
                <h1 id="admin-access-title">{title}</h1>
                <p role="status" aria-live="polite">{message}</p>
                <div className="admin-access-actions">
                    <Link className="btn-primary" to="/intranet">Open On-prem</Link>
                    {access === 'unavailable' && <button className="btn-secondary" type="button" onClick={() => { setAccess('checking'); setAttempt(value => value + 1); }}>Try again</button>}
                    <Link className="admin-access-back" to="/app">Back to meetings</Link>
                </div>
            </section>
        </main>
    );
}

export default function AdminPage() {
    const session = useSession();
    const token = session.status === 'authenticated' ? getToken() : '';
    if (token) return <VerifiedAdminDashboard key={token} token={token} />;
    return (
        <main className="admin-dashboard admin-access-page">
            <section className="admin-access-panel" aria-labelledby="admin-access-title">
                <h1 id="admin-access-title">{session.status === 'anonymous' ? 'Sign in to QS-VC' : 'Checking your account'}</h1>
                {session.status !== 'anonymous' && <p role="status" aria-live="polite">{session.status === 'unavailable' ? 'The account service is unavailable. Your saved session has not been removed.' : 'Please wait while we check your sign-in.'}</p>}
                {session.status === 'anonymous' && <p>Sign in with a platform administrator account to open the admin dashboard.</p>}
                <div className="admin-access-actions">
                    {session.status === 'anonymous'
                        ? <Link className="btn-primary" to="/login?next=%2Fadmin">Sign in</Link>
                        : <Link className="btn-primary" to="/intranet">Open On-prem</Link>}
                    <Link className="admin-access-back" to="/app">Back to meetings</Link>
                </div>
            </section>
        </main>
    );
}
