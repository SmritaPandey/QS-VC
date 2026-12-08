import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import AnimatedNumber from './AnimatedNumber';
import {
    authFetchJson,
    CopyCodeBox,
    downloadFile,
    InlineConfirmButton,
    MODE_META,
    RESIDENCY_LABELS,
    SeatMeter,
    StatusBanners,
    TiltCard,
    type DeploymentMode,
} from './GovernanceUi';
import '../styles/governance-workspaces.css';

function sanitizeSlugInput(raw: string): string {
    return raw.toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-+/g, '')
        .slice(0, 64);
}

function normalizeOriginInput(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^[a-z0-9.+-]+:\/\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) return null;
    const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
        const parsed = new URL(candidate);
        if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.hostname) return null;
        return parsed.origin;
    } catch {
        return null;
    }
}

type AdminEnterpriseSummary = {
    tenantId: string;
    slug: string;
    name: string;
    isActive: boolean;
    deploymentMode: DeploymentMode;
    plan: string;
    seatLimit: number;
    dataResidencyRegion: string;
    counterpartOrigin: string | null;
    licenseExpiresAt: string | null;
    agentVersion: string | null;
    lastHeartbeatAt: string | null;
    featureFlags: Record<string, boolean>;
    policies: Record<string, unknown>;
    activeMembers: number;
    totalMembers: number;
    adminCount: number;
    pendingInvitations?: number;
    billingSource?: 'manual' | 'checkout' | 'admin';
    primaryOwnerEmail?: string | null;
    createdAt: string;
};

type AdminEnterpriseDetail = {
    enterprise: AdminEnterpriseSummary & {
        hasPairingToken: boolean;
        pairingTokenExpiresAt: string | null;
    };
    members: Array<{
        id: string;
        email: string;
        displayName: string;
        role: 'owner' | 'admin' | 'manager' | 'member';
        department: string | null;
        isActive: boolean;
    }>;
};

type AdminBusinessTeam = {
    id: string;
    tenantId: string;
    ownerUserId: string | null;
    ownerEmail: string;
    ownerName: string;
    ownerPending?: boolean;
    pendingOwnerEmail?: string | null;
    billingSource?: 'manual' | 'checkout' | 'admin';
    planExpiresAt?: string | null;
    name: string;
    plan: 'business' | 'business_trial' | 'business_plus';
    seatLimit: number;
    isActive: boolean;
    activeMembers: number;
    totalMembers: number;
    pendingInvitations: number;
    createdAt: string;
    members: Array<{
        userId: string;
        email: string;
        displayName: string;
        role: 'owner' | 'admin' | 'manager' | 'member';
        department: string | null;
        status: 'active' | 'deactivated';
        addedBy: string | null;
        addedByEmail: string | null;
        addedByName: string | null;
        createdAt: string;
    }>;
};

function invitationDeliveryNotice(status?: 'sent' | 'failed' | 'disabled') {
    if (status === 'sent') return ' Hostinger accepted the invitation email.';
    if (status === 'failed') return ' Email delivery failed. Share the invitation link below.';
    return ' Share the invitation link below.';
}

export function AdminEnterpriseDirectory() {
    const [tenants, setTenants] = useState<AdminEnterpriseSummary[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [modeFilter, setModeFilter] = useState<'all' | DeploymentMode>('all');
    const [search, setSearch] = useState('');

    // Create Enterprise Drawer
    const [showCreate, setShowCreate] = useState(false);
    const [newSlug, setNewSlug] = useState('');
    const [slugEdited, setSlugEdited] = useState(false);
    const [newName, setNewName] = useState('');
    const [newOwnerEmail, setNewOwnerEmail] = useState('');
    const [newMode, setNewMode] = useState<DeploymentMode>('cloud');
    const [newRegion, setNewRegion] = useState('in-mum');
    const [newSeats, setNewSeats] = useState(250);
    const [newOrigin, setNewOrigin] = useState('');
    const [newLicenseDays, setNewLicenseDays] = useState(365);
    const [creating, setCreating] = useState(false);
    const [provisionReceipt, setProvisionReceipt] = useState<{
        slug: string;
        joinUrl: string;
        pairingToken: string | null;
    } | null>(null);

    // Selected tenant inspection & CRUD
    const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
    const [detail, setDetail] = useState<AdminEnterpriseDetail | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);

    // Edit tenant fields inside drawer
    const [editSeats, setEditSeats] = useState(250);
    const [editRegion, setEditRegion] = useState('in-mum');
    const [editOrigin, setEditOrigin] = useState('');
    const [editMode, setEditMode] = useState<DeploymentMode>('cloud');

    // Add / promote enterprise admin form
    const [adminEmail, setAdminEmail] = useState('');
    const [adminRole, setAdminRole] = useState<'owner' | 'admin'>('admin');
    const [adminDept, setAdminDept] = useState('');
    const [adminInviteUrl, setAdminInviteUrl] = useState('');

    // Pairing / Offline license outputs
    const [issuedPairingToken, setIssuedPairingToken] = useState<{ token: string; expiresAt: string } | null>(null);

    const loadTenants = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const res = await authFetchJson<{ tenants: AdminEnterpriseSummary[] }>('/api/auth/workspace/enterprise/tenants');
            setTenants(res.tenants);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to load Enterprise tenants.');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void loadTenants();
    }, [loadTenants]);

    const loadDetail = useCallback(async (slug: string) => {
        setDetailLoading(true);
        setError('');
        setIssuedPairingToken(null);
        setAdminInviteUrl('');
        try {
            const res = await authFetchJson<AdminEnterpriseDetail>(`/api/auth/workspace/enterprise/tenants/${encodeURIComponent(slug)}`);
            setDetail(res);
            setEditSeats(res.enterprise.seatLimit);
            setEditRegion(res.enterprise.dataResidencyRegion);
            setEditOrigin(res.enterprise.counterpartOrigin || '');
            setEditMode(res.enterprise.deploymentMode);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to inspect tenant.');
        } finally {
            setDetailLoading(false);
        }
    }, []);

    const handleToggleTenant = (slug: string) => {
        if (selectedSlug === slug) {
            setSelectedSlug(null);
            setDetail(null);
        } else {
            setSelectedSlug(slug);
            void loadDetail(slug);
        }
    };

    const handleCreateTenant = async (event: React.FormEvent) => {
        event.preventDefault();
        setError('');
        setNotice('');
        const normalizedOrigin = newMode === 'hybrid' && newOrigin.trim() ? normalizeOriginInput(newOrigin) : null;
        if (newMode === 'hybrid' && newOrigin.trim() && !normalizedOrigin) {
            setError('Edge Cascade URL must be a valid hostname or https:// URL (for example, sfu.acme.internal).');
            return;
        }
        const cleanedSlug = sanitizeSlugInput(newSlug || newName).replace(/-+$/g, '');
        setCreating(true);
        try {
            const res = await authFetchJson<{
                tenant: { slug: string };
                ownerInvitation: { joinUrl: string };
                emailDelivery?: 'sent' | 'failed' | 'disabled';
                pairingToken: string | null;
            }>('/api/auth/workspace/enterprise/tenants', {
                method: 'POST',
                body: JSON.stringify({
                    ...(cleanedSlug.length >= 3 ? { slug: cleanedSlug } : {}),
                    name: newName.trim(),
                    ownerEmail: newOwnerEmail.trim(),
                    deploymentMode: newMode,
                    dataResidencyRegion: newRegion,
                    seatLimit: Number(newSeats) || 250,
                    counterpartOrigin: normalizedOrigin,
                    licenseDays: Number(newLicenseDays) || 365,
                }),
            });
            setProvisionReceipt({
                slug: res.tenant.slug,
                joinUrl: res.ownerInvitation.joinUrl,
                pairingToken: res.pairingToken,
            });
            setShowCreate(false);
            setNewSlug('');
            setSlugEdited(false);
            setNewName('');
            setNewOwnerEmail('');
            setNewOrigin('');
            setNotice(`Provisioned ${res.tenant.slug}.${invitationDeliveryNotice(res.emailDelivery)}`);
            await loadTenants();
            setSelectedSlug(res.tenant.slug);
            void loadDetail(res.tenant.slug);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not provision Enterprise tenant.');
        } finally {
            setCreating(false);
        }
    };

    const handleUpdateTenant = async (slug: string, extra: Record<string, unknown> = {}) => {
        setError('');
        const normalizedOrigin = editMode === 'hybrid' && editOrigin.trim() ? normalizeOriginInput(editOrigin) : null;
        if (editMode === 'hybrid' && editOrigin.trim() && !normalizedOrigin) {
            setError('Edge Cascade URL must be a valid hostname or https:// URL.');
            return;
        }
        try {
            const updated = await authFetchJson<AdminEnterpriseDetail>(`/api/auth/workspace/enterprise/tenants/${encodeURIComponent(slug)}`, {
                method: 'PATCH',
                body: JSON.stringify({
                    deploymentMode: editMode,
                    seatLimit: Number(editSeats) || 50,
                    dataResidencyRegion: editRegion,
                    counterpartOrigin: normalizedOrigin,
                    ...extra,
                }),
            });
            setDetail(updated);
            setNotice('Enterprise configuration updated.');
            await loadTenants();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to update Enterprise tenant.');
        }
    };

    const handleAddEnterpriseAdmin = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!selectedSlug || !adminEmail.trim()) return;
        setError('');
        setAdminInviteUrl('');
        try {
            const res = await authFetchJson<{
                mode: 'promoted' | 'invited';
                invitation?: { joinUrl: string };
                emailDelivery?: 'sent' | 'failed' | 'disabled';
            }>(`/api/auth/workspace/enterprise/tenants/${encodeURIComponent(selectedSlug)}/admins`, {
                method: 'POST',
                body: JSON.stringify({
                    email: adminEmail.trim(),
                    role: adminRole,
                    department: adminDept.trim() || null,
                }),
            });
            setAdminEmail('');
            setAdminDept('');
            if (res.mode === 'invited' && res.invitation) {
                setAdminInviteUrl(res.invitation.joinUrl);
                setNotice(`Enterprise Admin invite created.${invitationDeliveryNotice(res.emailDelivery)}`);
            } else {
                setNotice('User promoted to Enterprise Admin.');
            }
            await loadTenants();
            await loadDetail(selectedSlug);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not assign Enterprise Admin.');
        }
    };

    const handleRevokeAdmin = async (userId: string, deactivate = false) => {
        if (!selectedSlug) return;
        setError('');
        try {
            await authFetchJson(`/api/auth/workspace/enterprise/tenants/${encodeURIComponent(selectedSlug)}/admins/${userId}?deactivate=${deactivate}`, {
                method: 'DELETE',
            });
            setNotice(deactivate ? 'Member deactivated and sessions revoked.' : 'Admin demoted to member.');
            await loadTenants();
            await loadDetail(selectedSlug);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not update Enterprise Admin.');
        }
    };

    const handleIssuePairingToken = async () => {
        if (!selectedSlug) return;
        setError('');
        try {
            const res = await authFetchJson<{ pairingToken: string; expiresAt: string }>(
                `/api/auth/workspace/enterprise/tenants/${encodeURIComponent(selectedSlug)}/pairing-token`,
                { method: 'POST' },
            );
            setIssuedPairingToken({ token: res.pairingToken, expiresAt: res.expiresAt });
            setNotice('Mode B Hybrid one-time pairing token generated (valid 24h).');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not issue pairing token.');
        }
    };

    const handleDownloadLicense = async () => {
        if (!selectedSlug) return;
        setError('');
        try {
            const res = await authFetchJson<{ fileContent: string }>(
                `/api/auth/workspace/enterprise/tenants/${encodeURIComponent(selectedSlug)}/license`,
                { method: 'POST', body: JSON.stringify({ validityDays: 365 }) },
            );
            downloadFile(`qsvc-license-${selectedSlug}.json`, res.fileContent, 'application/json');
            setNotice(`Signed offline intranet license downloaded for ${selectedSlug}.`);
            await loadDetail(selectedSlug);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not issue signed license.');
        }
    };

    const filtered = useMemo(() => {
        const q = search.trim().toLowerCase();
        return tenants.filter(t => {
            if (modeFilter !== 'all' && t.deploymentMode !== modeFilter) return false;
            if (q && !t.name.toLowerCase().includes(q) && !t.slug.toLowerCase().includes(q)) return false;
            return true;
        });
    }, [tenants, modeFilter, search]);

    return (
        <section className="gov-stack" aria-label="Enterprise tenants control plane">
            <div className="gov-kpi-grid">
                <TiltCard>
                    <span className="gov-kpi-label">Enterprise tenants</span>
                    <span className="gov-kpi-value"><AnimatedNumber value={tenants.length} /></span>
                    <span className="gov-kpi-note">
                        {tenants.filter(t => t.deploymentMode === 'cloud').length} Cloud · {tenants.filter(t => t.deploymentMode === 'hybrid').length} Hybrid · {tenants.filter(t => t.deploymentMode === 'intranet').length} Intranet
                    </span>
                </TiltCard>
                <TiltCard>
                    <span className="gov-kpi-label">Total allocated seats</span>
                    <span className="gov-kpi-value">
                        <AnimatedNumber value={tenants.reduce((sum, t) => sum + t.seatLimit, 0)} />
                    </span>
                    <span className="gov-kpi-note">Across active enterprise tenants</span>
                </TiltCard>
                <TiltCard>
                    <span className="gov-kpi-label">Enterprise admins & owners</span>
                    <span className="gov-kpi-value">
                        <AnimatedNumber value={tenants.reduce((sum, t) => sum + t.adminCount, 0)} />
                    </span>
                    <span className="gov-kpi-note">Enforced by tenant RLS policies</span>
                </TiltCard>
                <TiltCard>
                    <span className="gov-kpi-label">Enterprise users provisioned</span>
                    <span className="gov-kpi-value">
                        <AnimatedNumber value={tenants.reduce((sum, t) => sum + t.activeMembers, 0)} />
                    </span>
                    <span className="gov-kpi-note">Click Inspect on any tenant to view members</span>
                </TiltCard>
            </div>

            <StatusBanners error={error} notice={notice} onClearError={() => setError('')} onClearNotice={() => setNotice('')} />

            {provisionReceipt && (
                <div className="gov-card">
                    <div className="gov-card-head">
                        <div>
                            <h3>Onboarding artifacts for {provisionReceipt.slug}</h3>
                            <p>Send the Owner invite link to activate the tenant admin, and provide the pairing token if Hybrid.</p>
                        </div>
                        <button type="button" className="gov-btn gov-btn--compact gov-btn--ghost" onClick={() => setProvisionReceipt(null)}>Close</button>
                    </div>
                    <CopyCodeBox label="Owner invite" value={provisionReceipt.joinUrl} />
                    {provisionReceipt.pairingToken && (
                        <CopyCodeBox label="Hybrid pairing token (shown once)" value={provisionReceipt.pairingToken} />
                    )}
                </div>
            )}

            <div className="gov-card">
                <div className="gov-card-head">
                    <div>
                        <h2>Enterprise tenants & deployment modes</h2>
                        <p>Provision Cloud, Hybrid, or Intranet tenants, manage Enterprise Admins, and inspect added members.</p>
                    </div>
                    <button type="button" className="gov-btn gov-btn--primary" onClick={() => setShowCreate(v => !v)}>
                        {showCreate ? 'Close form' : '+ Provision enterprise tenant'}
                    </button>
                </div>

                {showCreate && (
                    <form className="gov-card" onSubmit={handleCreateTenant}>
                        <div className="gov-form-grid">
                            <div className="gov-field">
                                <label htmlFor="ent-new-name">Organisation name</label>
                                <input
                                    id="ent-new-name"
                                    className="gov-input"
                                    placeholder="Acme Global Corp"
                                    value={newName}
                                    onChange={e => {
                                        const val = e.target.value;
                                        setNewName(val);
                                        if (!slugEdited) setNewSlug(sanitizeSlugInput(val).replace(/-+$/g, ''));
                                    }}
                                    required
                                />
                            </div>
                            <div className="gov-field">
                                <label htmlFor="ent-new-slug">Tenant slug (auto-generated if blank)</label>
                                <input
                                    id="ent-new-slug"
                                    className="gov-input"
                                    placeholder="acme-defense"
                                    value={newSlug}
                                    onChange={e => {
                                        const next = sanitizeSlugInput(e.target.value);
                                        setNewSlug(next);
                                        setSlugEdited(Boolean(next));
                                    }}
                                />
                            </div>
                            <div className="gov-field">
                                <label htmlFor="ent-new-owner">First Owner / Admin email</label>
                                <input id="ent-new-owner" type="email" className="gov-input" placeholder="owner@acme.com" value={newOwnerEmail} onChange={e => setNewOwnerEmail(e.target.value)} required />
                            </div>
                            <div className="gov-field">
                                <label htmlFor="ent-new-mode">Architecture mode</label>
                                <select id="ent-new-mode" className="gov-select" value={newMode} onChange={e => setNewMode(e.target.value as DeploymentMode)}>
                                    <option value="cloud">Mode A · Online (Shared Cloud)</option>
                                    <option value="hybrid">Mode B · Hybrid (Cloud CP + On-Prem)</option>
                                    <option value="intranet">Mode C · Intranet (Full On-Prem)</option>
                                </select>
                            </div>
                            <div className="gov-field">
                                <label htmlFor="ent-new-region">Data residency region</label>
                                <select id="ent-new-region" className="gov-select" value={newRegion} onChange={e => setNewRegion(e.target.value)}>
                                    {Object.entries(RESIDENCY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                                </select>
                            </div>
                            <div className="gov-field">
                                <label htmlFor="ent-new-seats">Licensed seats</label>
                                <input id="ent-new-seats" type="number" min={1} max={10000} className="gov-input" value={newSeats} onChange={e => setNewSeats(Number(e.target.value) || 100)} />
                            </div>
                            {newMode === 'hybrid' && (
                                <div className="gov-field">
                                    <label htmlFor="ent-new-origin">Edge Cascade / Counterpart URL (optional)</label>
                                    <input id="ent-new-origin" className="gov-input" placeholder="https://sfu.acme.internal" value={newOrigin} onChange={e => setNewOrigin(e.target.value)} />
                                </div>
                            )}
                            {newMode === 'intranet' && (
                                <div className="gov-field">
                                    <label htmlFor="ent-new-days">Signed license validity (days)</label>
                                    <input id="ent-new-days" type="number" min={30} max={1825} className="gov-input" value={newLicenseDays} onChange={e => setNewLicenseDays(Number(e.target.value) || 365)} />
                                </div>
                            )}
                        </div>
                        <div className="gov-actions-row">
                            <button type="submit" className="gov-btn gov-btn--primary" disabled={creating}>
                                {creating ? 'Provisioning…' : 'Create Enterprise tenant'}
                            </button>
                        </div>
                    </form>
                )}

                <div className="gov-actions-row">
                    <input
                        aria-label="Search enterprise tenants"
                        className="gov-input"
                        style={{ maxWidth: '280px' }}
                        placeholder="Search tenant name or slug…"
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                    />
                    {(['all', 'cloud', 'hybrid', 'intranet'] as const).map(mode => (
                        <button
                            key={mode}
                            type="button"
                            className={`gov-btn gov-btn--compact ${modeFilter === mode ? 'gov-btn--primary' : ''}`}
                            onClick={() => setModeFilter(mode)}
                        >
                            {mode === 'all' ? 'All modes' : MODE_META[mode].label}
                        </button>
                    ))}
                </div>

                {loading ? (
                    <p className="gov-subtitle">Loading enterprise catalog…</p>
                ) : (
                    <div className="gov-table-wrap">
                        <table className="gov-table">
                            <thead>
                                <tr>
                                    <th>Tenant</th>
                                    <th>Architecture</th>
                                    <th>Residency</th>
                                    <th>Seats</th>
                                    <th>Admins</th>
                                    <th>Status</th>
                                    <th>Controls</th>
                                </tr>
                            </thead>
                            <tbody>
                                {filtered.map(tenant => {
                                    const meta = MODE_META[tenant.deploymentMode] || MODE_META.cloud;
                                    const isOpen = selectedSlug === tenant.slug;
                                    return (
                                        <Fragment key={tenant.tenantId}>
                                            <tr className={isOpen ? 'is-expanded-row' : ''}>
                                                <td className="gov-td-primary">
                                                    <div className="gov-cell-stack">
                                                        <span className="gov-cell-title">{tenant.name}</span>
                                                        <span className="gov-cell-sub">{tenant.slug} · {tenant.plan}</span>
                                                    </div>
                                                </td>
                                                <td data-label="Mode">
                                                    <span className={`gov-badge ${meta.badgeClass}`}>{meta.code} · {tenant.deploymentMode}</span>
                                                </td>
                                                <td data-label="Residency">{RESIDENCY_LABELS[tenant.dataResidencyRegion] || tenant.dataResidencyRegion}</td>
                                                <td data-label="Seats">{tenant.activeMembers} / {tenant.seatLimit}</td>
                                                <td data-label="Admins">{tenant.adminCount}</td>
                                                <td data-label="Status">
                                                    <span className={`gov-badge ${tenant.isActive ? 'gov-badge--success' : 'gov-badge--danger'}`}>
                                                        {tenant.isActive ? 'Active' : 'Suspended'}
                                                    </span>
                                                </td>
                                                <td data-label="Controls">
                                                    <button
                                                        type="button"
                                                        className={`gov-btn gov-btn--compact ${isOpen ? 'gov-btn--primary' : ''}`}
                                                        onClick={() => handleToggleTenant(tenant.slug)}
                                                    >
                                                        {isOpen ? 'Close' : 'Inspect & CRUD'}
                                                    </button>
                                                </td>
                                            </tr>
                                            {isOpen && (
                                                <tr className="gov-drawer-row">
                                                    <td colSpan={7} className="gov-drawer-cell">
                                                        {detailLoading || !detail ? (
                                                            <p className="gov-subtitle">Loading tenant members & governance state…</p>
                                                        ) : (
                                                            <div className="gov-stack">
                                                                <div className="gov-form-grid">
                                                                    <div className="gov-field">
                                                                        <label htmlFor={`ent-${tenant.slug}-mode`}>Deployment mode</label>
                                                                        <select id={`ent-${tenant.slug}-mode`} className="gov-select" value={editMode} onChange={e => setEditMode(e.target.value as DeploymentMode)}>
                                                                            <option value="cloud">Mode A · Cloud</option>
                                                                            <option value="hybrid">Mode B · Hybrid</option>
                                                                            <option value="intranet">Mode C · Intranet</option>
                                                                        </select>
                                                                    </div>
                                                                    <div className="gov-field">
                                                                        <label htmlFor={`ent-${tenant.slug}-region`}>Data residency</label>
                                                                        <select id={`ent-${tenant.slug}-region`} className="gov-select" value={editRegion} onChange={e => setEditRegion(e.target.value)}>
                                                                            {Object.entries(RESIDENCY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                                                                        </select>
                                                                    </div>
                                                                    <div className="gov-field">
                                                                        <label htmlFor={`ent-${tenant.slug}-seats`}>Seat limit</label>
                                                                        <input id={`ent-${tenant.slug}-seats`} type="number" min={1} max={10000} className="gov-input" value={editSeats} onChange={e => setEditSeats(Number(e.target.value) || 1)} />
                                                                    </div>
                                                                    {editMode === 'hybrid' && (
                                                                        <div className="gov-field">
                                                                            <label htmlFor={`ent-${tenant.slug}-origin`}>Hybrid edge origin</label>
                                                                            <input id={`ent-${tenant.slug}-origin`} className="gov-input" value={editOrigin} onChange={e => setEditOrigin(e.target.value)} placeholder="https://sfu.acme.internal" />
                                                                        </div>
                                                                    )}
                                                                </div>

                                                                <div className="gov-actions-row">
                                                                    <button type="button" className="gov-btn gov-btn--primary" onClick={() => handleUpdateTenant(tenant.slug)}>
                                                                        Save tenant config
                                                                    </button>
                                                                    {detail.enterprise.deploymentMode === 'hybrid' && (
                                                                        <button type="button" className="gov-btn" onClick={handleIssuePairingToken}>
                                                                            Issue Hybrid pairing token
                                                                        </button>
                                                                    )}
                                                                    {detail.enterprise.deploymentMode === 'intranet' && (
                                                                        <button type="button" className="gov-btn" onClick={handleDownloadLicense}>
                                                                            Download signed license (.json)
                                                                        </button>
                                                                    )}
                                                                    <InlineConfirmButton
                                                                        label={detail.enterprise.isActive ? 'Suspend tenant' : 'Reactivate tenant'}
                                                                        confirmLabel={detail.enterprise.isActive ? 'Confirm suspend' : 'Confirm restore'}
                                                                        danger={detail.enterprise.isActive}
                                                                        onConfirm={() => handleUpdateTenant(tenant.slug, { isActive: !detail.enterprise.isActive })}
                                                                    />
                                                                </div>

                                                                {issuedPairingToken && (
                                                                    <CopyCodeBox label="Pairing token" value={issuedPairingToken.token} />
                                                                )}

                                                                <form className="gov-form-grid" onSubmit={handleAddEnterpriseAdmin}>
                                                                    <div className="gov-field">
                                                                        <label htmlFor={`ent-${tenant.slug}-adm-email`}>Add or promote Enterprise Admin</label>
                                                                        <input id={`ent-${tenant.slug}-adm-email`} type="email" className="gov-input" placeholder="admin@enterprise.com" value={adminEmail} onChange={e => setAdminEmail(e.target.value)} required />
                                                                    </div>
                                                                    <div className="gov-field">
                                                                        <label htmlFor={`ent-${tenant.slug}-adm-role`}>Role</label>
                                                                        <select id={`ent-${tenant.slug}-adm-role`} className="gov-select" value={adminRole} onChange={e => setAdminRole(e.target.value as 'owner' | 'admin')}>
                                                                            <option value="admin">Enterprise Admin</option>
                                                                            <option value="owner">Enterprise Owner</option>
                                                                        </select>
                                                                    </div>
                                                                    <div className="gov-field">
                                                                        <label htmlFor={`ent-${tenant.slug}-adm-dept`}>Department</label>
                                                                        <input id={`ent-${tenant.slug}-adm-dept`} className="gov-input" placeholder="IT / Security" value={adminDept} onChange={e => setAdminDept(e.target.value)} />
                                                                    </div>
                                                                    <button type="submit" className="gov-btn gov-btn--primary">+ Add / Invite Admin</button>
                                                                </form>

                                                                {adminInviteUrl && (
                                                                    <CopyCodeBox label="Admin onboarding URL" value={adminInviteUrl} />
                                                                )}

                                                                <div className="gov-table-wrap">
                                                                    <table className="gov-table">
                                                                        <thead>
                                                                            <tr>
                                                                                <th>Enterprise Member / Admin</th>
                                                                                <th>Role</th>
                                                                                <th>Department</th>
                                                                                <th>Status</th>
                                                                                <th>Admin CRUD</th>
                                                                            </tr>
                                                                        </thead>
                                                                        <tbody>
                                                                            {detail.members.map(m => (
                                                                                <tr key={m.id}>
                                                                                    <td className="gov-td-primary">
                                                                                        <div className="gov-cell-stack">
                                                                                            <span className="gov-cell-title">{m.displayName}</span>
                                                                                            <span className="gov-cell-sub">{m.email}</span>
                                                                                        </div>
                                                                                    </td>
                                                                                    <td data-label="Role"><span className="gov-badge gov-badge--accent">{m.role}</span></td>
                                                                                    <td data-label="Department">{m.department || 'General'}</td>
                                                                                    <td data-label="Status">
                                                                                        <span className={`gov-badge ${m.isActive ? 'gov-badge--success' : 'gov-badge--warn'}`}>
                                                                                            {m.isActive ? 'Active' : 'Deactivated'}
                                                                                        </span>
                                                                                    </td>
                                                                                    <td data-label="Admin CRUD">
                                                                                        <div className="gov-actions-row">
                                                                                            {(m.role === 'owner' || m.role === 'admin') && (
                                                                                                <InlineConfirmButton
                                                                                                    label="Revoke admin"
                                                                                                    confirmLabel="Demote"
                                                                                                    danger={false}
                                                                                                    onConfirm={() => handleRevokeAdmin(m.id, false)}
                                                                                                />
                                                                                            )}
                                                                                            {m.isActive && (
                                                                                                <InlineConfirmButton
                                                                                                    label="Deactivate"
                                                                                                    removeLabel={`Remove ${m.email} from enterprise`}
                                                                                                    confirmLabel="Confirm remove"
                                                                                                    onConfirm={() => handleRevokeAdmin(m.id, true)}
                                                                                                />
                                                                                            )}
                                                                                        </div>
                                                                                    </td>
                                                                                </tr>
                                                                            ))}
                                                                            {!detail.members.length && (
                                                                                <tr><td colSpan={5}><span className="gov-subtitle">No active members enrolled yet.</span></td></tr>
                                                                            )}
                                                                        </tbody>
                                                                    </table>
                                                                </div>
                                                            </div>
                                                        )}
                                                    </td>
                                                </tr>
                                            )}
                                        </Fragment>
                                    );
                                })}
                                {!filtered.length && (
                                    <tr><td colSpan={7}><span className="gov-subtitle">No enterprise tenants match your search.</span></td></tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
        </section>
    );
}

export function AdminBusinessDirectory() {
    const [teams, setTeams] = useState<AdminBusinessTeam[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [search, setSearch] = useState('');

    // Create Business Team + Main Admin drawer
    const [showCreate, setShowCreate] = useState(false);
    const [newOwnerEmail, setNewOwnerEmail] = useState('');
    const [newName, setNewName] = useState('');
    const [newPlan, setNewPlan] = useState<'business' | 'business_trial' | 'business_plus'>('business');
    const [newSeats, setNewSeats] = useState(25);
    const [creating, setCreating] = useState(false);
    const [createdOwnerInvite, setCreatedOwnerInvite] = useState<{ email: string; joinUrl: string } | null>(null);

    // Selected team for CRUD + member visibility
    const [expandedTeamId, setExpandedTeamId] = useState<string | null>(null);
    const [editTeamName, setEditTeamName] = useState('');
    const [editTeamPlan, setEditTeamPlan] = useState<'business' | 'business_trial' | 'business_plus'>('business');
    const [editTeamSeats, setEditTeamSeats] = useState(25);
    const [transferOwnerEmail, setTransferOwnerEmail] = useState('');

    // Direct member add under team
    const [addMemberEmail, setAddMemberEmail] = useState('');
    const [addMemberRole, setAddMemberRole] = useState<'admin' | 'manager' | 'member'>('member');
    const [addMemberDept, setAddMemberDept] = useState('');

    const loadTeams = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const res = await authFetchJson<{ teams: AdminBusinessTeam[] }>('/api/auth/workspace/business/admin/teams');
            setTeams(res.teams);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to load Business teams.');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void loadTeams();
    }, [loadTeams]);

    const openTeam = (team: AdminBusinessTeam) => {
        if (expandedTeamId === team.id) {
            setExpandedTeamId(null);
            return;
        }
        setExpandedTeamId(team.id);
        setEditTeamName(team.name);
        setEditTeamPlan(team.plan);
        setEditTeamSeats(team.seatLimit);
        setTransferOwnerEmail(team.ownerPending ? '' : team.ownerEmail);
    };

    const handleCreateTeam = async (event: React.FormEvent) => {
        event.preventDefault();
        setCreating(true);
        setError('');
        setCreatedOwnerInvite(null);
        try {
            const res = await authFetchJson<{
                ownerPending?: boolean;
                ownerInvitation?: { email: string; joinUrl: string } | null;
                emailDelivery?: 'sent' | 'failed' | 'disabled';
            }>('/api/auth/workspace/business/admin/teams', {
                method: 'POST',
                body: JSON.stringify({
                    ownerEmail: newOwnerEmail.trim(),
                    ...(newName.trim().length >= 2 ? { name: newName.trim() } : {}),
                    plan: newPlan,
                    seatLimit: Number(newSeats) || 25,
                }),
            });
            setShowCreate(false);
            setNewOwnerEmail('');
            setNewName('');
            if (res.ownerPending && res.ownerInvitation) {
                setCreatedOwnerInvite(res.ownerInvitation);
                setNotice(`Business workspace pre-provisioned for ${res.ownerInvitation.email}. ${invitationDeliveryNotice(res.emailDelivery).trimStart()}`);
            } else {
                setNotice('Business team & Main Business Admin linked to active account.');
            }
            await loadTeams();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not create Business team.');
        } finally {
            setCreating(false);
        }
    };

    const handlePatchTeam = async (teamId: string, extra: Record<string, unknown> = {}) => {
        setError('');
        try {
            await authFetchJson(`/api/auth/workspace/business/admin/teams/${teamId}`, {
                method: 'PATCH',
                body: JSON.stringify({
                    name: editTeamName.trim(),
                    plan: editTeamPlan,
                    seatLimit: Number(editTeamSeats) || 5,
                    ...(transferOwnerEmail.trim() ? { ownerEmail: transferOwnerEmail.trim() } : {}),
                    ...extra,
                }),
            });
            setNotice('Business team updated.');
            await loadTeams();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not update Business team.');
        }
    };

    const handleDeleteTeam = async (teamId: string) => {
        setError('');
        try {
            await authFetchJson(`/api/auth/workspace/business/admin/teams/${teamId}`, { method: 'DELETE' });
            setNotice('Business team deactivated.');
            await loadTeams();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not deactivate Business team.');
        }
    };

    const handleAdminAddMember = async (event: React.FormEvent, teamId: string) => {
        event.preventDefault();
        if (!addMemberEmail.trim()) return;
        setError('');
        try {
            await authFetchJson(`/api/auth/workspace/business/admin/teams/${teamId}/members`, {
                method: 'POST',
                body: JSON.stringify({
                    email: addMemberEmail.trim(),
                    role: addMemberRole,
                    department: addMemberDept.trim() || null,
                }),
            });
            setAddMemberEmail('');
            setAddMemberDept('');
            setNotice('Member added to Business team.');
            await loadTeams();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not add team member.');
        }
    };

    const handleAdminRemoveMember = async (teamId: string, userId: string) => {
        setError('');
        try {
            await authFetchJson(`/api/auth/workspace/business/admin/teams/${teamId}/members/${userId}`, {
                method: 'DELETE',
            });
            setNotice('Member removed from Business team.');
            await loadTeams();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not remove team member.');
        }
    };

    const filteredTeams = useMemo(() => {
        const q = search.trim().toLowerCase();
        return teams.filter(t => !q || t.name.toLowerCase().includes(q) || t.ownerEmail.toLowerCase().includes(q) || t.ownerName.toLowerCase().includes(q));
    }, [teams, search]);

    return (
        <section className="gov-stack" aria-label="Business plan teams and admins">
            <div className="gov-kpi-grid">
                <TiltCard>
                    <span className="gov-kpi-label">Business plan teams</span>
                    <span className="gov-kpi-value"><AnimatedNumber value={teams.length} /></span>
                    <span className="gov-kpi-note">{teams.filter(t => t.isActive).length} active workspaces</span>
                </TiltCard>
                <TiltCard>
                    <span className="gov-kpi-label">Active seats across teams</span>
                    <span className="gov-kpi-value">
                        <AnimatedNumber value={teams.reduce((sum, t) => sum + t.activeMembers, 0)} />
                    </span>
                    <span className="gov-kpi-note">
                        Out of {teams.reduce((sum, t) => sum + t.seatLimit, 0)} allocated Business seats
                    </span>
                </TiltCard>
                <TiltCard>
                    <span className="gov-kpi-label">Main Business Admins</span>
                    <span className="gov-kpi-value"><AnimatedNumber value={teams.length} /></span>
                    <span className="gov-kpi-note">Click any row to inspect members they added</span>
                </TiltCard>
            </div>

            <StatusBanners error={error} notice={notice} onClearError={() => setError('')} onClearNotice={() => setNotice('')} />

            {createdOwnerInvite && (
                <div className="gov-card">
                    <div className="gov-card-head">
                        <div>
                            <h3>Pending Main Business Admin invite ({createdOwnerInvite.email})</h3>
                            <p>The admin can claim ownership via this link, or directly when signing into /business with their email.</p>
                        </div>
                        <button type="button" className="gov-btn gov-btn--compact" onClick={() => setCreatedOwnerInvite(null)}>Dismiss</button>
                    </div>
                    <CopyCodeBox label="Owner claim link" value={createdOwnerInvite.joinUrl} />
                </div>
            )}

            <div className="gov-card">
                <div className="gov-card-head">
                    <div>
                        <h2>Main Business Admins & team seats</h2>
                        <p>Create or remove Main Business Admins, adjust Business seat limits, and inspect all team members they added.</p>
                    </div>
                    <button type="button" className="gov-btn gov-btn--primary" onClick={() => setShowCreate(v => !v)}>
                        {showCreate ? 'Close form' : '+ Add Main Business Admin'}
                    </button>
                </div>

                {showCreate && (
                    <form className="gov-card" onSubmit={handleCreateTeam}>
                        <div className="gov-form-grid">
                            <div className="gov-field">
                                <label htmlFor="biz-adm-email">Main Business Admin email</label>
                                <input id="biz-adm-email" type="email" className="gov-input" placeholder="lead@company.com" value={newOwnerEmail} onChange={e => setNewOwnerEmail(e.target.value)} required />
                            </div>
                            <div className="gov-field">
                                <label htmlFor="biz-adm-name">Team workspace name (auto-generated if blank)</label>
                                <input id="biz-adm-name" className="gov-input" placeholder="Acme Revenue Team" value={newName} onChange={e => setNewName(e.target.value)} />
                            </div>
                            <div className="gov-field">
                                <label htmlFor="biz-adm-plan">Business plan tier</label>
                                <select
                                    id="biz-adm-plan"
                                    className="gov-select"
                                    value={newPlan}
                                    onChange={e => {
                                        const next = e.target.value as 'business' | 'business_trial' | 'business_plus';
                                        setNewPlan(next);
                                        setNewSeats(next === 'business_trial' ? 5 : next === 'business_plus' ? 100 : 25);
                                    }}
                                >
                                    <option value="business">Business (25 default seats)</option>
                                    <option value="business_trial">Business Trial (5 default seats)</option>
                                    <option value="business_plus">Business+ (100 default seats)</option>
                                </select>
                            </div>
                            <div className="gov-field">
                                <label htmlFor="biz-adm-seats">Seat limit</label>
                                <input id="biz-adm-seats" type="number" min={1} max={500} className="gov-input" value={newSeats} onChange={e => setNewSeats(Number(e.target.value) || 25)} />
                            </div>
                        </div>
                        <div className="gov-actions-row">
                            <button type="submit" className="gov-btn gov-btn--primary" disabled={creating}>
                                {creating ? 'Saving…' : 'Create team & promote Admin'}
                            </button>
                        </div>
                    </form>
                )}

                <div className="gov-actions-row">
                    <input
                        aria-label="Search Business teams"
                        className="gov-input"
                        style={{ maxWidth: '300px' }}
                        placeholder="Search team name or admin email…"
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                    />
                </div>

                {loading ? (
                    <p className="gov-subtitle">Loading Business teams…</p>
                ) : (
                    <div className="gov-table-wrap">
                        <table className="gov-table">
                            <thead>
                                <tr>
                                    <th>Business Team</th>
                                    <th>Main Business Admin</th>
                                    <th>Plan</th>
                                    <th>Seat Allocation</th>
                                    <th>Status</th>
                                    <th>Inspect & CRUD</th>
                                </tr>
                            </thead>
                            <tbody>
                                {filteredTeams.map(team => {
                                    const isOpen = expandedTeamId === team.id;
                                    return (
                                        <Fragment key={team.id}>
                                            <tr className={isOpen ? 'is-expanded-row' : ''}>
                                                <td className="gov-td-primary">
                                                    <div className="gov-cell-stack">
                                                        <span className="gov-cell-title">{team.name}</span>
                                                        <span className="gov-cell-sub">{team.members.length} members listed</span>
                                                    </div>
                                                </td>
                                                <td data-label="Main Admin">
                                                    <div className="gov-cell-stack">
                                                        <span className="gov-cell-title">{team.ownerPending ? 'Pending owner registration' : team.ownerName}</span>
                                                        <span className="gov-cell-sub">{team.ownerEmail}</span>
                                                    </div>
                                                </td>
                                                <td data-label="Plan">
                                                    <div className="gov-cell-stack">
                                                        <span className="gov-badge gov-badge--accent">{team.plan}</span>
                                                        <span className="gov-cell-sub">
                                                            {team.billingSource === 'checkout' ? 'Paid checkout' : team.billingSource === 'admin' ? 'Admin provisioned' : 'Self-setup'}
                                                        </span>
                                                    </div>
                                                </td>
                                                <td data-label="Seats">
                                                    <SeatMeter used={team.activeMembers} reserved={team.pendingInvitations} limit={team.seatLimit} />
                                                </td>
                                                <td data-label="Status">
                                                    <span className={`gov-badge ${team.isActive ? 'gov-badge--success' : 'gov-badge--danger'}`}>
                                                        {team.isActive ? 'Active' : 'Suspended'}
                                                    </span>
                                                </td>
                                                <td data-label="Actions">
                                                    <button
                                                        type="button"
                                                        className={`gov-btn gov-btn--compact ${isOpen ? 'gov-btn--primary' : ''}`}
                                                        onClick={() => openTeam(team)}
                                                    >
                                                        {isOpen ? 'Close' : `View members (${team.members.length})`}
                                                    </button>
                                                </td>
                                            </tr>
                                            {isOpen && (
                                                <tr className="gov-drawer-row">
                                                    <td colSpan={6} className="gov-drawer-cell">
                                                        <div className="gov-stack">
                                                            <div className="gov-form-grid">
                                                                <div className="gov-field">
                                                                    <label htmlFor={`biz-${team.id}-name`}>Team name</label>
                                                                    <input id={`biz-${team.id}-name`} className="gov-input" value={editTeamName} onChange={e => setEditTeamName(e.target.value)} />
                                                                </div>
                                                                <div className="gov-field">
                                                                    <label htmlFor={`biz-${team.id}-plan`}>Plan tier</label>
                                                                    <select id={`biz-${team.id}-plan`} className="gov-select" value={editTeamPlan} onChange={e => setEditTeamPlan(e.target.value as 'business' | 'business_trial' | 'business_plus')}>
                                                                        <option value="business">Business</option>
                                                                        <option value="business_trial">Business Trial</option>
                                                                        <option value="business_plus">Business+</option>
                                                                    </select>
                                                                </div>
                                                                <div className="gov-field">
                                                                    <label htmlFor={`biz-${team.id}-seats`}>Seat limit</label>
                                                                    <input id={`biz-${team.id}-seats`} type="number" min={1} max={500} className="gov-input" value={editTeamSeats} onChange={e => setEditTeamSeats(Number(e.target.value) || 25)} />
                                                                </div>
                                                                <div className="gov-field">
                                                                    <label htmlFor={`biz-${team.id}-owner`}>Main Business Admin email (transfer)</label>
                                                                    <input id={`biz-${team.id}-owner`} type="email" className="gov-input" value={transferOwnerEmail} onChange={e => setTransferOwnerEmail(e.target.value)} />
                                                                </div>
                                                            </div>

                                                            <div className="gov-actions-row">
                                                                <button type="button" className="gov-btn gov-btn--primary" onClick={() => handlePatchTeam(team.id)}>
                                                                    Update Business Admin / Seats
                                                                </button>
                                                                <InlineConfirmButton
                                                                    label={team.isActive ? 'Suspend team' : 'Reactivate team'}
                                                                    confirmLabel={team.isActive ? 'Confirm suspend' : 'Confirm restore'}
                                                                    danger={team.isActive}
                                                                    onConfirm={() => team.isActive ? handleDeleteTeam(team.id) : handlePatchTeam(team.id, { isActive: true })}
                                                                />
                                                            </div>

                                                            <form className="gov-form-grid" onSubmit={e => handleAdminAddMember(e, team.id)}>
                                                                <div className="gov-field">
                                                                    <label htmlFor={`biz-${team.id}-mem-email`}>Add Business Admin or Member</label>
                                                                    <input id={`biz-${team.id}-mem-email`} type="email" className="gov-input" placeholder="member@company.com" value={addMemberEmail} onChange={e => setAddMemberEmail(e.target.value)} required />
                                                                </div>
                                                                <div className="gov-field">
                                                                    <label htmlFor={`biz-${team.id}-mem-role`}>Role</label>
                                                                    <select id={`biz-${team.id}-mem-role`} className="gov-select" value={addMemberRole} onChange={e => setAddMemberRole(e.target.value as 'admin' | 'manager' | 'member')}>
                                                                        <option value="member">Member</option>
                                                                        <option value="manager">Manager</option>
                                                                        <option value="admin">Business Team Admin</option>
                                                                    </select>
                                                                </div>
                                                                <div className="gov-field">
                                                                    <label htmlFor={`biz-${team.id}-mem-dept`}>Department</label>
                                                                    <input id={`biz-${team.id}-mem-dept`} className="gov-input" placeholder="Operations, Sales…" value={addMemberDept} onChange={e => setAddMemberDept(e.target.value)} />
                                                                </div>
                                                                <button type="submit" className="gov-btn gov-btn--primary">+ Add to team</button>
                                                            </form>

                                                            <div className="gov-table-wrap">
                                                                <table className="gov-table">
                                                                    <thead>
                                                                        <tr>
                                                                            <th>Team Member</th>
                                                                            <th>Role</th>
                                                                            <th>Added by</th>
                                                                            <th>Department</th>
                                                                            <th>Status</th>
                                                                            <th>Remove</th>
                                                                        </tr>
                                                                    </thead>
                                                                    <tbody>
                                                                        {team.members.map(m => (
                                                                            <tr key={m.userId}>
                                                                                <td className="gov-td-primary">
                                                                                    <div className="gov-cell-stack">
                                                                                        <span className="gov-cell-title">{m.displayName}</span>
                                                                                        <span className="gov-cell-sub">{m.email}</span>
                                                                                    </div>
                                                                                </td>
                                                                                <td data-label="Role"><span className="gov-badge gov-badge--accent">{m.role}</span></td>
                                                                                <td data-label="Added by">{m.addedByEmail || team.ownerEmail}</td>
                                                                                <td data-label="Department">{m.department || 'General'}</td>
                                                                                <td data-label="Status">
                                                                                    <span className={`gov-badge ${m.status === 'active' ? 'gov-badge--success' : 'gov-badge--warn'}`}>{m.status}</span>
                                                                                </td>
                                                                                <td data-label="Remove">
                                                                                    {m.role === 'owner' ? (
                                                                                        <span className="gov-cell-sub">Main Admin</span>
                                                                                    ) : (
                                                                                        <InlineConfirmButton
                                                                                            label="Remove"
                                                                                            removeLabel={`Remove workspace access for ${m.email}`}
                                                                                            confirmLabel="Confirm remove"
                                                                                            onConfirm={() => handleAdminRemoveMember(team.id, m.userId)}
                                                                                        />
                                                                                    )}
                                                                                </td>
                                                                            </tr>
                                                                        ))}
                                                                    </tbody>
                                                                </table>
                                                            </div>
                                                        </div>
                                                    </td>
                                                </tr>
                                            )}
                                        </Fragment>
                                    );
                                })}
                                {!filteredTeams.length && (
                                    <tr><td colSpan={6}><span className="gov-subtitle">No Business plan teams match your search.</span></td></tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
        </section>
    );
}
