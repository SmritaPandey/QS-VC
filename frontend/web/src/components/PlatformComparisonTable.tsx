import { useState } from 'react';
import {
    COMPETITOR_COMPARISON_ROWS,
    WHY_QSVC_PILLARS,
    type ComparisonCategory,
    type ComparisonCell,
} from '../lib/plan-catalog';
import '../styles/platform-comparison.css';

type FilterKey = 'all' | ComparisonCategory;

const FILTERS: ReadonlyArray<{ key: FilterKey; label: string }> = [
    { key: 'all', label: 'All criteria' },
    { key: 'security', label: 'Security' },
    { key: 'deployment', label: 'Deployment' },
    { key: 'features', label: 'Features' },
    { key: 'billing', label: 'Pricing & billing' },
];

function toneIcon(tone: ComparisonCell['tone']) {
    if (tone === 'best') return 'verified';
    if (tone === 'yes') return 'check_circle';
    if (tone === 'partial') return 'remove_circle_outline';
    if (tone === 'addon') return 'add_shopping_cart';
    return 'cancel';
}

function CellContent({ cell }: { cell: ComparisonCell }) {
    return <div className={`pct-cell pct-cell--${cell.tone}`}>
        <span className="pct-cell-head">
            <span className="mi pct-icon" aria-hidden="true">{toneIcon(cell.tone)}</span>
            <strong>{cell.text}</strong>
        </span>
        {cell.note && <small>{cell.note}</small>}
    </div>;
}

export default function PlatformComparisonTable({ compact = false }: { compact?: boolean }) {
    const [filter, setFilter] = useState<FilterKey>('all');
    const rows = filter === 'all'
        ? COMPETITOR_COMPARISON_ROWS
        : COMPETITOR_COMPARISON_ROWS.filter(row => row.category === filter);

    return <section className={`pct-section${compact ? ' pct-section--compact' : ''}`} aria-labelledby="platform-comparison-title">
        <div className="pct-header">
            <div>
                <p className="pct-eyebrow">Platform comparison</p>
                <h2 id="platform-comparison-title">How QS-VC compares to Google Meet, Zoho, Zoom &amp; Teams</h2>
                <p className="pct-subtitle">Side-by-side comparison across post-quantum security, hosting control, meeting tools, and billing transparency.</p>
            </div>
            <div className="pct-filters" role="group" aria-label="Filter comparison criteria">
                {FILTERS.map(item => (
                    <button
                        key={item.key}
                        type="button"
                        aria-pressed={filter === item.key}
                        onClick={() => setFilter(item.key)}
                    >
                        {item.label}
                    </button>
                ))}
            </div>
        </div>

        <div className="pct-table-wrap" role="region" aria-label="Platform feature comparison table" tabIndex={0}>
            <table className="pct-table">
                <caption className="sr-only">Comparison of QS-VC against Google Meet, Zoho Meeting, Zoom Meetings, and Microsoft Teams</caption>
                <thead>
                    <tr>
                        <th scope="col" className="pct-feature-col">Capability</th>
                        <th scope="col" className="pct-qsvc-col">
                            <span className="pct-brand-badge">QS-VC</span>
                        </th>
                        <th scope="col">Google Meet</th>
                        <th scope="col">Zoho Meeting</th>
                        <th scope="col">Zoom Meetings</th>
                        <th scope="col">Microsoft Teams</th>
                    </tr>
                </thead>
                <tbody>
                    {rows.map(row => (
                        <tr key={row.id}>
                            <th scope="row" className="pct-feature-col">{row.feature}</th>
                            <td className="pct-qsvc-col"><CellContent cell={row.qsvc} /></td>
                            <td><CellContent cell={row.googleMeet} /></td>
                            <td><CellContent cell={row.zoho} /></td>
                            <td><CellContent cell={row.zoom} /></td>
                            <td><CellContent cell={row.teams} /></td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>

        {!compact && <div className="pct-pillars" aria-label="Key reasons teams choose QS-VC">
            {WHY_QSVC_PILLARS.map(pillar => (
                <article key={pillar.title} className="pct-pillar">
                    <span className="mi" aria-hidden="true">{pillar.icon}</span>
                    <h3>{pillar.title}</h3>
                    <p>{pillar.detail}</p>
                </article>
            ))}
        </div>}

        <p className="pct-footnote">
            Competitor pricing and capabilities reflect publicly documented commercial plans as of 2026 and vary by region, contract term, promotions, and paid add-ons. Taxes (such as 18% GST in India) are extra where applicable.
        </p>
    </section>;
}
