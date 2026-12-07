import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import SiteNav from '../components/SiteNav';
import RemoveButton from '../components/RemoveButton';
import SignageEditor, { type SignageItem } from '../components/SignageEditor';
import { displayRequest, type DisplayMode, type ManagedDisplay } from '../lib/displays';
import { getToken } from '../lib/session';
import { useSession } from '../lib/use-session';
import { useDisplayPresentation } from '../lib/use-display-presentation';
import '../styles/displays.css';

function DisplayConsole({ token }: { token: string }) {
    const [displays, setDisplays] = useState<ManagedDisplay[]>([]);
    const [selectedId, setSelectedId] = useState('');
    const [code, setCode] = useState('');
    const [name, setName] = useState('');
    const [rename, setRename] = useState<{ id: string; name: string } | null>(null);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState('');
    const [error, setError] = useState('');
    const [loadError, setLoadError] = useState('');
    const presentation = useDisplayPresentation(token);
    const mutation = useRef(0);

    useEffect(() => {
        const controller = new AbortController();
        let timer: number | undefined;
        async function load() {
            const revision = mutation.current;
            try {
                const result = await displayRequest<{ displays: ManagedDisplay[] }>('/', token, { signal: controller.signal });
                if (!controller.signal.aborted && revision === mutation.current) {
                    setDisplays(result.displays);
                    setLoadError('');
                }
            } catch {
                if (!controller.signal.aborted) setLoadError('Could not refresh displays. Retrying automatically.');
            } finally {
                if (!controller.signal.aborted) {
                    setLoading(false);
                    timer = window.setTimeout(load, 4000);
                }
            }
        }
        void load();
        return () => { controller.abort(); window.clearTimeout(timer); };
    }, [token]);

    const selected = displays.find(display => display.id === selectedId) ?? displays[0];
    const presentingHere = presentation.status?.displayId === selected?.id && !!presentation.status;
    const canCapture = typeof navigator.mediaDevices?.getDisplayMedia === 'function';
    const canSendPhoto = typeof HTMLCanvasElement.prototype.captureStream === 'function';

    async function pair(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        setBusy(true);
        setError('');
        setNotice('');
        try {
            const { display } = await displayRequest<{ display: ManagedDisplay }>('/pair', token, {
                method: 'POST',
                body: JSON.stringify({ code: code.replace(/[\s-]+/g, '').toUpperCase(), name: name.trim() }),
            });
            mutation.current++;
            setDisplays(current => [display, ...current.filter(item => item.id !== display.id)]);
            setSelectedId(display.id);
            setCode('');
            setName('');
            setNotice(`${display.name} paired.`);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not pair this display.');
        } finally {
            setBusy(false);
        }
    }

    async function update(id: string, changes: { mode?: DisplayMode; items?: SignageItem[]; name?: string }) {
        const { display } = await displayRequest<{ display: ManagedDisplay }>(`/${id}`, token, {
            method: 'PATCH', body: JSON.stringify(changes),
        });
        mutation.current++;
        setDisplays(current => current.map(item => item.id === id ? display : item));
    }

    async function changeMode(display: ManagedDisplay, mode: DisplayMode) {
        setBusy(true);
        setError('');
        setNotice('');
        try {
            await update(display.id, { mode });
            setNotice(mode === 'signage' ? 'Idle mode set to signage.' : 'Idle mode set to ready to present.');
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not change the display mode.');
        } finally {
            setBusy(false);
        }
    }

    async function renameDisplay(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!rename?.name.trim()) return;
        setBusy(true);
        setError('');
        setNotice('');
        try {
            await update(rename.id, { name: rename.name.trim() });
            setRename(null);
            setNotice('Display renamed.');
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not rename the display.');
        } finally {
            setBusy(false);
        }
    }

    async function remove(display: ManagedDisplay) {
        if (!window.confirm(`Remove “${display.name}” and its signage playlist? The screen will need to be paired again.`)) return;
        setBusy(true);
        setError('');
        setNotice('');
        try {
            await displayRequest(`/${display.id}`, token, { method: 'DELETE' });
            if (presentation.status?.displayId === display.id) presentation.stop();
            mutation.current++;
            setDisplays(current => current.filter(item => item.id !== display.id));
            setNotice(`${display.name} removed.`);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not remove the display.');
        } finally {
            setBusy(false);
        }
    }

    return <>
        <section className="displays-pair displays-panel" aria-labelledby="pair-screen">
            <div>
                <h2 id="pair-screen">Pair a display</h2>
                <p>Open <Link to="/display" target="_blank" rel="noopener">the display player</Link> on the screen you want to use. Enter the code shown there.</p>
            </div>
            <form onSubmit={pair}>
                <label>Display name<input value={name} onChange={event => setName(event.target.value)} maxLength={80} placeholder="Conference room" required /></label>
                <label>Pairing code<input value={code} onChange={event => setCode(event.target.value.toUpperCase())} autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={16} placeholder="Code on display" required /></label>
                <button type="submit" className="displays-primary" disabled={busy || !name.trim() || !code.trim()}>Pair display</button>
            </form>
        </section>
        {error && <p className="displays-feedback" role="alert">{error}</p>}
        {loadError && <p className="displays-feedback" role="status">{loadError}</p>}
        {notice && <p className="displays-feedback" role="status">{notice}</p>}
        {loading && !displays.length && <p role="status">Loading displays…</p>}
        {!loading && !displays.length && !loadError && <div className="displays-empty"><h2>No paired displays</h2><p>Pair a screen to start presenting or publishing signage.</p></div>}
        {selected && <div className="displays-workspace">
            <aside className="displays-panel" aria-labelledby="paired-screens">
                <h2 id="paired-screens">Your displays</h2>
                <ul className="displays-directory">
                    {displays.map(display => <li key={display.id}>
                        <button type="button" aria-pressed={selected.id === display.id} onClick={() => setSelectedId(display.id)}>
                            <strong>{display.name}</strong>
                            <span data-online={display.online}>{!display.online ? 'Offline' : presentation.status?.displayId === display.id
                                ? (presentation.status.phase === 'live' ? 'Presenting' : 'Connecting')
                                : display.presentationState === 'presenting' ? 'Presenting'
                                : display.presenting ? 'Connecting' : 'Online'} · {display.mode === 'signage' ? 'Signage' : 'Ready to present'}</span>
                        </button>
                    </li>)}
                </ul>
            </aside>
            <div className="displays-settings">
                <section className="displays-panel" aria-labelledby="display-settings">
                    <div className="displays-panel-header">
                        <div><h2 id="display-settings">{selected.name}</h2><p>Choose what the screen shows when no one is presenting.</p></div>
                        <RemoveButton label={`Remove display ${selected.name}`} tooltipSide="start" disabled={busy} onClick={() => void remove(selected)} />
                    </div>
                    <div className="displays-display-options">
                        <label className="displays-mode">Idle mode
                            <select value={selected.mode} disabled={busy} onChange={event => void changeMode(selected, event.target.value as DisplayMode)}>
                                <option value="signage">Play signage</option>
                                <option value="presentation">Ready to present</option>
                            </select>
                        </label>
                        {rename?.id !== selected.id && <button type="button" disabled={busy}
                            onClick={() => setRename({ id: selected.id, name: selected.name })}>Rename display</button>}
                    </div>
                    {rename?.id === selected.id && <form className="displays-rename" onSubmit={renameDisplay}>
                        <label>New display name<input type="text" autoFocus maxLength={80} required value={rename.name}
                            onChange={event => setRename({ id: selected.id, name: event.target.value })} /></label>
                        <button type="submit" className="displays-primary" disabled={busy || !rename.name.trim()}>Save name</button>
                        <button type="button" disabled={busy} onClick={() => setRename(null)}>Cancel</button>
                    </form>}
                </section>
                <section className="displays-panel" aria-labelledby="wireless-share">
                    <h2 id="wireless-share">Wireless presentation</h2>
                    {!selected.online ? <p>This display is offline. Open its player to start a presentation.</p>
                        : <p>Share directly to {selected.name}. The previous idle screen returns when you stop.</p>}
                    <div className="displays-actions">
                        {canCapture && <button type="button" className="displays-primary" disabled={!selected.online || !!presentation.status || selected.presenting}
                            onClick={() => void presentation.start(selected.id)}>Share screen</button>}
                        {canSendPhoto && <label className="displays-upload">Present a photo
                            <input type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif,image/heic,image/heif" aria-label="Present a photo"
                                disabled={!selected.online || !!presentation.status || selected.presenting}
                                onChange={event => {
                                    const file = event.currentTarget.files?.[0];
                                    event.currentTarget.value = '';
                                    if (file) void presentation.start(selected.id, file);
                                }} />
                        </label>}
                        {presentation.status && <button type="button" onClick={() => presentation.stop()}>Stop sharing</button>}
                    </div>
                    {!canCapture && <p>Screen capture needs a compatible desktop browser and HTTPS. Photos can be presented on browsers that support it.</p>}
                    {presentation.status && <p role="status">
                        {presentation.status.phase === 'starting' ? 'Connecting to' : 'Presenting to'} {presentingHere ? selected.name : (displays.find(display => display.id === presentation.status?.displayId)?.name || 'your display')}…
                    </p>}
                    {presentation.error && <p className="displays-feedback" role="alert">{presentation.error}</p>}
                </section>
                <section className="displays-panel" aria-labelledby="digital-signage">
                    <h2 id="digital-signage">Digital signage</h2>
                    {selected.mode !== 'signage' && <p>Switch idle mode to Play signage to show this playlist.</p>}
                    <SignageEditor key={selected.id} items={selected.items} disabled={busy}
                        onSave={items => update(selected.id, { items })} />
                </section>
            </div>
        </div>}
    </>;
}

export default function Displays() {
    const session = useSession();
    const token = getToken();
    const verifiedToken = useRef('');
    if (session.status === 'authenticated') verifiedToken.current = token;
    const displayToken = token && (session.status === 'authenticated' ||
        (session.status === 'checking' && verifiedToken.current === token)) ? token : '';
    return <div className="public-site displays-page">
        <SiteNav />
        <main className="displays-shell" id="main-content">
            <header><Link to="/app">Back to workspace</Link><h1>Displays</h1>
                <p>Present to a room screen or schedule content to play while it’s idle.</p></header>
            {displayToken ? <DisplayConsole key={displayToken} token={displayToken} />
                : session.status === 'anonymous' ? <Link to="/login?next=%2Fdisplays">Sign in to manage displays</Link>
                    : <p role="status">{session.status === 'unavailable' ? 'Could not verify your sign-in. Refresh to try again.' : 'Checking your sign-in…'}</p>}
        </main>
    </div>;
}
