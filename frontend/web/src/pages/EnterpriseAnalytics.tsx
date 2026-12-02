import { useEffect, useState } from 'react';
import ActionContents from '../components/ActionContents';
import { AUTH_API, getToken } from '../lib/session';
import { downloadCsvRows } from '../lib/activity-reports';

interface Day {
    day: string;
    meetings: number;
    attendance: number;
    incompleteMeetings: number;
    participantMinutes: number;
}

const columns = ['Date (UTC)', 'Reported meetings', 'Participant connections', 'Participant minutes', 'Incomplete meetings'];
const fields = (row: Day) => [row.day, row.meetings, row.attendance, row.participantMinutes, row.incompleteMeetings];

export default function EnterpriseAnalytics() {
    const [days, setDays] = useState('30');
    const [retry, setRetry] = useState(0);
    const [report, setReport] = useState<{ days: string; retry: number; rows?: Day[] }>();
    const current = report?.days === days && report.retry === retry ? report : undefined;
    const token = getToken();
    useEffect(() => {
        const controller = new AbortController();
        fetch(`${AUTH_API}/api/auth/workspace/enterprise-analytics?days=${days}`, {
            headers: { Authorization: `Bearer ${token}` }, cache: 'no-store',
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        }).then(response => {
            if (!response.ok) throw new Error('Analytics unavailable');
            return response.json();
        }).then(data => {
            if (!controller.signal.aborted) setReport({ days, retry, rows: data.rows });
        }).catch(() => {
            if (!controller.signal.aborted) setReport({ days, retry });
        });
        return () => controller.abort();
    }, [days, retry, token]);
    return <section className="account-workspace-panel" aria-labelledby="enterprise-analytics-title">
        <h2 id="enterprise-analytics-title">Meeting analytics</h2>
        <p>Reports cover this system and include only meetings with recorded session activity. Participant minutes measure attendance time across connections.</p>
        <label>Reporting period <select value={days} onChange={event => setDays(event.target.value)}>
            <option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option>
        </select></label>
        {!current && <p role="status">Loading meeting analytics…</p>}
        {current && !current.rows && <p role="alert">Meeting analytics are unavailable. <button type="button" onClick={() => setRetry(value => value + 1)}>Try again</button></p>}
        {current?.rows?.length === 0 && <p>No meeting sessions were reported in this period.</p>}
        {current?.rows && current.rows.length > 0 && <>
            <button type="button" className="qsvc-action account-report-export" onClick={() => downloadCsvRows('meeting-analytics.csv', [columns, ...current.rows!.map(fields)])}><ActionContents>Download CSV</ActionContents></button>
            <p className="account-table-hint" id="enterprise-analytics-scroll">Scroll the table sideways to see all columns.</p>
            <div className="account-table-scroll" tabIndex={0} role="region" aria-label="Daily meeting analytics" aria-describedby="enterprise-analytics-scroll">
                <table className="account-workspace-table"><thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
                    <tbody>{current.rows.map(row => <tr key={row.day}>{fields(row).map((value, index) => index === 0
                        ? <th key={columns[index]} scope="row">{value}</th> : <td key={columns[index]}>{value}</td>)}</tr>)}</tbody>
                </table>
            </div>
        </>}
    </section>;
}
