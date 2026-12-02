import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import PeopleLinkImport, { type DeviceImport } from './PeopleLinkImport';
import { clearSession, getToken } from '../lib/session';
import '../styles/admin-meeting-controls.css';

type Participant = { id: string; displayName: string; role: string; audioMuted: boolean; videoOff: boolean };
type LiveRoom = { id: string; meetingCode: string; startedAt: string; participants: Participant[]; bridgeAvailable?: boolean; externalConference?: { status: string } | null };
type Device = { id: string; name: string; model?: string; extension: string; protocol: string; enabled: boolean; deviceIp?: string; dialMode?: DeviceImport['dialMode']; h323Alias?: string };
type DeviceCall = { callId: string; displayName: string; protocol: string; encrypted?: boolean };
type MediaHealth = { deviceToMeetingFlowing: boolean; meetingToDeviceFlowing: number; measuredUplinks: number; connectedDevices: number };

const deviceDirectoryUrl = `${import.meta.env.VITE_MEETING_URL || import.meta.env.VITE_API_URL || ''}/api/meetings/admin/room-devices`;
function signalingApi() {
    const configured = import.meta.env.VITE_SIGNALING_URL;
    if (!configured) return '';
    const base = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'https://localhost';
    const url = new URL(configured, base);
    url.protocol = url.protocol === 'wss:' ? 'https:' : url.protocol === 'ws:' ? 'http:' : url.protocol;
    return url.origin;
}
const failureMessage = (status: number) => status === 401 ? 'Your session expired. Sign in again.' : status === 403 ? 'Platform administrator access is required.' : status === 404 ? 'This participant has left. Refresh the live rooms.' : 'The live room service is unavailable. Please retry.';

function RoomDeviceDirectory({ onImported }: { onImported: () => void }) {
    const [directory, setDirectory] = useState<{ devices: Device[]; canImport: boolean }>();
    const [loading, setLoading] = useState(false);
    const [feedback, setFeedback] = useState('');
    const [error, setError] = useState('');
    const inflightRef = useRef(false);

    async function request(devices?: DeviceImport[], form?: HTMLFormElement) {
        if (inflightRef.current) return false;
        inflightRef.current = true;
        const token = getToken();
        setLoading(true);
        setError('');
        setFeedback('');
        const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
        let imported = false;
        try {
            if (devices) {
                const response = await fetch(deviceDirectoryUrl, { method: 'POST', headers, body: JSON.stringify({ devices }), signal: AbortSignal.timeout(8000) });
                if (getToken() !== token) return false;
                if (response.status === 401) { clearSession(token); return false; }
                const result = await response.json().catch(() => null);
                if (!response.ok) throw new Error((result && typeof result.error === 'string' && result.error) || 'Could not confirm the import. Refresh the directory before trying again.');
                setFeedback(`Imported ${Number(result?.imported) || devices.length} room devices.`);
                form?.reset();
                imported = true;
                onImported();
            }
            const response = await fetch(deviceDirectoryUrl, { headers, cache: 'no-store', signal: AbortSignal.timeout(8000) });
            if (getToken() !== token) return imported;
            if (response.status === 401) { clearSession(token); return imported; }
            if (!response.ok) throw new Error('The room device directory is unavailable.');
            const raw = await response.json().catch(() => null);
            const devicesList = Array.isArray(raw?.devices) ? raw.devices : [];
            setDirectory({ devices: devicesList, canImport: Boolean(raw?.canImport) });
        } catch (failure) {
            if (imported) setFeedback('');
            setError(failure instanceof Error ? failure.message : 'The room device directory is unavailable.');
        } finally {
            inflightRef.current = false;
            setLoading(false);
        }
        return imported;
    }

    return (
        <details className="conference-devices" onToggle={event => {
            if (event.currentTarget.open && !directory && !loading) void request();
        }}>
            <summary>
                <span className="mi mi-sm" aria-hidden="true">meeting_room</span>
                <span>Room device directory</span>
                {directory && <span className="conference-chip">{directory.devices.length} configured</span>}
            </summary>
            <div className="conference-details-body">
                <div className="conference-toolbar-row">
                    <p>The directory lists configured devices. Live registration is checked by the gateway when you dial.</p>
                    <button type="button" className="admin-btn admin-btn--secondary" disabled={loading} onClick={() => void request()}>
                        <span className={`mi mi-sm ${loading ? 'admin-spin' : ''}`} aria-hidden="true">refresh</span>
                        {loading ? 'Refreshing…' : 'Refresh directory'}
                    </button>
                </div>

                {directory?.devices.length ? (
                    <div className="admin-table-scroll">
                        <table className="admin-table">
                            <thead>
                                <tr>
                                    <th scope="col">Device</th>
                                    <th scope="col">Extension</th>
                                    <th scope="col">Protocol</th>
                                    <th scope="col">Status</th>
                                    <th scope="col">IP address</th>
                                </tr>
                            </thead>
                            <tbody>
                                {directory.devices.map(device => (
                                    <tr key={device.id}>
                                        <td>
                                            <div>{device.name}</div>
                                            {device.model && <small className="conference-muted">{device.model}</small>}
                                        </td>
                                        <td><code>{device.extension}</code></td>
                                        <td>{device.dialMode === 'sip-ip' ? 'Direct SIP' : device.dialMode === 'h323-alias' ? 'H.323 alias' : (device.protocol || '').toUpperCase()}</td>
                                        <td>
                                            <span className={`status-badge ${device.enabled ? 'status-active' : 'status-ended'}`}>
                                                {device.enabled ? 'Enabled' : 'Disabled'}
                                            </span>
                                        </td>
                                        <td>{device.deviceIp ? <code>{device.deviceIp}</code> : '—'}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                ) : directory && <p>The directory is empty.</p>}

                {directory?.canImport && (
                    <form className="conference-device-form" onSubmit={event => {
                        event.preventDefault();
                        if (loading) return;
                        const rows = String(new FormData(event.currentTarget).get('devices') ?? '').split(/\r?\n/).filter(row => row.trim());
                        const devices = rows.map(row => row.split('\t').map(value => value.trim()));
                        if (!devices.length || devices.length > 100 || devices.some(columns => columns.length < 2 || columns.length > 4 || !/^\d{3,10}$/.test(columns[0]) || !columns[1])) {
                            setFeedback('');
                            setError('Provide up to 100 rows with extension, name, optional model and optional IP address separated by tabs.');
                            return;
                        }
                        void request(devices.map(([extension, name, model, deviceIp]) => ({ extension, name, model: model || undefined, deviceIp: deviceIp || undefined })), event.currentTarget);
                    }}>
                        <label>Import SIP devices<textarea name="devices" rows={3} maxLength={25000} required aria-describedby="room-device-import-hint" placeholder={'1001\tBoardroom Alpha\tPoly X50\t10.20.4.12'} /></label>
                        <small id="room-device-import-hint">Paste spreadsheet rows with extension, name, optional model and optional IP address. Use extensions already assigned by your gateway administrator. The IP is inventory only.</small>
                        <button type="submit" className="admin-btn admin-btn--primary" disabled={loading}>Import directory entries</button>
                    </form>
                )}

                {directory?.canImport && <PeopleLinkImport existing={directory.devices} loading={loading} onImport={request} />}
                {loading && <p role="status">Checking directory…</p>}
                {feedback && <p className="admin-inline-status is-success" role="status">{feedback}</p>}
                {error && <p className="admin-inline-status is-error" role="alert">{error}</p>}
            </div>
        </details>
    );
}

function ConferenceDevices({ room, refreshRooms, directoryRevision }: { room: LiveRoom; refreshRooms: () => Promise<void>; directoryRevision: number }) {
    const [directory, setDirectory] = useState<Device[]>([]);
    const [calls, setCalls] = useState<{ lobby: DeviceCall[]; roster: DeviceCall[] }>();
    const [device, setDevice] = useState('');
    const [loading, setLoading] = useState(false);
    const [pending, setPending] = useState(false);
    const [checkingMedia, setCheckingMedia] = useState(false);
    const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
    const [mediaHealth, setMediaHealth] = useState<MediaHealth>();
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const endpoint = `${signalingApi()}/api/admin/rooms/${encodeURIComponent(room.id)}/devices`;

    const refreshDevices = useCallback(async () => {
        const token = getToken();
        setLoading(true);
        setError('');
        const headers = { Authorization: `Bearer ${token}` };
        try {
            const [list, status] = await Promise.allSettled([
                fetch(deviceDirectoryUrl, { headers, cache: 'no-store', signal: AbortSignal.timeout(8000) }),
                fetch(endpoint, { headers, cache: 'no-store', signal: AbortSignal.timeout(8000) }),
            ]);
            if (getToken() !== token) return;
            if ((list.status === 'fulfilled' && list.value.status === 401) || (status.status === 'fulfilled' && status.value.status === 401)) {
                clearSession(token);
                return;
            }
            if (list.status === 'fulfilled' && list.value.ok) {
                const payload = await list.value.json().catch(() => null);
                setDirectory(Array.isArray(payload?.devices) ? payload.devices : []);
            } else {
                setDirectory([]);
                setError('The room device directory is unavailable.');
            }
            if (status.status === 'fulfilled' && status.value.ok) {
                const payload = await status.value.json().catch(() => null);
                setCalls(payload ? {
                    roster: Array.isArray(payload.roster) ? payload.roster : [],
                    lobby: Array.isArray(payload.lobby) ? payload.lobby : [],
                } : undefined);
            } else {
                setCalls(undefined);
            }
        } catch { setError('Could not refresh room devices.'); }
        finally { setLoading(false); }
    }, [endpoint]);

    const [open, setOpen] = useState(false);

    async function checkMedia() {
        if (checkingMedia) return;
        const token = getToken();
        setCheckingMedia(true);
        setMediaHealth(undefined);
        setError('');
        try {
            const response = await fetch(`${endpoint}/media-health`, {
                headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: AbortSignal.timeout(12000),
            });
            if (getToken() !== token) return;
            if (response.status === 401) { clearSession(token); return; }
            if (!response.ok) throw new Error('Media status is unavailable. Enable the bridge and connect a room device first.');
            setMediaHealth(await response.json());
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : 'Could not check media flow.');
        } finally { setCheckingMedia(false); }
    }

    useEffect(() => {
        if (open && room.bridgeAvailable) void refreshDevices();
    }, [open, room.bridgeAvailable, refreshDevices, directoryRevision]);

    async function act(body: Record<string, unknown>, success: string, form?: HTMLFormElement) {
        if (pending) return;
        const token = getToken();
        setPending(true); setError(''); setMessage('');
        try {
            const response = await fetch(endpoint, {
                method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(body), signal: AbortSignal.timeout(45000),
            });
            if (getToken() !== token) return;
            if (response.status === 401) { clearSession(token); return; }
            if (!response.ok) {
                const data = await response.json().catch(() => null);
                throw new Error(data?.error || 'The conference action could not be confirmed. Refresh before retrying.');
            }
            form?.reset();
            setConfirmingDisconnect(false);
            setMessage(success);
            await Promise.all([refreshDevices(), refreshRooms()]);
        } catch (failure) { setError(failure instanceof Error ? failure.message : 'The conference action failed.'); }
        finally { setPending(false); }
    }

    const eligible = directory.filter(entry => entry.enabled && (entry.protocol === 'sip' || entry.dialMode === 'h323-alias'));
    if (!room.bridgeAvailable && !room.externalConference) return null;

    return (
        <details className="conference-devices conference-devices--nested" onToggle={event => setOpen(event.currentTarget.open)}>
            <summary>
                <span className="mi mi-sm" aria-hidden="true">settings_input_hdmi</span>
                <span>Polycom and Bharat VC</span>
                {room.externalConference && <span className="conference-chip is-live">{room.externalConference.status}</span>}
            </summary>
            <div className="conference-details-body">
                <p>Use an interoperability meeting for room devices. SIP calls use TLS and SRTP. H.323 calls use the approved gateway’s security settings. The gateway can access call media.</p>
                {room.bridgeAvailable && (
                    <>
                        <div className="conference-device-row">
                            <button type="button" className="admin-btn admin-btn--primary" disabled={loading || pending} onClick={() => void act({ action: 'start' }, 'Room device bridge enabled.')}>Enable room devices</button>
                            <span className="conference-alias-pill">Room alias <code>{room.id}</code></span>
                        </div>
                        <div className="conference-device-row">
                            <label>
                                Room device
                                <select value={device} onChange={event => setDevice(event.target.value)} disabled={loading || pending}>
                                    <option value="">Choose a device</option>
                                    {eligible.map(entry => <option key={entry.id} value={entry.id}>{entry.name} · {entry.extension}</option>)}
                                </select>
                            </label>
                            <button type="button" className="admin-btn admin-btn--primary" disabled={loading || pending || !eligible.some(entry => entry.id === device)} onClick={() => void act({ action: 'dial', deviceId: device }, 'The gateway accepted the call. Check room status and media flow.')}>Dial device</button>
                            <button type="button" className="admin-btn admin-btn--secondary" disabled={loading || pending} onClick={() => void refreshDevices()}>Refresh device status</button>
                            <button type="button" className="admin-btn admin-btn--secondary" disabled={loading || pending || checkingMedia} onClick={() => void checkMedia()}>Check media flow</button>
                        </div>
                        {checkingMedia && <p role="status">Measuring bridge media…</p>}
                        {mediaHealth && (
                            <p className="conference-health-summary" role="status">
                                Last sample · {mediaHealth.connectedDevices} connected room devices · Gateway to meeting: {mediaHealth.deviceToMeetingFlowing ? 'RTP detected on all sampled tracks' : 'Full media flow not confirmed'} · Meeting to gateway: {mediaHealth.meetingToDeviceFlowing} of {mediaHealth.measuredUplinks} uplinks flowing.
                            </p>
                        )}
                        {!loading && !eligible.length && <p>No eligible room devices in your organisation’s directory.</p>}
                        {!loading && !calls && <p>Live gateway status is unavailable.</p>}
                        {calls && (
                            <>
                                <h3>Connected room devices</h3>
                                {calls.roster.length ? (
                                    <ul className="conference-device-list">{calls.roster.map(call => <li key={call.callId}>{call.displayName} · {call.protocol}{call.encrypted ? ' · encrypted' : ''}</li>)}</ul>
                                ) : <p>No connected room devices.</p>}
                                {calls.lobby.length > 0 && (
                                    <>
                                        <h3>Device waiting room</h3>
                                        <ul className="conference-device-list">{calls.lobby.map(call => (
                                            <li key={call.callId}>
                                                <span>{call.displayName} · {call.protocol}</span>
                                                <div className="admin-media-actions">
                                                    <button type="button" className="admin-btn admin-btn--primary admin-btn--compact" disabled={pending} onClick={() => void act({ action: 'lobby', callId: call.callId, decision: 'admit' }, 'Device admitted.')}>Admit</button>
                                                    <button type="button" className="admin-btn admin-btn--secondary admin-btn--compact" disabled={pending} onClick={() => void act({ action: 'lobby', callId: call.callId, decision: 'deny' }, 'Device declined.')}>Decline</button>
                                                </div>
                                            </li>
                                        ))}</ul>
                                    </>
                                )}
                            </>
                        )}
                    </>
                )}

                {room.externalConference ? (
                    <div className="conference-device-row">
                        <span className="status-badge status-active">Bharat VC · {room.externalConference.status}</span>
                        {confirmingDisconnect ? (
                            <div className="admin-media-actions">
                                <button type="button" className="admin-btn admin-btn--danger" disabled={pending} onClick={() => void act({ action: 'bharat-disconnect' }, 'Bharat VC disconnected.')}>Confirm disconnect</button>
                                <button type="button" className="admin-btn admin-btn--secondary" disabled={pending} onClick={() => setConfirmingDisconnect(false)}>Cancel</button>
                            </div>
                        ) : (
                            <button type="button" className="admin-btn admin-btn--danger" disabled={pending} onClick={() => setConfirmingDisconnect(true)}>Disconnect Bharat VC</button>
                        )}
                    </div>
                ) : room.bridgeAvailable && (
                    <form className="conference-device-form" onSubmit={event => {
                        event.preventDefault();
                        const form = event.currentTarget;
                        const data = new FormData(form);
                        void act({
                            action: 'bharat-connect',
                            invitation: {
                                conferenceId: data.get('conferenceId'), gateway: data.get('gateway'), pin: data.get('pin'), consent: data.get('consent') === 'on',
                            },
                        }, 'Bharat VC connection confirmed by the gateway.', form);
                    }}>
                        <h3>Connect Bharat VC</h3>
                        <div className="conference-device-row">
                            <label>Conference ID<input name="conferenceId" inputMode="numeric" pattern="[0-9]{6,16}" required /></label>
                            <label>SIP gateway<select name="gateway"><option>sip.bharatvc.nic.in</option><option>bhvc.nic.in</option></select></label>
                            <label>SIP PIN<input name="pin" type="password" autoComplete="off" inputMode="numeric" pattern="[0-9]{4,16}" required /></label>
                        </div>
                        <label className="conference-checkbox"><input name="consent" type="checkbox" required /> I am authorised to share this meeting’s media with the external conference.</label>
                        <button type="submit" className="admin-btn admin-btn--primary" disabled={pending}>Connect Bharat VC</button>
                    </form>
                )}

                {loading && <p role="status">Checking device status…</p>}
                {pending && <p role="status">Applying conference action…</p>}
                {error && <p className="admin-inline-status is-error" role="alert">{error}</p>}
                {message && <p className="admin-inline-status is-success" role="status">{message}</p>}
            </div>
        </details>
    );
}

export default function AdminMeetingControls() {
    const [directoryRevision, setDirectoryRevision] = useState(0);
    const [rooms, setRooms] = useState<LiveRoom[]>([]);
    const [openRoomIds, setOpenRoomIds] = useState<string[] | null>(null);
    const [roomSearch, setRoomSearch] = useState('');
    const [loading, setLoading] = useState(true);
    const [pending, setPending] = useState('');
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const generation = useRef(0);

    const load = useCallback(async () => {
        const current = ++generation.current;
        const token = getToken();
        setLoading(true); setError('');
        try {
            const response = await fetch(`${signalingApi()}/api/admin/rooms`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: AbortSignal.timeout(8000) });
            if (current !== generation.current || getToken() !== token) return;
            if (response.status === 401) { clearSession(token); return; }
            if (response.status === 404) throw new Error('Live participant controls are unavailable on this connection server.');
            if (!response.ok) throw new Error(failureMessage(response.status));
            const data = await response.json();
            if (!Array.isArray(data.rooms)) throw new Error('The live room service returned an unexpected response.');
            const normalizedRooms: LiveRoom[] = data.rooms.map((room: LiveRoom) => ({
                ...room,
                participants: Array.isArray(room.participants) ? room.participants : [],
            }));
            if (current === generation.current) {
                setRooms(normalizedRooms);
                setOpenRoomIds(curr => (curr === null && normalizedRooms.length ? [normalizedRooms[0].id] : curr));
            }
        } catch (failure) { if (current === generation.current) { setRooms([]); setNotice(''); setError(failure instanceof Error ? failure.message : 'Live rooms could not be loaded.'); } }
        finally { if (current === generation.current) setLoading(false); }
    }, []);

    useEffect(() => { void load(); return () => { generation.current++; }; }, [load]);

    async function stopMedia(room: LiveRoom, peer: Participant, kind: 'audio' | 'video') {
        if (pending) return;
        const current = generation.current;
        const token = getToken();
        setPending(`${peer.id}:${kind}`); setError(''); setNotice('');
        try {
            const response = await fetch(`${signalingApi()}/api/admin/rooms/${encodeURIComponent(room.id)}/peers/${encodeURIComponent(peer.id)}/media`, {
                method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ kind, muted: true }), signal: AbortSignal.timeout(15000),
            });
            if (current !== generation.current || getToken() !== token) return;
            if (response.status === 401) { clearSession(token); return; }
            if (!response.ok) throw new Error(response.status === 503 ? 'Some media may not have paused. Refresh the rooms and retry.' : failureMessage(response.status));
            setNotice(`${kind === 'audio' ? 'Meeting microphone muted' : 'All meeting cameras turned off'} for ${peer.displayName}.`);
            await load();
        } catch (failure) { if (current === generation.current) setError(failure instanceof Error ? failure.message : 'The media control could not be applied.'); }
        finally { setPending(''); }
    }

    const filteredRooms = useMemo(() => {
        const q = roomSearch.trim().toLowerCase();
        if (!q) return rooms;
        return rooms.filter(room =>
            room.meetingCode.toLowerCase().includes(q) ||
            room.id.toLowerCase().includes(q) ||
            room.participants.some(p => p.displayName.toLowerCase().includes(q)),
        );
    }, [rooms, roomSearch]);

    const totalParticipants = useMemo(() => rooms.reduce((sum, r) => sum + r.participants.length, 0), [rooms]);

    return (
        <section className="admin-meeting-controls" aria-labelledby="live-room-controls-title" aria-busy={loading || Boolean(pending)}>
            <header className="conference-header-card">
                <div>
                    <div className="conference-title-row">
                        <h2 id="live-room-controls-title">Live conferences</h2>
                        <span className="conference-chip is-live">{rooms.length} live · {totalParticipants} participants</span>
                    </div>
                    <p>Stop a participant’s current meeting microphone or all cameras on this connection server. Screen sharing and private conversation audio are excluded.</p>
                </div>
                <div className="conference-header-actions">
                    <input
                        type="search"
                        className="admin-search-compact"
                        aria-label="Filter live rooms or participants"
                        placeholder="Filter rooms or participants"
                        value={roomSearch}
                        onChange={event => setRoomSearch(event.target.value)}
                    />
                    <button type="button" className="admin-btn admin-btn--secondary" onClick={() => { setNotice(''); void load(); }} disabled={loading || Boolean(pending)}>
                        <span className={`mi mi-sm ${loading ? 'admin-spin' : ''}`} aria-hidden="true">refresh</span>
                        {loading ? 'Refreshing…' : 'Refresh live rooms'}
                    </button>
                </div>
            </header>

            <RoomDeviceDirectory onImported={() => setDirectoryRevision(revision => revision + 1)} />

            {loading && <p className="admin-inline-status" role="status">Loading live rooms…</p>}
            {error && <p className="admin-inline-status is-error" role="alert">{error}</p>}
            {notice && <p className="admin-inline-status is-success" role="status">{notice}</p>}
            {!loading && !error && filteredRooms.length === 0 && (
                <div className="empty-state">
                    <div className="empty-icon"><span className="mi" aria-hidden="true">videocam_off</span></div>
                    <p role="status">{roomSearch ? 'No live rooms match this filter.' : 'No live rooms found.'}</p>
                </div>
            )}

            <div className="conference-room-stack">
                {filteredRooms.map(room => {
                    const isOpen = (openRoomIds ?? []).includes(room.id);
                    return (
                        <details
                            key={room.id}
                            className="conference-room-card"
                            open={isOpen}
                            onToggle={event => {
                                const nextOpen = event.currentTarget.open;
                                setOpenRoomIds(curr => {
                                    const list = curr ?? [];
                                    if (nextOpen) return list.includes(room.id) ? list : [...list, room.id];
                                    return list.filter(id => id !== room.id);
                                });
                            }}
                        >
                        <summary>
                            <span className="admin-live-dot" aria-hidden="true" />
                            <code className="conference-code-badge">{room.meetingCode}</code>
                            <span className="conference-chip">{room.participants.length} participants</span>
                            {room.bridgeAvailable && <span className="conference-chip">Bridge ready</span>}
                            <span className="conference-started">Started {new Date(room.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                        </summary>

                        <div className="conference-room-body">
                            <ul className="conference-participant-list">
                                {room.participants.map(peer => {
                                    const audioBusy = pending === `${peer.id}:audio`;
                                    const videoBusy = pending === `${peer.id}:video`;
                                    return (
                                        <li key={peer.id}>
                                            <div className="conference-peer-info">
                                                <div className="conference-peer-name">
                                                    <span>{peer.displayName}</span>
                                                    <span className="role-badge">{peer.role}</span>
                                                </div>
                                                <div className="conference-peer-states">
                                                    <span className={`conference-media-pill ${peer.audioMuted ? 'is-off' : 'is-on'}`}>
                                                        <span className="mi mi-sm" aria-hidden="true">{peer.audioMuted ? 'mic_off' : 'mic'}</span>
                                                        {peer.audioMuted ? 'Muted' : 'Mic on'}
                                                    </span>
                                                    <span className={`conference-media-pill ${peer.videoOff ? 'is-off' : 'is-on'}`}>
                                                        <span className="mi mi-sm" aria-hidden="true">{peer.videoOff ? 'videocam_off' : 'videocam'}</span>
                                                        {peer.videoOff ? 'Camera off' : 'Camera on'}
                                                    </span>
                                                </div>
                                            </div>
                                            <div className="admin-media-actions">
                                                <button
                                                    type="button"
                                                    className="admin-btn admin-btn--secondary admin-btn--compact"
                                                    disabled={loading || Boolean(pending)}
                                                    onClick={() => { void stopMedia(room, peer, 'audio'); }}
                                                    aria-label={`Mute meeting microphone for ${peer.displayName}`}
                                                >
                                                    <span className="mi mi-sm" aria-hidden="true">mic_off</span>
                                                    {audioBusy ? 'Muting…' : 'Mute microphone'}
                                                </button>
                                                <button
                                                    type="button"
                                                    className="admin-btn admin-btn--secondary admin-btn--compact"
                                                    disabled={loading || Boolean(pending)}
                                                    onClick={() => { void stopMedia(room, peer, 'video'); }}
                                                    aria-label={`Turn off all meeting cameras for ${peer.displayName}`}
                                                >
                                                    <span className="mi mi-sm" aria-hidden="true">videocam_off</span>
                                                    {videoBusy ? 'Turning off…' : 'Turn off cameras'}
                                                </button>
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                            <ConferenceDevices room={room} refreshRooms={load} directoryRevision={directoryRevision} />
                        </div>
                    </details>
                    );
                })}
            </div>
        </section>
    );
}
