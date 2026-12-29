import { useCallback, useEffect, useState } from 'react';
import '../styles/admin-intranet-updates.css';

interface DesktopArtifactSummary {
    filename: string;
    platform: 'win32' | 'darwin' | 'linux';
    arch: 'x64' | 'arm64';
    kind: 'installer' | 'portable';
    size: number;
    sha256: string;
}

interface UpdateHistoryEntry {
    timestamp?: string;
    action?: string;
    status?: string;
    version?: string;
    patchId?: string;
    advisoryId?: string;
    severity?: string;
    cves?: string[];
    restartedUnits?: string[];
}

interface IntranetUpdatesStatus {
    schema: number;
    generatedAt?: string;
    airgapMode: boolean;
    outboundDisabled: boolean;
    updateChannel: string;
    serverVersion: string;
    target: string;
    patchLevel: number;
    currentRelease?: string | null;
    previousRelease?: string | null;
    availableReleases?: string[];
    releaseKeys?: {
        ed25519PubSha256?: string;
        mlDsa65PubSha256?: string;
    };
    desktopFeed?: {
        version?: string;
        releaseDate?: string;
        severity?: string;
        advisoryId?: string;
        cves?: string[];
        minServerVersion?: string | null;
        releaseNotes?: string;
        artifacts: DesktopArtifactSummary[];
    } | null;
    recentHistory?: UpdateHistoryEntry[];
}

const RUNBOOK_COMMANDS = [
    {
        id: 'status',
        label: 'Check air-gap status & pinned keys',
        cmd: 'sudo qsvc-native airgap-status',
    },
    {
        id: 'verify',
        label: 'Verify dual-signed patch or full update (dry run)',
        cmd: 'sudo qsvc-native verify-update /path/to/qsvc-patch.tar.gz',
    },
    {
        id: 'apply',
        label: 'Apply server patch with auto-rollback health gate',
        cmd: 'sudo qsvc-native apply-update /path/to/qsvc-patch.tar.gz',
    },
    {
        id: 'desktop',
        label: 'Publish Intranet desktop client update to LAN feed',
        cmd: 'sudo qsvc-native publish-desktop /path/to/qsvc-desktop-1.2.0.tar.gz',
    },
    {
        id: 'rollback',
        label: 'Roll back to the previous verified server release',
        cmd: 'sudo qsvc-native rollback',
    },
    {
        id: 'receipt',
        label: 'Export hashed compliance & patch audit receipt',
        cmd: 'sudo qsvc-native export-update-receipt > qsvc-patch-receipt.json',
    },
];

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '—';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${bytes} B`;
}

function severityTone(severity?: string): string {
    const clean = (severity || '').toLowerCase();
    if (clean === 'critical') return 'critical';
    if (clean === 'high') return 'high';
    if (clean === 'moderate') return 'moderate';
    return 'ok';
}

export default function AdminIntranetUpdatesPanel({ hosted }: { hosted: boolean }) {
    const [status, setStatus] = useState<IntranetUpdatesStatus | null>(null);
    const [loading, setLoading] = useState(!hosted);
    const [error, setError] = useState('');
    const [copiedId, setCopiedId] = useState('');

    const loadStatus = useCallback(async () => {
        if (hosted) return;
        setLoading(true);
        setError('');
        try {
            const res = await fetch('/api/onprem/updates/status', {
                cache: 'no-store',
                signal: AbortSignal.timeout(8000),
            });
            if (res.status === 404) {
                setStatus(null);
                setError('This Intranet server predates the air-gapped update feed endpoint (/api/onprem/updates/status).');
                return;
            }
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const json = await res.json();
            if (!json || typeof json.serverVersion !== 'string') throw new Error('Invalid status snapshot');
            setStatus(json as IntranetUpdatesStatus);
        } catch {
            setError('Could not load local air-gap update status. Use sudo qsvc-native airgap-status on the server host.');
        } finally {
            setLoading(false);
        }
    }, [hosted]);

    useEffect(() => {
        void loadStatus();
    }, [loadStatus]);

    const copyCmd = async (id: string, cmd: string) => {
        try {
            await navigator.clipboard.writeText(cmd);
            setCopiedId(id);
            setTimeout(() => setCopiedId(prev => prev === id ? '' : prev), 2000);
        } catch {
            setCopiedId('');
        }
    };

    return (
        <section className="admin-airgap-panel" aria-labelledby="admin-airgap-heading">
            <header className="admin-airgap-header">
                <div>
                    <h2 id="admin-airgap-heading">Air-gapped updates &amp; security patches</h2>
                    <p>
                        Manage offline server releases, incremental CVE security patches, and the LAN desktop client update feed.
                        Every package requires dual Ed25519 + ML-DSA-65 post-quantum signatures verified against pinned release keys.
                    </p>
                </div>
                {!hosted && (
                    <button type="button" className="admin-btn admin-btn--secondary" disabled={loading} onClick={() => void loadStatus()}>
                        {loading ? 'Refreshing…' : 'Refresh status'}
                    </button>
                )}
            </header>

            {hosted ? (
                <div className="admin-airgap-card">
                    <span className="admin-airgap-badge">Hosted online environment</span>
                    <h3>On-premises / Intranet distribution workflow</h3>
                    <p>
                        This dashboard is running on the hosted online service. For air-gapped Intranet deployments, build dual-signed
                        patches and desktop update bundles on your connected release station using <code>build-patch.py</code> and{' '}
                        <code>build-desktop-bundle.py</code>, transfer them across your approved USB or data diode, and apply them locally
                        with <code>sudo qsvc-native</code>.
                    </p>
                    <div className="admin-airgap-cmd-list">
                        {RUNBOOK_COMMANDS.map(item => (
                            <div key={item.id} className="admin-airgap-cmd">
                                <div>
                                    <strong>{item.label}</strong>
                                    <code>{item.cmd}</code>
                                </div>
                                <button type="button" className="admin-btn admin-btn--secondary" onClick={() => void copyCmd(item.id, item.cmd)}>
                                    {copiedId === item.id ? 'Copied' : 'Copy'}
                                </button>
                            </div>
                        ))}
                    </div>
                </div>
            ) : (
                <>
                    {error && (
                        <div className="admin-airgap-empty" role="alert">{error}</div>
                    )}

                    <div className="admin-airgap-stats">
                        <div className="admin-airgap-stat">
                            <span>Air-gap posture</span>
                            <strong>{status ? (status.airgapMode ? 'Strict air-gap' : 'Private LAN') : 'Unknown'}</strong>
                            <small>{status?.outboundDisabled ? 'Outbound internet defaults disabled' : 'Channel: ' + (status?.updateChannel || 'security')}</small>
                        </div>
                        <div className="admin-airgap-stat">
                            <span>Server release</span>
                            <strong>{status?.serverVersion || '—'}</strong>
                            <small>Patch level {status?.patchLevel ?? 0} · {status?.target || 'x86-64'}</small>
                        </div>
                        <div className="admin-airgap-stat">
                            <span>Desktop LAN feed</span>
                            <strong>{status?.desktopFeed?.version || 'Not published'}</strong>
                            <small>
                                {status?.desktopFeed
                                    ? `${status.desktopFeed.artifacts.length} signed client build${status.desktopFeed.artifacts.length === 1 ? '' : 's'}`
                                    : '/updates/desktop/'}
                            </small>
                        </div>
                        <div className="admin-airgap-stat">
                            <span>Rollback target</span>
                            <strong>{status?.previousRelease || 'None'}</strong>
                            <small>{status?.availableReleases ? `${status.availableReleases.length} release snapshot(s) on disk` : 'Immutable release dirs'}</small>
                        </div>
                    </div>

                    <div className="admin-airgap-grid">
                        <div className="admin-airgap-card">
                            <h3>Pinned release signing keys</h3>
                            <p>Read-only root-owned trust anchors stored at <code>/etc/qsvc/native/release-keys/</code>. Both signatures must pass before any patch or desktop build is staged.</p>
                            <dl className="admin-airgap-kv">
                                <div>
                                    <dt>Ed25519 public key SHA-256</dt>
                                    <dd>{status?.releaseKeys?.ed25519PubSha256 || 'Not pinned'}</dd>
                                </div>
                                <div>
                                    <dt>ML-DSA-65 post-quantum key SHA-256</dt>
                                    <dd>{status?.releaseKeys?.mlDsa65PubSha256 || 'Not pinned'}</dd>
                                </div>
                                <div>
                                    <dt>Update policy channel</dt>
                                    <dd>{status?.updateChannel || 'security'} (downgrades blocked)</dd>
                                </div>
                            </dl>
                        </div>

                        <div className="admin-airgap-card">
                            <h3>Intranet desktop feed</h3>
                            <p>Desktop clients check only <code>/updates/desktop/desktop-manifest.json</code> on this server. No internet connection is used.</p>
                            {status?.desktopFeed ? (
                                <>
                                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                                        <span className="admin-airgap-badge" data-tone={severityTone(status.desktopFeed.severity)}>
                                            {status.desktopFeed.severity || 'feature'}
                                        </span>
                                        <strong>v{status.desktopFeed.version}</strong>
                                        {status.desktopFeed.advisoryId && <code>{status.desktopFeed.advisoryId}</code>}
                                    </div>
                                    {status.desktopFeed.releaseNotes && <p>{status.desktopFeed.releaseNotes}</p>}
                                    <div className="admin-airgap-table-wrap">
                                        <table className="admin-airgap-table">
                                            <thead>
                                                <tr>
                                                    <th>Platform</th>
                                                    <th>File</th>
                                                    <th>Size</th>
                                                    <th>SHA-256</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {status.desktopFeed.artifacts.map(art => (
                                                    <tr key={art.filename}>
                                                        <td>{art.platform} / {art.arch}</td>
                                                        <td><code>{art.filename}</code></td>
                                                        <td>{formatBytes(art.size)}</td>
                                                        <td><code>{art.sha256.slice(0, 14)}…</code></td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                </>
                            ) : (
                                <div className="admin-airgap-empty">
                                    No desktop update bundle has been published yet. Run <code>sudo qsvc-native publish-desktop</code> after transferring a signed desktop bundle.
                                </div>
                            )}
                        </div>

                        <div className="admin-airgap-card admin-airgap-card--full">
                            <h3>Applied patches &amp; security audit history</h3>
                            {status?.recentHistory && status.recentHistory.length > 0 ? (
                                <div className="admin-airgap-table-wrap">
                                    <table className="admin-airgap-table">
                                        <thead>
                                            <tr>
                                                <th>Timestamp</th>
                                                <th>Action</th>
                                                <th>Version / Patch</th>
                                                <th>Severity</th>
                                                <th>CVEs</th>
                                                <th>Status</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {status.recentHistory.map((entry, idx) => (
                                                <tr key={`${entry.timestamp || 'row'}-${idx}`}>
                                                    <td>{entry.timestamp ? new Date(entry.timestamp).toLocaleString() : '—'}</td>
                                                    <td>{entry.action || '—'}</td>
                                                    <td>{entry.version || '—'}{entry.patchId ? ` · ${entry.patchId}` : ''}</td>
                                                    <td><span className="admin-airgap-badge" data-tone={severityTone(entry.severity)}>{entry.severity || 'feature'}</span></td>
                                                    <td>{entry.cves?.length ? entry.cves.join(', ') : '—'}</td>
                                                    <td><span className="admin-airgap-badge" data-tone={entry.status === 'ROLLED_BACK' ? 'high' : 'ok'}>{entry.status || 'OK'}</span></td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            ) : (
                                <div className="admin-airgap-empty">No post-install patches or desktop feed publications recorded yet.</div>
                            )}
                        </div>

                        <div className="admin-airgap-card admin-airgap-card--full">
                            <h3>Operator CLI runbook (run over SSH / console as root)</h3>
                            <p>For security, applying patches and changing trust keys remain root-only CLI actions — never exposed as an unguarded web upload.</p>
                            <div className="admin-airgap-cmd-list">
                                {RUNBOOK_COMMANDS.map(item => (
                                    <div key={item.id} className="admin-airgap-cmd">
                                        <div>
                                            <strong>{item.label}</strong>
                                            <code>{item.cmd}</code>
                                        </div>
                                        <button type="button" className="admin-btn admin-btn--secondary" onClick={() => void copyCmd(item.id, item.cmd)}>
                                            {copiedId === item.id ? 'Copied' : 'Copy'}
                                        </button>
                                    </div>
                                ))}
                            </div>
                        </div>
                    </div>
                </>
            )}
        </section>
    );
}
