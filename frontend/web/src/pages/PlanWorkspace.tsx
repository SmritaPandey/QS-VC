import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import AccountWorkspaceFrame from '../components/AccountWorkspaceFrame';
import { authFetchJson } from '../components/GovernanceUi';
import { useEntitlements, workspaceEnvironmentLabels } from '../lib/entitlements';
import { setSessionToken } from '../lib/session';
import RECORDING_STORAGE_GIB from '../../../../shared/recording-storage-gib.json';
import { useSession } from '../lib/use-session';
import '../styles/governance-workspaces.css';

export default function PlanWorkspace() {
    const navigate = useNavigate();
    const access = useEntitlements();
    const session = useSession();
    const [claimingId, setClaimingId] = useState<string | null>(null);
    const [claimError, setClaimError] = useState('');
    const storageLimit = RECORDING_STORAGE_GIB[access.plan as keyof typeof RECORDING_STORAGE_GIB] ?? 0;
    const features = [
        { key: 'ai_summary', label: 'AI meeting summaries' },
        { key: 'transcript_download', label: 'Transcript downloads' },
        { key: 'cloud_recording', label: 'Cloud recording' },
        { key: 'whiteboard_export', label: 'Whiteboard export' },
    ];
    const hasEnterprise = Boolean(access.enterpriseWorkspace);
    const hasBusiness = Boolean(access.businessWorkspace);
    const pendingInvites = access.pendingWorkspaceInvitations || [];

    const handleClaimPending = async (kind: 'enterprise' | 'business', invitationId: string) => {
        setClaimingId(invitationId);
        setClaimError('');
        try {
            const res = await authFetchJson<{ sessionToken?: string | null }>(
                kind === 'enterprise' ? '/api/auth/workspace/enterprise/claim' : '/api/auth/workspace/business/claim',
                { method: 'POST', body: JSON.stringify({ invitationId }) },
            );
            if (res.sessionToken) setSessionToken(res.sessionToken);
            window.dispatchEvent(new Event('qsvc:entitlements-refresh'));
            navigate(kind === 'enterprise' ? '/enterprise' : '/business');
        } catch (err) {
            setClaimError(err instanceof Error ? err.message : 'Unable to claim workspace invitation.');
        } finally {
            setClaimingId(null);
        }
    };

    return (
        <AccountWorkspaceFrame>
            <div className="gov-container">
                <section className="gov-card" aria-labelledby="workspace-heading">
                    <div className="gov-card-head">
                        <div>
                            <h1 id="workspace-heading" className="gov-title">Plan and workspace consoles</h1>
                            <p className="gov-subtitle">
                                Manage your active plan tier, switch into Business Team or Enterprise Control consoles, and verify available features.
                            </p>
                        </div>
                    </div>

                    <div className="gov-kpi-grid">
                        <div className="gov-dept-row">
                            <span className="gov-kpi-label">Account</span>
                            <span className="gov-cell-title">{session.status === 'authenticated' ? (session.profile?.email || 'Signed in') : 'Signed out'}</span>
                        </div>
                        <div className="gov-dept-row">
                            <span className="gov-kpi-label">Environment</span>
                            <span className="gov-cell-title">{access.environment ? workspaceEnvironmentLabels[access.environment] : 'Cloud workspace'}</span>
                        </div>
                        <div className="gov-dept-row">
                            <span className="gov-kpi-label">Active plan</span>
                            <span className="gov-cell-title">
                                {access.plan}{access.businessSeatLimit ? ` · ${access.businessSeatLimit} team seats` : access.enterpriseSeatLimit ? ` · ${access.enterpriseSeatLimit} licensed seats` : ''}
                            </span>
                        </div>
                        <div className="gov-dept-row">
                            <span className="gov-kpi-label">Cloud storage</span>
                            <span className="gov-cell-title">{storageLimit > 0 ? `${storageLimit} GiB` : 'Not included'}</span>
                        </div>
                    </div>

                    <div className="gov-checkbox-grid" aria-label="Included features">
                        {features.map(item => {
                            const enabled = access.isPlatformAdmin || access.features.includes(item.key);
                            return (
                                <div key={item.key} className="gov-dept-row">
                                    <span className="gov-cell-title">{item.label}</span>
                                    <span className={`gov-badge ${enabled ? 'gov-badge--success' : ''}`}>
                                        {enabled ? 'Enabled' : 'Not on active plan'}
                                    </span>
                                </div>
                            );
                        })}
                    </div>
                </section>

                {pendingInvites.length > 0 && (
                    <section className="gov-card" aria-label="Pending team and organisation invitations">
                        <div className="gov-card-head">
                            <div>
                                <h2>Pending workspace invitations</h2>
                                <p className="gov-subtitle">Claim your seat directly without hunting for an email token.</p>
                            </div>
                        </div>
                        {claimError && <div className="gov-banner gov-banner--error" role="alert">{claimError}</div>}
                        <div className="gov-stack">
                            {pendingInvites.map(inv => (
                                <div key={inv.invitationId} className="gov-dept-row">
                                    <div>
                                        <span className="gov-cell-title">
                                            {inv.workspaceName} ({inv.kind === 'enterprise' ? 'Enterprise' : 'Business Team'})
                                        </span>
                                        <p className="gov-cell-sub">
                                            Role: {inv.role}{inv.department ? ` · ${inv.department}` : ''}
                                        </p>
                                    </div>
                                    <button
                                        type="button"
                                        className="gov-btn gov-btn--primary"
                                        disabled={claimingId === inv.invitationId}
                                        onClick={() => void handleClaimPending(inv.kind, inv.invitationId)}
                                    >
                                        {claimingId === inv.invitationId ? 'Joining…' : 'Accept & Open Console'}
                                    </button>
                                </div>
                            ))}
                        </div>
                    </section>
                )}

                <section className="gov-card" aria-labelledby="workspace-consoles-heading">
                    <div className="gov-card-head">
                        <div>
                            <h2 id="workspace-consoles-heading">Dedicated Dashboards & Governance</h2>
                            <p className="gov-subtitle">Each tier uses its own workspace console and role boundaries.</p>
                        </div>
                    </div>
                    <div className="gov-actions-row">
                        {(hasBusiness || access.isPlatformAdmin) && (
                            <Link className="gov-btn gov-btn--primary" to="/business">
                                Business Team Dashboard
                            </Link>
                        )}
                        {(hasEnterprise || access.isPlatformAdmin) && (
                            <Link className="gov-btn gov-btn--primary" to="/enterprise">
                                Enterprise Control Console
                            </Link>
                        )}
                        {access.isPlatformAdmin && (
                            <Link className="gov-btn" to="/admin">
                                Super Admin Control Plane
                            </Link>
                        )}
                        <Link className="gov-btn" to="/organisation/meeting-admins">Meeting admins & delegates</Link>
                        <Link className="gov-btn" to="/organisation/sso">Organisation SSO</Link>
                        <Link className="gov-btn" to="/pricing">Manage plan</Link>
                    </div>
                </section>
            </div>
        </AccountWorkspaceFrame>
    );
}
