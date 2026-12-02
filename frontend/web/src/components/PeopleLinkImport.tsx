import { useMemo, useRef, useState } from 'react';
import { parsePeopleLink, reviewPeopleLink, type PeopleLinkRow } from '../lib/peoplelink-import';

type DeviceImport = { extension: string; name: string; model?: string; deviceIp?: string; dialMode?: Exclude<PeopleLinkRow['dialMode'], ''>; h323Alias?: string };
export type { DeviceImport };

export default function PeopleLinkImport({ existing, loading, onImport }: {
    existing: { extension: string; deviceIp?: string }[];
    loading: boolean;
    onImport: (devices: DeviceImport[]) => Promise<boolean>;
}) {
    const fileInput = useRef<HTMLInputElement>(null);
    const [rows, setRows] = useState<PeopleLinkRow[]>([]);
    const [selected, setSelected] = useState<boolean[]>([]);
    const [bulkMode, setBulkMode] = useState<PeopleLinkRow['dialMode']>('');
    const [previewing, setPreviewing] = useState(false);
    const [error, setError] = useState('');
    const review = useMemo(() => reviewPeopleLink(rows, existing, selected), [rows, existing, selected]);
    const included = useMemo(() => rows.filter((_, index) => selected[index]), [rows, selected]);
    const ready = included.length > 0 && !review.some((result, index) => selected[index] && result.error);

    async function preview() {
        const file = fileInput.current?.files?.[0];
        setRows([]); setError('');
        if (!file || file.size > 256 * 1024) {
            setError('Choose a PeopleLink configuration file up to 256 KB.');
            return;
        }
        setPreviewing(true);
        try {
            const next = parsePeopleLink(await file.text());
            const seen = new Set(existing.map(device => device.extension));
            setSelected(next.map(row => {
                if (seen.has(row.extension)) return false;
                seen.add(row.extension);
                return true;
            }));
            setRows(next);
        } catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not read the PeopleLink file.'); }
        finally { setPreviewing(false); }
    }

    async function confirm() {
        if (!ready || loading) return;
        const devices = included.map(({ extension, name, deviceIp, dialMode, h323Alias }) => ({
            extension, name, deviceIp: deviceIp || undefined, dialMode: dialMode || undefined,
            h323Alias: dialMode === 'h323-alias' ? h323Alias : undefined,
        }));
        if (await onImport(devices)) {
            setRows([]);
            if (fileInput.current) fileInput.current.value = '';
        }
    }

    return (
        <div className="conference-device-form">
            <label>PeopleLink directory file<input ref={fileInput} type="file" accept=".conf,.xml,text/xml,application/xml" disabled={previewing || loading}
                onChange={() => { setRows([]); setError(''); }} /></label>
            <button type="button" className="admin-btn admin-btn--secondary" disabled={previewing || loading} onClick={() => void preview()}>Preview PeopleLink import</button>
            <small>Extract USER_LIST.conf from the backup. Preview runs on this device and only approved directory fields are sent to QS-VC.</small>
            {error && <p className="admin-inline-status is-error" role="alert">{error}</p>}
            {rows.length > 0 && (
                <>
                    <p role="status">{rows.length} rooms found. Confirm how each selected room should be called.</p>
                    <div className="conference-device-row">
                        <label>
                            Protocol for selected rooms
                            <select value={bulkMode} disabled={loading} onChange={event => setBulkMode(event.target.value as PeopleLinkRow['dialMode'])}>
                                <option value="">Choose protocol</option>
                                <option value="registered">Registered SIP extension</option>
                                <option value="sip-ip">Direct SIP over TLS to device IP</option>
                                <option value="h323-alias">H.323 alias via approved gateway</option>
                            </select>
                        </label>
                        <button type="button" className="admin-btn admin-btn--secondary" disabled={loading || !bulkMode || !included.length}
                            onClick={() => setRows(current => current.map((row, index) => selected[index] ? { ...row, dialMode: bulkMode } : row))}>
                            Apply to selected rooms
                        </button>
                    </div>
                    <ul className="conference-import-list">
                        {rows.map((row, index) => (
                            <li key={index}>
                                <div className="conference-import-item">
                                    <label className="conference-checkbox">
                                        <input type="checkbox" checked={selected[index]} disabled={loading}
                                            onChange={event => { const checked = event.target.checked; setSelected(current => current.map((value, i) => i === index ? checked : value)); }} />
                                        {row.name || 'Unnamed room'} · {row.extension || 'No room number'}
                                    </label>
                                    {row.deviceIp && <small>IP <code>{row.deviceIp}</code></small>}
                                    {review[index].error && <small className="conference-error-note">{review[index].error}</small>}
                                    {review[index].repeatedNumber && <small>Room number appears more than once in this file.</small>}
                                    {review[index].repeatedIp && <small>IP address appears more than once.</small>}
                                    <label>
                                        Protocol for room {index + 1}
                                        <select value={row.dialMode} disabled={loading || !selected[index]}
                                            onChange={event => { const dialMode = event.target.value as PeopleLinkRow['dialMode']; setRows(current => current.map((item, i) => i === index ? { ...item, dialMode } : item)); }}>
                                            <option value="">Choose protocol</option>
                                            <option value="registered">Registered SIP extension</option>
                                            <option value="sip-ip">Direct SIP over TLS to device IP</option>
                                            <option value="h323-alias">H.323 alias via approved gateway</option>
                                        </select>
                                    </label>
                                    {row.dialMode === 'h323-alias' && (
                                        <label>
                                            H.323 alias
                                            <input value={row.h323Alias} maxLength={64} disabled={loading || !selected[index]}
                                                onChange={event => { const h323Alias = event.target.value; setRows(current => current.map((item, i) => i === index ? { ...item, h323Alias } : item)); }} />
                                        </label>
                                    )}
                                </div>
                            </li>
                        ))}
                    </ul>
                    <button type="button" className="admin-btn admin-btn--primary" disabled={!ready || loading} onClick={() => void confirm()}>Import {included.length} selected rooms</button>
                </>
            )}
        </div>
    );
}
