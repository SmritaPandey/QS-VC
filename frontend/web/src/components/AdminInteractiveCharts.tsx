import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import AnimatedNumber from './AnimatedNumber';

export const CHART_COLORS = ['#006d77', '#3b66a8', '#b8682c', '#6e5f9c', '#3c7a5c', '#c9364f'];

const statusNames: Record<string, string> = {
    waiting: 'Waiting',
    scheduled: 'Scheduled',
    active: 'Marked active',
    ended: 'Ended',
    cancelled: 'Cancelled',
    completed: 'Completed',
};

const platformNames: Record<string, string> = {
    windows: 'Windows',
    'macos-arm64': 'Mac · Apple silicon',
    'macos-x64': 'Mac · Intel',
    'linux-x64': 'Linux · x64',
    win32: 'Windows',
    darwin: 'Mac',
    linux: 'Linux',
    x64: 'Intel / x64',
    arm64: 'Apple silicon / ARM64',
};

export function StatusDonutChart({
    statuses,
    scheduledMeetings,
    recurringMeetingRecords,
    webinars,
}: {
    statuses: Array<{ status: string; count: number }>;
    scheduledMeetings: number;
    recurringMeetingRecords: number;
    webinars: number;
}) {
    const [activeStatus, setActiveStatus] = useState<string | null>(null);
    const total = useMemo(() => statuses.reduce((sum, item) => sum + item.count, 0), [statuses]);

    const radius = 78;
    const circumference = 2 * Math.PI * radius;

    const slices = useMemo(() => {
        let cumulative = 0;
        return statuses.map((item, index) => {
            const share = total > 0 ? item.count / total : 0;
            const dash = share * circumference;
            const offset = -cumulative * circumference;
            cumulative += share;
            return {
                ...item,
                label: Object.prototype.hasOwnProperty.call(statusNames, item.status) ? statusNames[item.status] : item.status,
                color: CHART_COLORS[index % CHART_COLORS.length],
                pct: Math.round(share * 1000) / 10,
                dash,
                offset,
            };
        });
    }, [statuses, total, circumference]);

    const activeSlice = slices.find(s => s.status === activeStatus) || null;

    return (
        <section className="admin-analytics-status-card" aria-labelledby="admin-status-title">
            <div className="admin-analytics-section-head">
                <div>
                    <h2 id="admin-status-title">Meeting record status</h2>
                    <p>Click or hover any status segment to inspect distribution.</p>
                </div>
                {activeSlice && (
                    <button
                        type="button"
                        className="admin-btn admin-btn--ghost admin-btn--compact"
                        onClick={() => setActiveStatus(null)}
                    >
                        Reset selection
                    </button>
                )}
            </div>

            {total > 0 ? (
                <div className="admin-donut-layout">
                    <div className="admin-donut-svg-wrap">
                        <svg viewBox="0 0 200 200" className="admin-donut-svg" role="img" aria-label="Meeting status distribution chart">
                            <circle cx="100" cy="100" r={radius} fill="none" className="admin-donut-track" strokeWidth="22" />
                            <g transform="rotate(-90 100 100)">
                                {slices.map(slice => {
                                    const selected = activeStatus === slice.status;
                                    const dimmed = activeStatus !== null && !selected;
                                    return (
                                        <circle
                                            key={slice.status}
                                            cx="100"
                                            cy="100"
                                            r={radius}
                                            fill="none"
                                            stroke={slice.color}
                                            strokeWidth={selected ? 28 : 22}
                                            strokeDasharray={`${Math.max(0, slice.dash - 2)} ${circumference}`}
                                            strokeDashoffset={slice.offset}
                                            opacity={dimmed ? 0.38 : 1}
                                            className="admin-donut-segment"
                                            tabIndex={0}
                                            role="button"
                                            aria-label={`${slice.label}: ${slice.count} (${slice.pct}%)`}
                                            aria-pressed={selected}
                                            onClick={() => setActiveStatus(curr => (curr === slice.status ? null : slice.status))}
                                            onMouseEnter={() => setActiveStatus(slice.status)}
                                            onMouseLeave={() => setActiveStatus(null)}
                                            onKeyDown={event => {
                                                if (event.key === 'Enter' || event.key === ' ') {
                                                    event.preventDefault();
                                                    setActiveStatus(curr => (curr === slice.status ? null : slice.status));
                                                }
                                            }}
                                        />
                                    );
                                })}
                            </g>
                        </svg>
                        <div className="admin-donut-center" aria-live="polite">
                            <span>{activeSlice ? activeSlice.label : 'Total records'}</span>
                            <strong><AnimatedNumber value={activeSlice ? activeSlice.count : total} /></strong>
                            <small>{activeSlice ? `${activeSlice.pct}% share` : `${slices.length} statuses`}</small>
                        </div>
                    </div>

                    <ul className="admin-donut-legend">
                        {slices.map(slice => {
                            const isSelected = activeStatus === slice.status;
                            return (
                                <li key={slice.status}>
                                    <button
                                        type="button"
                                        className={`admin-legend-btn ${isSelected ? 'is-active' : ''}`}
                                        aria-pressed={isSelected}
                                        onClick={() => setActiveStatus(curr => (curr === slice.status ? null : slice.status))}
                                        onMouseEnter={() => setActiveStatus(slice.status)}
                                        onMouseLeave={() => setActiveStatus(null)}
                                    >
                                        <span className="admin-analytics-dot" aria-hidden="true" style={{ backgroundColor: slice.color }} />
                                        <span className="admin-legend-label">{slice.label}</span>
                                        <span className="admin-legend-meta">{slice.pct}%</span>
                                        <strong><AnimatedNumber value={slice.count} /></strong>
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                </div>
            ) : (
                <p className="admin-empty-copy">No meeting records yet.</p>
            )}

            <dl className="admin-analytics-mini-totals">
                <div><dt>Scheduled records</dt><dd><AnimatedNumber value={scheduledMeetings} /></dd></div>
                <div><dt>Recurring records</dt><dd><AnimatedNumber value={recurringMeetingRecords} /></dd></div>
                <div><dt>Webinar records</dt><dd><AnimatedNumber value={webinars} /></dd></div>
            </dl>
        </section>
    );
}

export function PlanDistributionCard({
    plans,
    activeSeats,
    totalSeats,
    hosted,
    onManageAccess,
}: {
    plans: Array<{ plan: string; organisations: number; activeOrganisations: number }>;
    activeSeats: number;
    totalSeats: number;
    hosted: boolean;
    onManageAccess?: () => void;
}) {
    const [hoveredPlan, setHoveredPlan] = useState<string | null>(null);
    const totalOrgs = useMemo(() => plans.reduce((sum, p) => sum + p.organisations, 0), [plans]);

    return (
        <section aria-labelledby="admin-plans-title">
            <div className="admin-analytics-section-head">
                <div>
                    <h2 id="admin-plans-title">Assigned plans by organisation</h2>
                    <p>Plan assignment is not proof of a paid subscription.</p>
                </div>
            </div>

            {plans.length > 0 ? (
                <>
                    <div className="admin-stacked-bar" role="group" aria-label="Organisation plan share">
                        {plans.map((item, index) => {
                            const widthPct = totalOrgs > 0 ? (item.organisations / totalOrgs) * 100 : 0;
                            const isActive = hoveredPlan === item.plan;
                            return (
                                <button
                                    key={item.plan}
                                    type="button"
                                    className={`admin-stacked-segment ${isActive ? 'is-active' : ''}`}
                                    style={{
                                        width: `${Math.max(4, widthPct)}%`,
                                        backgroundColor: CHART_COLORS[index % CHART_COLORS.length],
                                    }}
                                    title={`${item.plan}: ${item.organisations} organisations (${item.activeOrganisations} active)`}
                                    aria-label={`${item.plan}: ${item.organisations} organisations, ${item.activeOrganisations} active`}
                                    onMouseEnter={() => setHoveredPlan(item.plan)}
                                    onMouseLeave={() => setHoveredPlan(null)}
                                    onFocus={() => setHoveredPlan(item.plan)}
                                    onBlur={() => setHoveredPlan(null)}
                                />
                            );
                        })}
                    </div>

                    <ul className="admin-analytics-plan-list">
                        {plans.map((item, index) => {
                            const pct = totalOrgs > 0 ? Math.round((item.organisations / totalOrgs) * 100) : 0;
                            const highlighted = hoveredPlan === item.plan;
                            return (
                                <li
                                    key={item.plan}
                                    className={highlighted ? 'is-highlighted' : undefined}
                                    onMouseEnter={() => setHoveredPlan(item.plan)}
                                    onMouseLeave={() => setHoveredPlan(null)}
                                >
                                    <span className="admin-analytics-dot" aria-hidden="true" style={{ backgroundColor: CHART_COLORS[index % CHART_COLORS.length] }} />
                                    <span>{item.plan}</span>
                                    <small>{pct}% · <AnimatedNumber value={item.activeOrganisations} /> active</small>
                                    <strong><AnimatedNumber value={item.organisations} /></strong>
                                </li>
                            );
                        })}
                    </ul>
                </>
            ) : (
                <p>No plans are assigned.</p>
            )}

            <p className="admin-seat-summary">
                Quantum-Premise access: <strong><AnimatedNumber value={activeSeats} /></strong> active of{' '}
                <strong><AnimatedNumber value={totalSeats} /></strong> dated user seats.
            </p>

            <div className="admin-analytics-links">
                {hosted && <Link className="admin-btn admin-btn--secondary" to="/pricing">View plan catalogue</Link>}
                {onManageAccess && (
                    <button type="button" className="admin-btn admin-btn--primary" onClick={onManageAccess}>
                        Manage access terms
                    </button>
                )}
            </div>
        </section>
    );
}

export function PlatformTelemetryCard({
    downloads,
    activations,
}: {
    downloads: Record<string, number>;
    activations: Array<{ platform: string; architecture: string; count: number }>;
}) {
    const [tab, setTab] = useState<'installers' | 'activations'>('installers');

    const downloadEntries = Object.entries(platformNames)
        .filter(([key]) => key in downloads)
        .map(([key, name]) => ({ key, name, count: downloads[key] || 0 }));
    const maxDl = Math.max(1, ...downloadEntries.map(d => d.count));

    const activationEntries = activations.map(item => ({
        key: `${item.platform}-${item.architecture}`,
        name: `${platformNames[item.platform] || item.platform} · ${platformNames[item.architecture] || item.architecture}`,
        count: item.count,
    }));
    const maxAct = Math.max(1, ...activationEntries.map(a => a.count));

    const activeRows = tab === 'installers' ? downloadEntries : activationEntries;
    const rowMax = tab === 'installers' ? maxDl : maxAct;

    return (
        <section aria-labelledby="admin-installer-title">
            <div className="admin-analytics-section-head">
                <h2 id="admin-installer-title">Desktop &amp; installer telemetry</h2>
                <div className="admin-segmented-group" role="tablist" aria-label="Platform metric">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={tab === 'installers'}
                        className={`admin-seg-btn ${tab === 'installers' ? 'is-active' : ''}`}
                        onClick={() => setTab('installers')}
                    >
                        Transfers
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={tab === 'activations'}
                        className={`admin-seg-btn ${tab === 'activations' ? 'is-active' : ''}`}
                        onClick={() => setTab('activations')}
                    >
                        Activations
                    </button>
                </div>
            </div>

            <p>
                {tab === 'installers'
                    ? 'Completed installer transfers by platform. A completed response does not confirm installation.'
                    : 'One first sign-in report per local app profile and workspace. Reinstalling may count again.'}
            </p>

            {activeRows.length > 0 ? (
                <ul className="admin-platform-bars">
                    {activeRows.map((row, idx) => (
                        <li key={row.key}>
                            <div className="admin-platform-meta">
                                <span>{row.name}</span>
                                <strong><AnimatedNumber value={row.count} /></strong>
                            </div>
                            <span className="admin-analytics-track" aria-hidden="true">
                                <i
                                    style={{
                                        width: `${Math.round((row.count / rowMax) * 100)}%`,
                                        backgroundColor: CHART_COLORS[idx % CHART_COLORS.length],
                                    }}
                                />
                            </span>
                        </li>
                    ))}
                </ul>
            ) : (
                <p className="admin-empty-copy">No {tab === 'installers' ? 'transfers' : 'activations'} recorded yet.</p>
            )}
        </section>
    );
}

export function QuarterlyFinanceChart({
    quarters,
    currency,
    formatMoney,
}: {
    quarters: Array<{
        quarter: string;
        financials: Array<{ currency: string; revenue: string; expenses: string; net: string }>;
    }>;
    currency: string;
    formatMoney: (val: string, curr: string) => string;
}) {
    const [hoveredQuarter, setHoveredQuarter] = useState<string | null>(null);

    const series = useMemo(() => quarters.map(q => {
        const entry = q.financials.find(f => f.currency === currency);
        return {
            quarter: q.quarter,
            revenue: Number(entry?.revenue || 0),
            expenses: Number(entry?.expenses || 0),
            net: Number(entry?.net || 0),
            rawRevenue: entry?.revenue || '0',
            rawExpenses: entry?.expenses || '0',
            rawNet: entry?.net || '0',
        };
    }), [quarters, currency]);

    const maxAmount = Math.max(1, ...series.flatMap(s => [s.revenue, s.expenses]));
    const active = series.find(s => s.quarter === hoveredQuarter) || series[series.length - 1];

    return (
        <div className="admin-finance-chart-wrap">
            <div className="admin-finance-chart-head">
                <div>
                    <h4>Quarterly Revenue vs. Expenses ({currency})</h4>
                    {active && (
                        <p className="admin-finance-readout" aria-live="polite">
                            <span>{active.quarter}:</span>{' '}
                            Revenue <strong>{formatMoney(active.rawRevenue, currency)}</strong> · Expenses{' '}
                            <strong>{formatMoney(active.rawExpenses, currency)}</strong> · Net{' '}
                            <strong>{formatMoney(active.rawNet, currency)}</strong>
                        </p>
                    )}
                </div>
                <div className="admin-finance-legend" aria-hidden="true">
                    <span><i style={{ backgroundColor: '#006d77' }} />Revenue</span>
                    <span><i style={{ backgroundColor: '#b8682c' }} />Expenses</span>
                </div>
            </div>

            <div className="admin-finance-bars-grid" role="group" aria-label={`Quarterly financial comparison in ${currency}`}>
                {series.map(item => {
                    const revH = Math.round((item.revenue / maxAmount) * 100);
                    const expH = Math.round((item.expenses / maxAmount) * 100);
                    const isHovered = hoveredQuarter === item.quarter;
                    return (
                        <button
                            key={item.quarter}
                            type="button"
                            className={`admin-finance-q-col ${isHovered ? 'is-active' : ''}`}
                            onMouseEnter={() => setHoveredQuarter(item.quarter)}
                            onMouseLeave={() => setHoveredQuarter(null)}
                            onFocus={() => setHoveredQuarter(item.quarter)}
                            onClick={() => setHoveredQuarter(item.quarter)}
                            aria-label={`${item.quarter}: Revenue ${formatMoney(item.rawRevenue, currency)}, Expenses ${formatMoney(item.rawExpenses, currency)}, Net ${formatMoney(item.rawNet, currency)}`}
                        >
                            <div className="admin-finance-pair" aria-hidden="true">
                                <span className="admin-fin-bar is-rev" style={{ height: `${Math.max(item.revenue > 0 ? 4 : 0, revH)}%` }} />
                                <span className="admin-fin-bar is-exp" style={{ height: `${Math.max(item.expenses > 0 ? 4 : 0, expH)}%` }} />
                            </div>
                            <span className="admin-finance-q-label">{item.quarter}</span>
                        </button>
                    );
                })}
            </div>
        </div>
    );
}
