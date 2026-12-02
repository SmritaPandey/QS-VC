import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { AUTH_API, clearSession, getToken } from '../lib/session';
import { downloadCsvRows } from '../lib/activity-reports';
import AnimatedNumber from './AnimatedNumber';
import AdminSpatialStage, { type SpatialActivityMetric } from './AdminSpatialStage';
import {
    PlanDistributionCard,
    PlatformTelemetryCard,
    QuarterlyFinanceChart,
    StatusDonutChart,
} from './AdminInteractiveCharts';
import '../styles/admin-analytics.css';

type Quarter = {
    quarter: string;
    meetingsCreated: number;
    accessTermsUpdated: number;
    installerDownloads: number;
    desktopAppActivations: number;
    financials: Array<{ currency: string; revenue: string; expenses: string; net: string }>;
};
type MoneyTotal = { currency: string; revenue: string; expenses: string; net: string };
type FinanceEntry = {
    id: string;
    type: 'revenue' | 'expense';
    category: string;
    amount: string;
    currency: string;
    description: string;
    occurredOn: string;
    createdAt: string;
    recordedBy: string;
};
type Analytics = {
    generatedAt: string;
    totals: {
        organisations: number;
        activeOrganisations: number;
        activeUsers: number;
        meetingsCreated: number;
        scheduledMeetings: number;
        activeMeetingRecords: number;
        endedMeetings: number;
        cancelledMeetings: number;
        recurringMeetingRecords: number;
        webinars: number;
        enterpriseAccessSeats: number;
        activeEnterpriseAccessSeats: number;
        installerDownloads: number;
        desktopAppActivations: number;
    };
    plans: Array<{ plan: string; organisations: number; activeOrganisations: number }>;
    meetingStatuses: Array<{ status: string; count: number }>;
    installerDownloadsByPlatform: Record<string, number>;
    desktopActivationsByPlatform: Array<{ platform: string; architecture: string; count: number }>;
    quarters: Quarter[];
    financialTotalsByCurrency: MoneyTotal[];
    recentFinancialEntries: FinanceEntry[];
};

const currencyOptions = ['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD', 'CAD', 'AUD'];

function money(value: string, currency: string) {
    const numeric = Number(value);
    try {
        return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(numeric);
    } catch {
        return `${currency} ${Number.isFinite(numeric) ? numeric.toLocaleString(undefined, { maximumFractionDigits: 2 }) : value}`;
    }
}

type LedgerSortField = 'occurredOn' | 'type' | 'category' | 'amount';

export default function AdminAnalytics({ onManageAccess, hosted = true }: { onManageAccess?: () => void; hosted?: boolean }) {
    const [quarters, setQuarters] = useState(4);
    const [activityMetric, setActivityMetric] = useState<SpatialActivityMetric>('meetingsCreated');
    const [attempt, setAttempt] = useState(0);
    const [data, setData] = useState<Analytics | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [saving, setSaving] = useState(false);
    const [ledgerMessage, setLedgerMessage] = useState('');
    const [ledgerError, setLedgerError] = useState('');

    // Interactive financial chart & ledger table state
    const [selectedCurrency, setSelectedCurrency] = useState<string>('');
    const [entryCurrency, setEntryCurrency] = useState<string>('INR');
    const [entryCurrencyDirty, setEntryCurrencyDirty] = useState(false);
    const [ledgerFilterType, setLedgerFilterType] = useState<'all' | 'revenue' | 'expense'>('all');
    const [ledgerSearch, setLedgerSearch] = useState('');
    const [ledgerSort, setLedgerSort] = useState<{ field: LedgerSortField; dir: 'asc' | 'desc' }>({
        field: 'occurredOn',
        dir: 'desc',
    });

    useEffect(() => {
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 10000);
        const token = getToken();
        let active = true;
        setLoading(true);
        setError('');
        fetch(`${AUTH_API}/api/auth/admin/analytics?quarters=${quarters}`, {
            headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
        }).then(async response => {
            if (!active || token !== getToken()) return;
            if (response.status === 401) { clearSession(token); return; }
            if (!response.ok) throw new Error();
            const raw = await response.json() as Partial<Analytics> | null;
            if (!raw || !raw.totals || !Array.isArray(raw.quarters) || !Array.isArray(raw.plans)) throw new Error();
            const result: Analytics = {
                generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : new Date().toISOString(),
                totals: raw.totals,
                plans: raw.plans,
                meetingStatuses: Array.isArray(raw.meetingStatuses) ? raw.meetingStatuses : [],
                installerDownloadsByPlatform: raw.installerDownloadsByPlatform && typeof raw.installerDownloadsByPlatform === 'object' ? raw.installerDownloadsByPlatform : {},
                desktopActivationsByPlatform: Array.isArray(raw.desktopActivationsByPlatform) ? raw.desktopActivationsByPlatform : [],
                quarters: raw.quarters.map(q => ({
                    ...q,
                    financials: Array.isArray(q?.financials) ? q.financials : [],
                })),
                financialTotalsByCurrency: Array.isArray(raw.financialTotalsByCurrency) ? raw.financialTotalsByCurrency : [],
                recentFinancialEntries: Array.isArray(raw.recentFinancialEntries) ? raw.recentFinancialEntries : [],
            };
            if (active && token === getToken()) {
                setData(result);
                if (!selectedCurrency && result.financialTotalsByCurrency.length) {
                    const first = result.financialTotalsByCurrency[0].currency;
                    setSelectedCurrency(first);
                    if (!entryCurrencyDirty) setEntryCurrency(first);
                }
            }
        }).catch(() => {
            if (active && token === getToken()) setError('Could not load global platform analytics. Try again.');
        }).finally(() => {
            window.clearTimeout(timeout);
            if (active) setLoading(false);
        });
        return () => { active = false; window.clearTimeout(timeout); controller.abort(); };
    }, [quarters, attempt]);

    useEffect(() => {
        const timer = window.setInterval(() => {
            if (!document.hidden) setAttempt(value => value + 1);
        }, 60000);
        return () => window.clearInterval(timer);
    }, []);

    async function addFinancialEntry(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (saving) return;
        const form = event.currentTarget;
        const fields = new FormData(form);
        const token = getToken();
        setSaving(true); setLedgerMessage(''); setLedgerError('');
        try {
            const response = await fetch(`${AUTH_API}/api/auth/admin/financial-entries`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: fields.get('type'), category: fields.get('category'), amount: fields.get('amount'),
                    currency: fields.get('currency'), occurredOn: fields.get('occurredOn'), description: fields.get('description'),
                }),
                signal: AbortSignal.timeout(10000),
            });
            if (getToken() !== token) return;
            if (response.status === 401) { clearSession(token); return; }
            if (!response.ok) {
                setLedgerError(response.status === 400 ? 'Check the entry details and try again.' : 'The financial entry could not be saved. Try again.');
                return;
            }
            form.reset();
            setLedgerMessage('Entry saved for all platform admins.');
            setAttempt(value => value + 1);
        } catch {
            if (getToken() === token) setLedgerError('The financial entry could not be saved. Try again.');
        } finally { setSaving(false); }
    }

    const activeCurrency = selectedCurrency || data?.financialTotalsByCurrency[0]?.currency || 'INR';

    const chooseCurrency = (currency: string) => {
        setSelectedCurrency(currency);
        if (!entryCurrencyDirty) setEntryCurrency(currency);
    };

    const filteredLedger = useMemo(() => {
        if (!Array.isArray(data?.recentFinancialEntries)) return [];
        const needle = ledgerSearch.trim().toLowerCase();
        const items = data.recentFinancialEntries.filter(entry => {
            if (ledgerFilterType !== 'all' && entry.type !== ledgerFilterType) return false;
            if (!needle) return true;
            return (
                (entry.category ?? '').toLowerCase().includes(needle) ||
                (entry.description ?? '').toLowerCase().includes(needle) ||
                (entry.recordedBy ?? '').toLowerCase().includes(needle) ||
                (entry.currency ?? '').toLowerCase().includes(needle)
            );
        });
        const factor = ledgerSort.dir === 'asc' ? 1 : -1;
        return [...items].sort((a, b) => {
            if (ledgerSort.field === 'amount') {
                const na = Number(a.amount);
                const nb = Number(b.amount);
                return ((Number.isFinite(na) ? na : 0) - (Number.isFinite(nb) ? nb : 0)) * factor;
            }
            if (ledgerSort.field === 'type') return (a.type ?? '').localeCompare(b.type ?? '') * factor;
            if (ledgerSort.field === 'category') return (a.category ?? '').localeCompare(b.category ?? '') * factor;
            return (a.occurredOn ?? '').localeCompare(b.occurredOn ?? '') * factor;
        });
    }, [data?.recentFinancialEntries, ledgerFilterType, ledgerSearch, ledgerSort]);

    const toggleLedgerSort = (field: LedgerSortField) => {
        setLedgerSort(prev =>
            prev.field === field
                ? { field, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
                : { field, dir: field === 'occurredOn' || field === 'amount' ? 'desc' : 'asc' },
        );
    };

    const today = new Date().toISOString().slice(0, 10);

    return (
        <section className="admin-analytics" aria-labelledby="admin-analytics-title">
            <header className="admin-analytics-header">
                <div className="admin-analytics-heading">
                    <h2 id="admin-analytics-title">{hosted ? 'Activity and finances' : 'Installation activity'}</h2>
                    <div className="admin-analytics-meta-row">
                        <span>Calendar quarters use UTC</span>
                        {data && (
                            <span className="admin-sync-badge" role="status">
                                <span className="admin-live-dot" aria-hidden="true" />
                                Updated {new Date(data.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </span>
                        )}
                    </div>
                </div>
                <div className="admin-analytics-controls">
                    <label className="admin-select-field">
                        <span>Reporting period</span>
                        <select value={quarters} onChange={event => setQuarters(Number(event.target.value))}>
                            <option value={4}>Last 4 quarters</option>
                            <option value={8}>Last 8 quarters</option>
                            <option value={12}>Last 12 quarters</option>
                        </select>
                    </label>
                    <button
                        type="button"
                        className="admin-btn admin-btn--secondary"
                        disabled={loading}
                        onClick={() => setAttempt(value => value + 1)}
                    >
                        <span className={`mi mi-sm ${loading ? 'admin-spin' : ''}`} aria-hidden="true">refresh</span>
                        {loading ? 'Refreshing…' : 'Refresh'}
                    </button>
                </div>
            </header>

            {error ? (
                <div className="admin-feedback-banner is-error" role="alert">
                    <span className="mi mi-sm" aria-hidden="true">error</span>
                    <span>{error}</span>
                    <button type="button" className="admin-btn admin-btn--secondary admin-btn--compact" onClick={() => setAttempt(value => value + 1)}>
                        Retry
                    </button>
                </div>
            ) : !data ? (
                <div className="admin-skeleton-grid" role="status" aria-label="Loading shared platform analytics">
                    <span className="sr-only">Loading shared platform analytics…</span>
                    <div className="admin-skeleton-card" />
                    <div className="admin-skeleton-card" />
                    <div className="admin-skeleton-card" />
                </div>
            ) : (
                <>
                    <div className="admin-kpi-band">
                        <article className="admin-analytics-featured-total">
                            <div className="admin-kpi-top">
                                <span>Active organisations</span>
                                <span className="mi mi-sm" aria-hidden="true">corporate_fare</span>
                            </div>
                            <AnimatedNumber className="admin-analytics-featured-value" value={data.totals.activeOrganisations} />
                            <p>
                                of {data.totals.organisations.toLocaleString()} organisations currently marked active
                            </p>
                        </article>

                        <dl className="admin-analytics-counters" aria-label="Platform activity totals">
                            <div>
                                <dt>
                                    <span>Active user accounts</span>
                                    <span className="mi mi-sm" aria-hidden="true">group</span>
                                </dt>
                                <dd>
                                    <AnimatedNumber value={data.totals.activeUsers} />
                                    <span className="admin-kpi-sub">Verified non-suspended accounts</span>
                                </dd>
                            </div>
                            <div>
                                <dt>
                                    <span>Meetings created</span>
                                    <span className="mi mi-sm" aria-hidden="true">video_call</span>
                                </dt>
                                <dd>
                                    <AnimatedNumber value={data.totals.meetingsCreated} />
                                    <span className="admin-kpi-sub">
                                        {data.totals.activeMeetingRecords} live · {data.totals.scheduledMeetings} scheduled
                                    </span>
                                </dd>
                            </div>
                            <div>
                                <dt>
                                    <span>Quantum-Premise seats</span>
                                    <span className="mi mi-sm" aria-hidden="true">domain</span>
                                </dt>
                                <dd>
                                    <AnimatedNumber value={data.totals.activeEnterpriseAccessSeats} />
                                    <span className="admin-kpi-sub">of {data.totals.enterpriseAccessSeats} dated seats</span>
                                </dd>
                            </div>
                            <div>
                                <dt>
                                    <span>Desktop app activations</span>
                                    <span className="mi mi-sm" aria-hidden="true">desktop_windows</span>
                                </dt>
                                <dd>
                                    <AnimatedNumber value={data.totals.desktopAppActivations} />
                                    <span className="admin-kpi-sub">{data.totals.installerDownloads.toLocaleString()} installer transfers</span>
                                </dd>
                            </div>
                        </dl>
                    </div>

                    <div className="admin-analytics-spatial-row">
                        <AdminSpatialStage
                            quarters={data.quarters}
                            metric={activityMetric}
                            onMetricChange={setActivityMetric}
                        />
                        <StatusDonutChart
                            statuses={data.meetingStatuses}
                            scheduledMeetings={data.totals.scheduledMeetings}
                            recurringMeetingRecords={data.totals.recurringMeetingRecords}
                            webinars={data.totals.webinars}
                        />
                    </div>

                    <div className="admin-analytics-panels">
                        <PlanDistributionCard
                            plans={data.plans}
                            activeSeats={data.totals.activeEnterpriseAccessSeats}
                            totalSeats={data.totals.enterpriseAccessSeats}
                            hosted={hosted}
                            onManageAccess={onManageAccess}
                        />
                        <PlatformTelemetryCard
                            downloads={data.installerDownloadsByPlatform}
                            activations={data.desktopActivationsByPlatform}
                        />
                    </div>

                    {hosted && (
                        <section className="admin-analytics-finance" aria-labelledby="admin-finance-title">
                            <header className="admin-finance-header">
                                <div>
                                    <h2 id="admin-finance-title">Admin-recorded financial ledger</h2>
                                    <p>
                                        Entries are shared among platform admins. Totals are not connected to or reconciled with a payment provider or accounting system. Currencies are never combined.
                                    </p>
                                </div>
                                {data.financialTotalsByCurrency.length > 0 && (
                                    <div className="admin-segmented-group" role="group" aria-label="Select currency chart">
                                        {data.financialTotalsByCurrency.map(item => (
                                            <button
                                                key={item.currency}
                                                type="button"
                                                aria-pressed={activeCurrency === item.currency}
                                                className={`admin-seg-btn ${activeCurrency === item.currency ? 'is-active' : ''}`}
                                                onClick={() => chooseCurrency(item.currency)}
                                            >
                                                {item.currency}
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </header>

                            {data.financialTotalsByCurrency.length ? (
                                <div className="admin-analytics-finance-totals">
                                    {data.financialTotalsByCurrency.map(item => {
                                        const selected = activeCurrency === item.currency;
                                        return (
                                            <button
                                                key={item.currency}
                                                type="button"
                                                className={`admin-finance-currency-card ${selected ? 'is-active' : ''}`}
                                                aria-pressed={selected}
                                                onClick={() => chooseCurrency(item.currency)}
                                            >
                                                <div className="admin-finance-currency-head">
                                                    <h3>{item.currency}</h3>
                                                    <span>Select for chart</span>
                                                </div>
                                                <dl>
                                                    <div><dt>Revenue</dt><dd>{money(item.revenue, item.currency)}</dd></div>
                                                    <div><dt>Expenses</dt><dd>{money(item.expenses, item.currency)}</dd></div>
                                                    <div><dt>Recorded net</dt><dd className="is-net">{money(item.net, item.currency)}</dd></div>
                                                </dl>
                                            </button>
                                        );
                                    })}
                                </div>
                            ) : (
                                <p>No financial entries recorded yet.</p>
                            )}

                            {data.quarters.some(q => q.financials.some(f => f.currency === activeCurrency)) && (
                                <QuarterlyFinanceChart
                                    quarters={data.quarters}
                                    currency={activeCurrency}
                                    formatMoney={money}
                                />
                            )}

                            <div className="admin-analytics-ledger-grid">
                                <form className="admin-analytics-entry-form" onSubmit={addFinancialEntry}>
                                    <h3>Record a revenue or expense</h3>
                                    <p>
                                        Entries cannot be edited or deleted. Correct an entry with a new opposite-direction entry and explain it in the description.
                                    </p>
                                    <div className="admin-analytics-form-row">
                                        <label>
                                            Entry type
                                            <select name="type" required defaultValue="revenue">
                                                <option value="revenue">Revenue</option>
                                                <option value="expense">Expense</option>
                                            </select>
                                        </label>
                                        <label>
                                            Transaction date
                                            <input name="occurredOn" type="date" required defaultValue={today} />
                                        </label>
                                    </div>
                                    <label>
                                        Category
                                        <input name="category" required maxLength={80} placeholder="Subscription, hosting, support…" />
                                    </label>
                                    <div className="admin-analytics-form-row">
                                        <label>
                                            Amount
                                            <input name="amount" required inputMode="decimal" type="number" min="0.01" step="0.01" />
                                        </label>
                                        <label>
                                            Currency
                                            <select name="currency" value={entryCurrency} onChange={e => { setEntryCurrency(e.target.value); setEntryCurrencyDirty(true); }}>
                                                {currencyOptions.map(code => <option key={code} value={code}>{code}</option>)}
                                            </select>
                                        </label>
                                    </div>
                                    <label>
                                        Description
                                        <input name="description" required maxLength={500} placeholder="Invoice, receipt or adjustment reference" />
                                    </label>
                                    <button type="submit" className="admin-btn admin-btn--primary" disabled={saving}>
                                        {saving ? 'Saving…' : 'Save shared ledger entry'}
                                    </button>
                                    {ledgerMessage && <p className="admin-inline-status is-success" role="status">{ledgerMessage}</p>}
                                    {ledgerError && <p className="admin-inline-status is-error" role="alert">{ledgerError}</p>}
                                </form>

                                <section className="admin-ledger-table-card" aria-labelledby="admin-ledger-recent-title">
                                    <div className="admin-analytics-section-head">
                                        <h3 id="admin-ledger-recent-title">Recent ledger entries</h3>
                                        <button
                                            type="button"
                                            className="admin-btn admin-btn--secondary admin-btn--compact"
                                            disabled={!filteredLedger.length}
                                            onClick={() => downloadCsvRows(
                                                `qsvc-ledger-${today}.csv`,
                                                [
                                                    ['Date', 'Type', 'Category', 'Amount', 'Currency', 'Description', 'Recorded by'],
                                                    ...filteredLedger.map(e => [e.occurredOn, e.type, e.category, e.amount, e.currency, e.description, e.recordedBy]),
                                                ],
                                            )}
                                        >
                                            <span className="mi mi-sm" aria-hidden="true">download</span>
                                            Export CSV
                                        </button>
                                    </div>

                                    <div className="admin-ledger-toolbar">
                                        <div className="admin-segmented-group" role="group" aria-label="Filter entry type">
                                            {(['all', 'revenue', 'expense'] as const).map(kind => (
                                                <button
                                                    key={kind}
                                                    type="button"
                                                    className={`admin-seg-btn ${ledgerFilterType === kind ? 'is-active' : ''}`}
                                                    aria-pressed={ledgerFilterType === kind}
                                                    onClick={() => setLedgerFilterType(kind)}
                                                >
                                                    {kind === 'all' ? 'All' : kind === 'revenue' ? 'Revenue' : 'Expenses'}
                                                </button>
                                            ))}
                                        </div>
                                        <input
                                            type="search"
                                            className="admin-search-compact"
                                            aria-label="Filter recent ledger entries"
                                            placeholder="Search description or category"
                                            value={ledgerSearch}
                                            onChange={event => setLedgerSearch(event.target.value)}
                                        />
                                    </div>

                                    {filteredLedger.length > 0 ? (
                                        <>
                                        <div className="admin-mobile-sort">
                                            <label htmlFor="admin-ledger-mobile-sort">Sort entries</label>
                                            <select
                                                id="admin-ledger-mobile-sort"
                                                className="form-input"
                                                value={`${ledgerSort.field}:${ledgerSort.dir}`}
                                                onChange={e => {
                                                    const [field, dir] = e.target.value.split(':') as [LedgerSortField, 'asc' | 'desc'];
                                                    setLedgerSort({ field, dir });
                                                }}
                                            >
                                                <option value="occurredOn:desc">Date (newest)</option>
                                                <option value="occurredOn:asc">Date (oldest)</option>
                                                <option value="amount:desc">Amount (highest)</option>
                                                <option value="amount:asc">Amount (lowest)</option>
                                                <option value="category:asc">Category (A–Z)</option>
                                                <option value="type:asc">Type (A–Z)</option>
                                            </select>
                                        </div>
                                        <div className="admin-table-scroll admin-ledger-scroll" tabIndex={0} role="region" aria-label="Recent ledger entries table">
                                            <table className="admin-table admin-ledger-table">
                                                <thead>
                                                    <tr>
                                                        <th scope="col" aria-sort={ledgerSort.field === 'occurredOn' ? (ledgerSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                                            <button type="button" className="admin-sort-btn" onClick={() => toggleLedgerSort('occurredOn')}>
                                                                Date <span className="mi mi-sm" aria-hidden="true">{ledgerSort.field === 'occurredOn' ? (ledgerSort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                                            </button>
                                                        </th>
                                                        <th scope="col" aria-sort={ledgerSort.field === 'type' ? (ledgerSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                                            <button type="button" className="admin-sort-btn" onClick={() => toggleLedgerSort('type')}>
                                                                Type <span className="mi mi-sm" aria-hidden="true">{ledgerSort.field === 'type' ? (ledgerSort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                                            </button>
                                                        </th>
                                                        <th scope="col" aria-sort={ledgerSort.field === 'category' ? (ledgerSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                                            <button type="button" className="admin-sort-btn" onClick={() => toggleLedgerSort('category')}>
                                                                Details <span className="mi mi-sm" aria-hidden="true">{ledgerSort.field === 'category' ? (ledgerSort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                                            </button>
                                                        </th>
                                                        <th scope="col" className="admin-num-col" aria-sort={ledgerSort.field === 'amount' ? (ledgerSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                                            <button type="button" className="admin-sort-btn is-end" onClick={() => toggleLedgerSort('amount')}>
                                                                Amount <span className="mi mi-sm" aria-hidden="true">{ledgerSort.field === 'amount' ? (ledgerSort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}</span>
                                                            </button>
                                                        </th>
                                                    </tr>
                                                </thead>
                                                <tbody>
                                                    {filteredLedger.map(item => (
                                                        <tr key={item.id}>
                                                            <td data-label="Date" className="admin-compact-cell">{new Date(`${item.occurredOn}T00:00:00`).toLocaleDateString()}</td>
                                                            <td data-label="Type">
                                                                <span className={`status-badge ${item.type === 'revenue' ? 'status-active' : 'status-expense'}`}>
                                                                    {item.type === 'revenue' ? 'Revenue' : 'Expense'}
                                                                </span>
                                                            </td>
                                                            <td data-label="Details">
                                                                <div className="admin-ledger-detail">
                                                                    <span className="admin-ledger-cat">{item.category}</span>
                                                                    <span className="admin-ledger-desc">{item.description}</span>
                                                                    <small>Recorded by {item.recordedBy}</small>
                                                                </div>
                                                            </td>
                                                            <td data-label="Amount" className="admin-num-col">
                                                                <strong>{money(item.amount, item.currency)}</strong>
                                                            </td>
                                                        </tr>
                                                    ))}
                                                </tbody>
                                            </table>
                                        </div>
                                        </>
                                    ) : (
                                        <p className="admin-empty-copy">
                                            {data.recentFinancialEntries.length ? 'No entries match this filter.' : 'No entries have been recorded.'}
                                        </p>
                                    )}
                                </section>
                            </div>
                        </section>
                    )}
                </>
            )}
        </section>
    );
}
