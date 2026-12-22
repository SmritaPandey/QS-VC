import { useEffect, useRef, useState } from 'react';
import DownloadLeadStep from '../components/DownloadLeadStep';
import SiteNav from '../components/SiteNav';
import SiteFooter from '../components/SiteFooter';
import ActionContents from '../components/ActionContents';
import DownloadFeedback, { type DownloadState } from '../components/DownloadFeedback';
import { AUTH_API, clearSession, getToken, refreshSession } from '../lib/session';
import { useSession } from '../lib/use-session';
import { intranetUrl, isOnlineTestWorkspace } from '../lib/intranet-url';
import '../styles/service-pages.css';

const setupGuide = '/guides/QS-VC-Intranet-Setup.pdf';

type DesktopDownload = 'windows' | 'macos-arm64' | 'macos-x64' | 'linux-x64';
type DownloadAvailability = { windows: boolean; macAppleSilicon: boolean; macIntel: boolean; linuxX64: boolean };
const downloadChoices: Array<{ id: DesktopDownload; label: string; availableKey: keyof DownloadAvailability; filename: string; mime: string }> = [
    { id: 'windows', label: 'Windows 10/11 (64-bit) · ZIP', availableKey: 'windows', filename: 'QS-VC-Windows-x64.zip', mime: 'application/zip' },
    { id: 'macos-arm64', label: 'Mac · Apple silicon (M1–M4) · ZIP', availableKey: 'macAppleSilicon', filename: 'QS-VC-macOS-arm64.zip', mime: 'application/zip' },
    { id: 'macos-x64', label: 'Mac · Intel · ZIP', availableKey: 'macIntel', filename: 'QS-VC-macOS-x64.zip', mime: 'application/zip' },
    { id: 'linux-x64', label: 'Linux · x64 · ZIP', availableKey: 'linuxX64', filename: 'QS-VC-Linux-x64.zip', mime: 'application/zip' },
];
type ServerFile = { available: boolean; filename?: string; size?: number; sha256?: string };
const serverChoices = [
    { id: 'linux-installer', title: 'Linux server setup (.run)', detail: 'Guided setup for an existing x86-64 Linux server or guest. Use Rocky Linux 9, RHEL 9 or Ubuntu 24.04.' },
    { id: 'linux-package', title: 'Offline server package (.tar.gz)', detail: 'Signed archive using the same native setup on an existing supported Linux host.' },
];
const formatSize = (bytes?: number) => !bytes ? '' : bytes >= 1e9 ? (bytes / 1e9).toFixed(1) + ' GB' : Math.max(1, Math.round(bytes / 1e6)) + ' MB';

export default function IntranetPage() {
    const session = useSession();
    const [pendingDownload, setPendingDownload] = useState<string | null>(null);
    const downloadTrigger = useRef<HTMLButtonElement | null>(null);
    function cancelDownloadStep() { setPendingDownload(null); downloadTrigger.current?.focus(); }
    function continueDownload() {
        const platform = pendingDownload;
        cancelDownloadStep();
        if (!platform) return;
        if (platform.startsWith('desktop:')) { void download(); return; }
        void downloadServer(platform);
    }
    const [serverStatus, setServerStatus] = useState<'checking' | 'ready' | 'unavailable'>('checking');
    const [serverFiles, setServerFiles] = useState<Record<string, ServerFile>>({});
    useEffect(() => {
        const controller = new AbortController();
        const url = AUTH_API + '/api/auth/enterprise/server-package/status';
        fetch(url, { cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) })
            .then(async response => {
                if (!response.ok) throw new Error();
                const status = await response.json();
                if (controller.signal.aborted) return;
                const platforms: Record<string, ServerFile> = status.platforms && typeof status.platforms === 'object' ? status.platforms : {};
                setServerFiles(platforms);
                setServerStatus('ready');
            })
            .catch(() => { if (!controller.signal.aborted) setServerStatus('unavailable'); });
        return () => controller.abort();
    }, []);

    const token = session.profile ? getToken() : '';
    const [result, setResult] = useState<{ token: string; access?: { workspaceUrl: string; onlineDemo: boolean }; error?: string }>();
    const [attempt, setAttempt] = useState(0);
    const current = token && result?.token === token ? result : undefined;
    const access = session.status === 'unavailable' ? undefined : current?.access;
    const loading = !current && (session.status === 'checking' || session.status === 'authenticated');
    const error = session.status === 'unavailable' ? 'We couldn’t check your account. Try again.' : current?.error;
    const downloadRequest = useRef<AbortController | null>(null);
    const [downloadState, setDownloadState] = useState<DownloadState>({ phase: 'idle' });
    const [downloadPlatform, setDownloadPlatform] = useState<DesktopDownload>('windows');
    const chosenDownload = downloadChoices.find(choice => choice.id === downloadPlatform)!;
    const [desktopDownloads, setDesktopDownloads] = useState<DownloadAvailability | null>(null);
    useEffect(() => {
        const controller = new AbortController();
        fetch(`${AUTH_API}/api/auth/enterprise/desktop-downloads`, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        }).then(async response => {
            if (!response.ok) throw new Error();
            const availability = await response.json();
            if (!controller.signal.aborted) setDesktopDownloads(availability);
        }).catch(() => {
            if (!controller.signal.aborted) setDesktopDownloads({ windows: false, macAppleSilicon: false, macIntel: false, linuxX64: false });
        });
        return () => controller.abort();
    }, []);
    const chosenDownloadAvailable = desktopDownloads?.[chosenDownload.availableKey] === true;
    const downloading = downloadState.phase === 'working';
    // Success and failure messages fade on their own; Esc dismisses them sooner.
    useEffect(() => {
        if (downloadState.phase !== 'done' && downloadState.phase !== 'handed-off' && downloadState.phase !== 'error') return;
        const timer = window.setTimeout(() => setDownloadState({ phase: 'idle' }), downloadState.phase === 'done' ? 15000 : 9000);
        const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setDownloadState({ phase: 'idle' }); };
        window.addEventListener('keydown', onKey);
        return () => { window.clearTimeout(timer); window.removeEventListener('keydown', onKey); };
    }, [downloadState.phase]);
    useEffect(() => {
        setDownloadState({ phase: 'idle' });
        setPendingDownload(null);
        return () => {
            downloadRequest.current?.abort();
            downloadRequest.current = null;
        };
    }, [token]);
    useEffect(() => {
        if (!token || session.status !== 'authenticated') return;
        const controller = new AbortController();
        const currentRequest = () => !controller.signal.aborted && getToken() === token;
        setResult(undefined);
        fetch(`${AUTH_API}/api/auth/enterprise`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        }).then(async response => {
            if (!currentRequest()) return;
            if (response.status === 401) { clearSession(token); return; }
            if (response.status === 403) { setResult({ token }); return; }
            if (!response.ok) throw new Error('Access check failed');
            const data = await response.json();
            const onlineDemo = session.profile?.role === 'admin'
                && (data.workspaceMode === 'online-demo' || isOnlineTestWorkspace(data.workspaceUrl));
            const url = intranetUrl(data.workspaceUrl, window.location.origin, onlineDemo);
            if (!currentRequest()) return;
            setResult(url
                ? { token, access: {
                    workspaceUrl: url,
                    onlineDemo,
                } }
                : { token, error: 'We couldn’t open your workspace. Ask your administrator for the correct link.' });
        }).catch(() => {
            if (currentRequest()) setResult({ token, error: 'We couldn’t check your on-prem access. Try again.' });
        });
        return () => controller.abort();
    }, [token, attempt, session.status]);
    async function downloadServer(platform: string) {
        if (!serverFiles[platform]?.available || downloadRequest.current) return;
        const controller = new AbortController();
        downloadRequest.current = controller;
        setDownloadState({ phase: 'working', received: 0, total: null, browserManaged: true });
        const url = `${AUTH_API}/api/auth/enterprise/server-package/${platform}`;
        try {
            const response = await fetch(url, {
                method: 'HEAD', cache: 'no-store',
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
            });
            if (controller.signal.aborted) return;
            if (!response.ok) throw new Error('Unavailable');
            const link = document.createElement('a');
            link.href = url;
            link.download = '';
            document.body.append(link);
            link.click();
            link.remove();
            setDownloadState({ phase: 'handed-off' });
        } catch {
            if (!controller.signal.aborted) setDownloadState({ phase: 'error', message: 'The server download is unavailable. Please try again.' });
        } finally {
            if (downloadRequest.current === controller) downloadRequest.current = null;
        }
    }
    async function download() {
        if (!chosenDownloadAvailable || downloadRequest.current) return;
        const controller = new AbortController();
        downloadRequest.current = controller;
        const isCurrent = () => !controller.signal.aborted;
        setDownloadState({ phase: 'working', received: 0, total: null });
        try {
            const response = await fetch(`${AUTH_API}/api/auth/enterprise/desktop-downloads/${chosenDownload.id}`, {
                signal: controller.signal,
            });
            if (!isCurrent()) return;
            if (response.status === 404 || response.status === 503) {
                setDownloadState({ phase: 'error', message: 'The app download is unavailable. Try again later or contact your administrator.' });
                return;
            }
            if (!response.ok) throw new Error();
            const total = Number(response.headers.get('Content-Length')) || null;
            // Stream the body so the message can show real progress.
            const chunks: Uint8Array[] = [];
            let received = 0;
            const reader = response.body?.getReader();
            if (reader) {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (!isCurrent()) { await reader.cancel(); return; }
                    if (done) break;
                    chunks.push(value); received += value.byteLength;
                    setDownloadState({ phase: 'working', received, total });
                }
            } else {
                const buffer = new Uint8Array(await response.arrayBuffer());
                chunks.push(buffer); received = buffer.byteLength;
            }
            if (!received || (total && received !== total)) {
                setDownloadState({ phase: 'error', message: 'The download was incomplete. Check your connection and try again.' });
                return;
            }
            const blob = new Blob(chunks as BlobPart[], { type: chosenDownload.mime });
            const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
            if (!isCurrent()) return;
            const checksum = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a'); link.href = url; link.download = chosenDownload.filename; document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000);
            setDownloadState({ phase: 'done', checksum, size: received, archive: chosenDownload.id.startsWith('macos-') ? 'macos' : chosenDownload.id === 'linux-x64' ? 'linux' : 'windows' });
        } catch {
            if (isCurrent()) setDownloadState({ phase: 'error', message: 'We couldn’t download the app. Please try again.' });
        } finally {
            if (downloadRequest.current === controller) downloadRequest.current = null;
        }
    }
    return <div className="public-site"><SiteNav brandName="QS-Enterprise" /><main className="public-container service-page intranet-page" id="main-content">
        <header className="public-page-intro"><h1>{access?.onlineDemo ? 'Your online test workspace.' : access ? 'Your QS-Enterprise workspace.' : 'Meet inside your organisation.'}</h1><p>{access?.onlineDemo ? 'Open the shared QS-VC app to try your admin experience online.' : access ? 'Choose how you connect to your approved workspace.' : 'Set up QS-VC on your organisation’s Linux server.'}</p></header>
        <section className="service-card" aria-labelledby="onprem-package-title">
            <h2 id="onprem-package-title">Install the QS-VC server</h2>
            <p>Install QS-VC directly on a Linux server or guest your organisation already manages. The signed installer sets up native services. For an offline site, include the approved Linux packages in the bundle or have IT prepare them on the host. Branches connect from a browser or desktop app.</p>
            {serverStatus === 'checking' && <p role="status">Checking available downloads…</p>}
            {serverStatus === 'unavailable' && <p role="status">Downloads are temporarily unavailable. Please try again later.</p>}
            {serverStatus === 'ready' && <ul className="onprem-server-downloads">
                {serverChoices.map(choice => {
                    const item = serverFiles[choice.id];
                    return <li key={choice.id} className="onprem-server-download">
                        <h3>{choice.title}</h3>
                        <p>{choice.detail}</p>
                        {item?.available ? <>
                            <button className="qsvc-action" type="button" disabled={downloading} aria-expanded={pendingDownload === choice.id} onClick={event => { downloadTrigger.current = event.currentTarget; setPendingDownload(choice.id); }}>
                                <ActionContents><span className="mi" aria-hidden="true">download</span>Download{item.size ? ' · ' + formatSize(item.size) : ''}</ActionContents>
                            </button>
                            {pendingDownload === choice.id && <DownloadLeadStep key={choice.id} platform={choice.id} onContinue={continueDownload} onCancel={cancelDownloadStep} />}
                            {item.sha256 && <p className="onprem-checksum">SHA-256 <code>{item.sha256}</code></p>}
                            {choice.id === 'linux-installer' && item.filename?.startsWith('qsvc-server-setup-') && <p>
                                <a href={`${AUTH_API}/api/auth/enterprise/server-package/${choice.id}/checksum`}>Checksum</a> ·{' '}
                                <a href={`${AUTH_API}/api/auth/enterprise/server-package/${choice.id}/ed25519`}>Ed25519 signature</a> ·{' '}
                                <a href={`${AUTH_API}/api/auth/enterprise/server-package/${choice.id}/ml-dsa-65`}>ML-DSA-65 signature</a>
                            </p>}
                        </> : <p role="status">
                            {choice.id === 'linux-installer' && serverFiles['linux-package']?.available
                                ? 'The guided installer is not staged. Use the signed native offline archive below with the same setup.'
                                : choice.id === 'linux-package'
                                    ? 'The native offline package is not staged for download yet.'
                                    : 'The guided Linux installer is not staged for download yet.'}
                        </p>}
                    </li>;
                })}
            </ul>}
            <div className="onprem-installer-actions">
                <a className="qsvc-action qsvc-action--secondary" href={setupGuide} target="_blank" rel="noreferrer">
                    <ActionContents><span className="mi" aria-hidden="true">picture_as_pdf</span>Read setup guide</ActionContents>
                    <span className="sr-only"> (PDF, opens in a new tab)</span>
                </a>
            </div>
            <p>Before installing, verify the checksum and both signatures with the trusted release keys QS-VC sends separately. After installation you have 14 days of full use; contact QS-VC with your installation ID to activate.</p>
        </section>
        <section className="service-card onprem-devices" aria-labelledby="onprem-devices-title">
            <h2 id="onprem-devices-title">Join from your device</h2>
            <p>Open the workspace address from your IT team in a browser on Windows, macOS, Linux, iPhone, iPad or Android.</p>
            <p>Anyone can download the desktop app for Windows x64, macOS (Apple silicon or Intel), or Linux x64.</p>
        </section>
        {loading ? <p role="status">Checking QS-Enterprise access…</p> : error ? <section className="service-card"><p role="alert">{error}</p><button className="qsvc-action" type="button" onClick={() => {
            if (session.status === 'unavailable') void refreshSession();
            else { setResult(undefined); setAttempt(value => value + 1); }
        }}><ActionContents>Try again</ActionContents></button></section> : access ? <div className="intranet-layout">
            <section className="service-card"><span className="enterprise-access-badge">{access.onlineDemo ? 'Admin · Online test workspace' : 'Approved QS-Enterprise access'}</span><h2>Open in your browser</h2><p>{access.onlineDemo ? 'This opens the shared QS-VC online app to test the QS-Enterprise experience. It is not an isolated organisation deployment.' : 'Connect to your office network or approved VPN, then sign in to your organisation’s workspace.'}</p><p className="enterprise-address">{access.workspaceUrl}</p><a className="qsvc-action" href={access.workspaceUrl} rel="noreferrer"><ActionContents>Open workspace</ActionContents></a></section>

        </div> : null}
        <section className="service-card"><h2>Download QS-VC</h2><p>Choose the app for your computer.</p><p>On Mac, extract the ZIP and move QS-VC.app to Applications. On Windows, extract the ZIP and run QS-VC.exe from the extracted folder. On Linux x64, extract the ZIP and run qs-vc from the extracted folder. Ask your administrator if you need help with your Linux distribution.</p><label className="intranet-platform-label" htmlFor="intranet-download-platform">Your device</label><select id="intranet-download-platform" value={downloadPlatform} disabled={downloading || Boolean(pendingDownload?.startsWith('desktop:'))} onChange={event => setDownloadPlatform(event.target.value as DesktopDownload)}>{downloadChoices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}</select><button className="qsvc-action intranet-download" type="button" aria-busy={downloading} disabled={!chosenDownloadAvailable || downloading} onClick={event => { downloadTrigger.current = event.currentTarget; setPendingDownload(`desktop:${downloadPlatform}`); }}><ActionContents><span className="mi" aria-hidden="true">download</span>{downloading ? 'Downloading…' : downloadPlatform === 'linux-x64' ? 'Download Linux ZIP' : downloadPlatform.startsWith('macos-') ? 'Download Mac ZIP' : 'Download Windows ZIP'}</ActionContents></button>{pendingDownload === `desktop:${downloadPlatform}` && <DownloadLeadStep key={pendingDownload} platform={downloadPlatform} onContinue={continueDownload} onCancel={cancelDownloadStep} />}{desktopDownloads && !chosenDownloadAvailable && <p role="status">This app archive is not available yet. Choose another device or contact your administrator.</p>}<p>For a private workspace, use the address supplied by your organisation.</p><p>Each ZIP includes the getting-started guide, the prerequisites and the on-prem setup guide for IT. <a href="/guides/QS-VC-Prerequisites.pdf" target="_blank" rel="noreferrer">Prerequisites (PDF)</a> · <a href="/guides/QS-VC-Getting-Started.pdf" target="_blank" rel="noreferrer">Getting started (PDF)</a> · <a href="/guides/QS-VC-Intranet-Setup.pdf" target="_blank" rel="noreferrer">On-prem setup (PDF)</a></p></section>
    </main><SiteFooter /><DownloadFeedback state={downloadState} onDismiss={() => setDownloadState({ phase: 'idle' })} /></div>;
}
