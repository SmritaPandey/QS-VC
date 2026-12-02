import { useEffect, useMemo, useState } from 'react';
import { AUTH_API, clearSession, getToken } from '../lib/session';
import { downloadCsvRows } from '../lib/activity-reports';
import '../styles/download-leads.css';

type Lead = { id: string; name: string; email: string; platform: string; createdAt: string };
type SortField = 'name' | 'email' | 'platform' | 'createdAt';

export default function DownloadLeads() {
    const [data, setData] = useState<{ leads: Lead[]; nextCursor: string | null }>();
    const [cursor, setCursor] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);
    const [syncedAt, setSyncedAt] = useState<Date>();
    const [search, setSearch] = useState('');
    const [platformFilter, setPlatformFilter] = useState('all');
    const [sort, setSort] = useState<{ field: SortField; dir: 'asc' | 'desc' }>({ field: 'createdAt', dir: 'desc' });

    useEffect(() => {
        const controller = new AbortController();
        const token = getToken();
        let fetching = false;
        async function refresh() {
            if (fetching) return;
            fetching = true;
            setLoading(true);
            try {
                const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
                const response = await fetch(`${AUTH_API}/api/auth/enterprise/download-leads${query}`, {
                    cache: 'no-store', headers: { Authorization: `Bearer ${token}` },
                    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
                });
                if (controller.signal.aborted || getToken() !== token) return;
                if (response.status === 401) { clearSession(token); return; }
                if (response.status === 403) { setData(undefined); throw new Error(); }
                if (!response.ok) throw new Error();
                const result = await response.json();
                if (controller.signal.aborted || getToken() !== token) return;
                if (!result || !Array.isArray(result.leads)) throw new Error();
                setData(result); setError(''); setSyncedAt(new Date());
            } catch {
                if (!controller.signal.aborted) setError('Download leads could not be synced. Try refreshing.');
            } finally {
                fetching = false;
                if (!controller.signal.aborted) setLoading(false);
            }
        }
        void refresh();
        const interval = window.setInterval(() => {
            if (!document.hidden) void refresh();
        }, 30_000);
        return () => { controller.abort(); window.clearInterval(interval); };
    }, [cursor, attempt]);

    const platforms = useMemo(() => {
        if (!Array.isArray(data?.leads)) return [];
        return Array.from(new Set(data.leads.map(lead => lead.platform || 'unknown'))).sort();
    }, [data?.leads]);

    const visibleLeads = useMemo(() => {
        if (!Array.isArray(data?.leads)) return [];
        const needle = search.trim().toLowerCase();
        const filtered = data.leads.filter(lead => {
            if (platformFilter !== 'all' && lead.platform !== platformFilter) return false;
            if (!needle) return true;
            return (
                (lead.name ?? '').toLowerCase().includes(needle) ||
                (lead.email ?? '').toLowerCase().includes(needle) ||
                (lead.platform ?? '').toLowerCase().includes(needle)
            );
        });
        const factor = sort.dir === 'asc' ? 1 : -1;
        return [...filtered].sort((a, b) => {
            if (sort.field === 'createdAt') {
                const ta = Date.parse(a.createdAt || '') || 0;
                const tb = Date.parse(b.createdAt || '') || 0;
                return (ta - tb) * factor;
            }
            return (a[sort.field] ?? '').localeCompare(b[sort.field] ?? '') * factor;
        });
    }, [data?.leads, platformFilter, search, sort]);

    const toggleSort = (field: SortField) => {
        setSort(prev =>
            prev.field === field
                ? { field, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
                : { field, dir: field === 'createdAt' ? 'desc' : 'asc' },
        );
    };

    return (
        <section className="download-leads-section" aria-labelledby="download-leads-title">
            <div className="tab-header">
                <div>
                    <h2 id="download-leads-title">Live follow-up queue</h2>
                    <p>People who requested sales follow-up before downloading QS-VC. These requests do not confirm a completed download.</p>
                    <p className="download-leads-meta">
                        <span className="admin-live-dot" aria-hidden="true" />
                        Refreshes every 30 seconds.{syncedAt && ` Last synced ${syncedAt.toLocaleTimeString()}.`}
                    </p>
                </div>
                <div className="download-leads-header-actions">
                    <button
                        className="admin-btn admin-btn--secondary"
                        type="button"
                        disabled={!visibleLeads.length}
                        onClick={() => downloadCsvRows(
                            `qsvc-download-leads-${new Date().toISOString().slice(0, 10)}.csv`,
                            [
                                ['Name', 'Organisation email', 'Package', 'Requested'],
                                ...visibleLeads.map(l => [l.name, l.email, l.platform, l.createdAt]),
                            ],
                        )}
                    >
                        <span className="mi mi-sm" aria-hidden="true">download</span>
                        Export CSV
                    </button>
                    <button className="admin-btn admin-btn--secondary" type="button" disabled={loading} onClick={() => setAttempt(value => value + 1)}>
                        <span className={`mi mi-sm ${loading ? 'admin-spin' : ''}`} aria-hidden="true">refresh</span>
                        {loading ? 'Syncing…' : 'Refresh'}
                    </button>
                </div>
            </div>

            {Array.isArray(data?.leads) && data.leads.length > 0 && (
                <div className="admin-leads-toolbar">
                    <input
                        type="search"
                        className="form-input"
                        aria-label="Filter leads by name or email"
                        placeholder="Search leads by name or email"
                        value={search}
                        onChange={event => setSearch(event.target.value)}
                    />
                    <select
                        className="form-input"
                        aria-label="Filter by package"
                        value={platformFilter}
                        onChange={event => setPlatformFilter(event.target.value)}
                    >
                        <option value="all">All packages</option>
                        {platforms.map(platform => <option key={platform} value={platform}>{platform}</option>)}
                    </select>
                </div>
            )}

            {error && <p className="admin-inline-status is-error" role="alert">{error}{data && ' Previously synced results are shown below.'}</p>}
            {!data && loading && <p role="status">Loading download leads…</p>}

            {data && (visibleLeads.length ? (
                <>
                <div className="admin-mobile-sort">
                    <label htmlFor="admin-leads-mobile-sort">Sort requests</label>
                    <select
                        id="admin-leads-mobile-sort"
                        className="form-input"
                        value={`${sort.field}:${sort.dir}`}
                        onChange={e => {
                            const [field, dir] = e.target.value.split(':') as [SortField, 'asc' | 'desc'];
                            setSort({ field, dir });
                        }}
                    >
                        <option value="createdAt:desc">Requested (newest)</option>
                        <option value="createdAt:asc">Requested (oldest)</option>
                        <option value="name:asc">Name (A–Z)</option>
                        <option value="email:asc">Email (A–Z)</option>
                        <option value="platform:asc">Package (A–Z)</option>
                    </select>
                </div>
                <div className="admin-table-scroll download-leads-table" tabIndex={0} role="region" aria-label="Download leads">
                    <table className="admin-table">
                        <caption className="sr-only">Sales follow-up requests</caption>
                        <thead>
                            <tr>
                                <th scope="col" aria-sort={sort.field === 'name' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                    <button type="button" className="admin-sort-btn" onClick={() => toggleSort('name')}>
                                        Name <span className="mi mi-sm" aria-hidden="true">{sort.field === 'name' ? (sort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                    </button>
                                </th>
                                <th scope="col" aria-sort={sort.field === 'email' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                    <button type="button" className="admin-sort-btn" onClick={() => toggleSort('email')}>
                                        Organisation email <span className="mi mi-sm" aria-hidden="true">{sort.field === 'email' ? (sort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                    </button>
                                </th>
                                <th scope="col" aria-sort={sort.field === 'platform' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                    <button type="button" className="admin-sort-btn" onClick={() => toggleSort('platform')}>
                                        Package <span className="mi mi-sm" aria-hidden="true">{sort.field === 'platform' ? (sort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                    </button>
                                </th>
                                <th scope="col" aria-sort={sort.field === 'createdAt' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                    <button type="button" className="admin-sort-btn" onClick={() => toggleSort('createdAt')}>
                                        Requested <span className="mi mi-sm" aria-hidden="true">{sort.field === 'createdAt' ? (sort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                    </button>
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {visibleLeads.map(lead => (
                                <tr key={lead.id}>
                                    <td data-label="Name">{lead.name}</td>
                                    <td data-label="Email">{lead.email}</td>
                                    <td data-label="Package"><code>{lead.platform}</code></td>
                                    <td data-label="Requested" className="admin-compact-cell"><time dateTime={lead.createdAt}>{new Date(lead.createdAt).toLocaleString()}</time></td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
                </>
            ) : (
                <div className="empty-state">
                    <div className="empty-icon"><span className="mi" aria-hidden="true">contact_mail</span></div>
                    <p>{Array.isArray(data?.leads) && data.leads.length ? 'No leads match your filters.' : 'No follow-up requests yet.'}</p>
                </div>
            ))}

            <div className="download-lead-actions">
                {cursor && (
                    <button className="admin-btn admin-btn--secondary" type="button" disabled={loading} onClick={() => { setCursor(null); setData(undefined); setSyncedAt(undefined); }}>
                        Back to latest
                    </button>
                )}
                {data?.nextCursor && (
                    <button className="admin-btn admin-btn--secondary" type="button" disabled={loading} onClick={() => { setCursor(data.nextCursor); setData(undefined); setSyncedAt(undefined); }}>
                        Older requests
                    </button>
                )}
            </div>
        </section>
    );
}
