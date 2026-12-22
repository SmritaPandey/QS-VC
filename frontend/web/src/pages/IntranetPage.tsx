import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import DownloadLeadStep from '../components/DownloadLeadStep';
import SiteNav from '../components/SiteNav';
import SiteFooter from '../components/SiteFooter';
import IntranetHero from '../components/IntranetHero';
import DownloadFeedback, { type DownloadState } from '../components/DownloadFeedback';
import { AUTH_API, clearSession, getToken, refreshSession } from '../lib/session';
import { useSession } from '../lib/use-session';
import { intranetUrl, isOnlineTestWorkspace } from '../lib/intranet-url';
import '../styles/product-shell.css';
import '../styles/intranet-tools.css';

const setupGuide = '/guides/QS-VC-Intranet-Setup.pdf';

type DesktopDownload = 'windows' | 'macos-arm64' | 'macos-x64' | 'linux-x64';
type DownloadAvailability = { windows: boolean; macAppleSilicon: boolean; macIntel: boolean; linuxX64: boolean };
const downloadChoices = [
    { id: 'windows', label: 'Windows', detail: '10/11 · x64', icon: 'desktop_windows', availableKey: 'windows', filename: 'QS-VC-Windows-x64.zip', instructions: 'Extract the ZIP and run QS-VC.exe from the extracted folder.' },
    { id: 'macos-arm64', label: 'Mac', detail: 'Apple silicon', icon: 'laptop_mac', availableKey: 'macAppleSilicon', filename: 'QS-VC-macOS-arm64.zip', instructions: 'Extract the ZIP and move QS-VC.app to Applications.' },
    { id: 'macos-x64', label: 'Mac', detail: 'Intel', icon: 'laptop_mac', availableKey: 'macIntel', filename: 'QS-VC-macOS-x64.zip', instructions: 'Extract the ZIP and move QS-VC.app to Applications.' },
    { id: 'linux-x64', label: 'Linux', detail: 'x64', icon: 'terminal', availableKey: 'linuxX64', filename: 'QS-VC-Linux-x64.zip', instructions: 'Extract the ZIP and run qs-vc from the extracted folder. Ask IT about distribution requirements.' },
] as const;
const devices = [{ id: 'browser', label: 'Browser', detail: 'All devices', icon: 'language' }, ...downloadChoices] as const;
type ServerFile = { available: boolean; filename?: string; size?: number; sha256?: string };
const serverChoices = [
    { id: 'linux-installer', title: 'Guided Linux installer', extension: '.run', detail: 'Run the guided setup on your existing Linux server or virtual machine.' },
    { id: 'linux-package', title: 'Offline server package', extension: '.tar.gz', detail: 'Include approved Linux packages in the bundle or have IT prepare them on the host.' },
] as const;
type PackageId = DesktopDownload | typeof serverChoices[number]['id'];
const guides = [
    ['Prerequisites', '/guides/QS-VC-Prerequisites.pdf'],
    ['Getting started', '/guides/QS-VC-Getting-Started.pdf'],
    ['On-prem setup', setupGuide],
];

function formatSize(bytes?: number) {
    if (!bytes || bytes < 0) return '';
    return bytes >= 1e9 ? (bytes / 1e9).toFixed(1) + ' GB' : Math.max(1, Math.round(bytes / 1e6)) + ' MB';
}

function isServerPackage(id: PackageId): id is typeof serverChoices[number]['id'] {
    return id === 'linux-installer' || id === 'linux-package';
}

function suggestedDevice(): DesktopDownload | 'browser' {
    const ua = navigator.userAgent;
    if (/Windows NT 10\.0.*(?:Win64|x64)/i.test(ua) && !/arm/i.test(ua)) return 'windows';
    if (/Linux x86_64/i.test(ua) && !/Android/i.test(ua)) return 'linux-x64';
    // Browsers on Apple silicon can report Intel. Leave the choice to the user.
    return 'browser';
}

function Verification({ file, installer }: { file: ServerFile; installer: boolean }) {
    const [feedback, setFeedback] = useState('');
    const links = installer && file.filename?.startsWith('qsvc-server-setup-');
    if (!file.sha256 && !links) return null;
    async function copy() {
        try {
            await navigator.clipboard.writeText(file.sha256!);
            setFeedback('Checksum copied.');
        } catch { setFeedback('Select and copy the checksum manually.'); }
    }
    return <details className="ip-verify" onToggle={() => setFeedback('')}>
        <summary>Verify your download<span className="mi" aria-hidden="true">expand_more</span></summary>
        {file.sha256 && <div className="ip-digest">
            <span>SHA-256</span><code>{file.sha256}</code>
            <button type="button" className="ip-link" onClick={copy}><span className="mi" aria-hidden="true">content_copy</span>Copy checksum</button>
            <span role="status">{feedback}</span>
        </div>}
        {links && <div className="ip-sidecars">
            {[['checksum', 'Checksum'], ['ed25519', 'Ed25519 signature'], ['ml-dsa-65', 'ML-DSA-65 signature']].map(([path, name]) =>
                <a key={path} className="ip-link" href={`${AUTH_API}/api/auth/enterprise/server-package/linux-installer/${path}`}>{name}</a>)}
        </div>}
    </details>;
}

export default function IntranetPage() {
    const session = useSession();
    const [selection, setSelection] = useState('overview');
    const [pendingDownload, setPendingDownload] = useState<PackageId | null>(null);
    const downloadTrigger = useRef<HTMLButtonElement | null>(null);
    const [lastPackage, setLastPackage] = useState<PackageId>();
    const [serverAttempt, setServerAttempt] = useState(0);
    const [desktopAttempt, setDesktopAttempt] = useState(0);
    const restoreFocus = useRef(false);
    useLayoutEffect(() => {
        if (!pendingDownload && restoreFocus.current) {
            restoreFocus.current = false;
            downloadTrigger.current?.focus();
        }
    }, [pendingDownload]);
    function cancelDownloadStep() {
        restoreFocus.current = true;
        setPendingDownload(null);
    }
    function startDownload(platform: PackageId) {
        if (downloadRequest.current) return;
        setLastPackage(platform);
        if (isServerPackage(platform)) void downloadServer(platform);
        else void download(platform);
    }
    function downloadButton(platform: PackageId, label: string, available: boolean) {
        const active = downloading && lastPackage === platform;
        const pending = pendingDownload === platform;
        return <button type="button" className="ip-btn" data-package={isServerPackage(platform) ? platform : 'desktop'}
            disabled={!available || downloading || !!pendingDownload} aria-busy={active} aria-expanded={pending}
            onClick={event => {
                downloadTrigger.current = event.currentTarget;
                setDownloadState({ phase: 'idle' });
                setSelection(isServerPackage(platform) ? 'server' : platform);
                setPendingDownload(platform);
            }}>
            <span className="mi" aria-hidden="true">{active ? 'downloading' : 'download'}</span>
            {active ? 'Downloading…' : label}
        </button>;
    }
    function leadStep(platform: PackageId) {
        return pendingDownload === platform && <DownloadLeadStep key={platform} platform={platform}
            onCancel={cancelDownloadStep} onContinue={() => { setPendingDownload(null); startDownload(platform); }} />;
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
                if (!status.platforms || typeof status.platforms !== 'object') throw new Error();
                setServerFiles(status.platforms);
                setServerStatus('ready');
            })
            .catch(() => { if (!controller.signal.aborted) setServerStatus('unavailable'); });
        return () => controller.abort();
    }, [serverAttempt]);

    const token = session.profile ? getToken() : '';
    const [result, setResult] = useState<{ token: string; access?: { workspaceUrl: string; onlineDemo: boolean }; error?: string }>();
    const [attempt, setAttempt] = useState(0);
    const current = session.status === 'authenticated' && token && result?.token === token ? result : undefined;
    const access = current?.access;
    const loading = !current && (session.status === 'checking' || session.status === 'authenticated');
    const error = session.status === 'unavailable' ? 'We couldn’t check your account. Try again.' : current?.error;
    const downloadRequest = useRef<AbortController | null>(null);
    const [downloadState, setDownloadState] = useState<DownloadState>({ phase: 'idle' });
    const [downloadPlatform, setDownloadPlatform] = useState(suggestedDevice);
    const chosenDownload = downloadChoices.find(choice => choice.id === downloadPlatform);
    const [desktopDownloads, setDesktopDownloads] = useState<DownloadAvailability | 'error' | null>(null);
    useEffect(() => {
        const controller = new AbortController();
        fetch(`${AUTH_API}/api/auth/enterprise/desktop-downloads`, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        }).then(async response => {
            if (!response.ok) throw new Error();
            const availability = await response.json();
            if (!availability || !downloadChoices.every(choice => typeof availability[choice.availableKey] === 'boolean')) throw new Error();
            if (!controller.signal.aborted) setDesktopDownloads(availability);
        }).catch(() => {
            if (!controller.signal.aborted) setDesktopDownloads('error');
        });
        return () => controller.abort();
    }, [desktopAttempt]);
    const downloading = downloadState.phase === 'working';
    // Keep failures available for retry. Escape dismisses any result.
    useEffect(() => {
        if (downloadState.phase !== 'done' && downloadState.phase !== 'handed-off' && downloadState.phase !== 'error') return;
        const timer = downloadState.phase === 'error' ? undefined : window.setTimeout(() => setDownloadState({ phase: 'idle' }), downloadState.phase === 'done' ? 15000 : 9000);
        const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setDownloadState({ phase: 'idle' }); };
        window.addEventListener('keydown', onKey);
        return () => { window.clearTimeout(timer); window.removeEventListener('keydown', onKey); };
    }, [downloadState.phase]);
    useEffect(() => {
        setDownloadState({ phase: 'idle' });
        setPendingDownload(null);
        setLastPackage(undefined);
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
    async function downloadServer(platform: typeof serverChoices[number]['id']) {
        if (serverFiles[platform]?.available !== true || downloadRequest.current) return;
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
    async function download(platform: DesktopDownload) {
        const chosenDownload = downloadChoices.find(choice => choice.id === platform);
        if (!chosenDownload || !desktopDownloads || desktopDownloads === 'error' || !desktopDownloads[chosenDownload.availableKey] || downloadRequest.current) return;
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
            if (!isCurrent()) return;
            if (!received || (total && received !== total)) {
                setDownloadState({ phase: 'error', message: 'The download was incomplete. Check your connection and try again.' });
                return;
            }
            const blob = new Blob(chunks as BlobPart[], { type: 'application/zip' });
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
    const accessState = loading ? 'checking' : error ? 'error' : access?.onlineDemo ? 'demo'
        : access ? 'approved' : session.status === 'authenticated' ? 'denied' : 'anonymous';
    const available = !!chosenDownload && !!desktopDownloads && desktopDownloads !== 'error' && desktopDownloads[chosenDownload.availableKey];

    return <div className="public-site qs-product ip-site">
        <SiteNav brandName="QS-Enterprise" />
        <main id="main-content">
            <IntranetHero selected={selection} access={access} />
            <section className="ip-wrap ip-tools" id="server" aria-labelledby="ip-server-title" tabIndex={-1}>
                <div className="ip-intro">
                    <h2 id="ip-server-title">Install the server</h2>
                    <p>Use an x86-64 server or guest running Rocky Linux 9, RHEL 9 or Ubuntu 24.04.</p>
                    <a className="ip-link" href={setupGuide} target="_blank" rel="noreferrer">
                        <span className="mi" aria-hidden="true">menu_book</span>Read setup guide
                        <span className="sr-only"> (PDF, opens in a new tab)</span>
                    </a>
                </div>
                <div className="ip-packages">
                    {serverStatus === 'unavailable' ? <div className="ip-recovery">
                        <p role="alert">We couldn’t check server downloads.</p>
                        <button className="ip-link" type="button" onClick={() => {
                            setServerStatus('checking'); setServerAttempt(value => value + 1);
                        }}>Try again</button>
                    </div> : <>
                        {serverStatus === 'checking' && <span className="sr-only" role="status">Checking available downloads…</span>}
                        {serverChoices.map(choice => {
                            const file = serverFiles[choice.id];
                            const staged = file?.available === true;
                            const installer = choice.id === 'linux-installer';
                            return <article className="ip-package" key={choice.id}>
                                <div className="ip-file">
                                    <div>
                                        <h3>{choice.title}</h3>
                                        <p>{choice.detail}</p>
                                    </div>
                                    <div className="ip-file-action">
                                        <span className="ip-file-meta">{choice.extension}{staged && file.size ? ` · ${formatSize(file.size)}` : ''}</span>
                                        {downloadButton(choice.id, installer ? 'Download installer' : 'Download package', staged)}
                                    </div>
                                </div>
                                {leadStep(choice.id)}
                                {serverStatus === 'checking' ? <p className="ip-hint">Checking availability…</p>
                                    : staged ? <Verification file={file} installer={installer} />
                                    : <p role="status" className="ip-hint">{installer && serverFiles['linux-package']?.available
                                        ? 'The installer is unavailable. Use the offline package below.'
                                        : 'This package is unavailable. Contact IT or check back later.'}</p>}
                            </article>;
                        })}
                    </>}
                    <div className="ip-trust">
                        <span className="mi" aria-hidden="true">verified_user</span>
                        <div>
                            <p>Before installing, verify the checksum and both installer signatures with the trusted release keys QS-VC provides separately.</p>
                            <p>You have 14 days of full use after installation. To activate, contact QS-VC with your installation ID.</p>
                        </div>
                    </div>
                </div>
            </section>
            <section className="ip-wrap ip-tools" id="join" aria-labelledby="ip-join-title" tabIndex={-1}>
                <div className="ip-intro">
                    <h2 id="ip-join-title">Join from your device</h2>
                    <p>Use the workspace address from IT on your office network or approved VPN.</p>
                    <div className="ip-access" data-state={accessState}>
                        {loading ? <p role="status">Checking workspace access…</p> : error ? <>
                            <p role="alert">{error}</p>
                            <button className="ip-link" type="button" onClick={() => {
                                if (session.status === 'unavailable') void refreshSession();
                                else { setResult(undefined); setAttempt(value => value + 1); }
                            }}>Try again</button>
                        </> : access ? <>
                            <h3>{access.onlineDemo ? 'Admin · Online test workspace' : 'Approved QS-Enterprise access'}</h3>
                            {access.onlineDemo && <p>This opens the shared online app for testing. Your organisation’s private workspace is separate.</p>}
                            <p className="ip-address">{access.workspaceUrl}</p>
                            <a className="ip-btn" href={access.workspaceUrl} rel="noreferrer">Open workspace<span className="mi" aria-hidden="true">north_east</span></a>
                        </> : accessState === 'denied' ? <p>Your account doesn’t have workspace access. Ask your administrator for help.</p>
                            : <a className="ip-link" href="/login">Sign in to check access<span className="mi" aria-hidden="true">arrow_forward</span></a>}
                    </div>
                </div>
                <div className="ip-devices">
                    <div className="ip-platforms" role="group" aria-label="Choose a device">
                        {devices.map(device => <button key={device.id} data-platform={device.id} type="button"
                            aria-pressed={downloadPlatform === device.id} disabled={downloading || !!pendingDownload}
                            onClick={() => {
                                setDownloadPlatform(device.id);
                                setSelection(device.id);
                                if (downloadState.phase === 'error') setDownloadState({ phase: 'idle' });
                            }}>
                            <span className="mi" aria-hidden="true">{device.icon}</span>
                            <span>{device.label}</span><span className="ip-device-detail">{device.detail}</span>
                            {downloadPlatform === device.id && <span aria-hidden="true" className="mi ip-tick">check_circle</span>}
                        </button>)}
                    </div>
                    <div className="ip-device-info">
                        {chosenDownload ? <>
                            <h3>{chosenDownload.label} · {chosenDownload.detail}</h3>
                            <p>{chosenDownload.instructions}</p>
                            {downloadButton(chosenDownload.id, 'Download ' + chosenDownload.label + ' ZIP', available)}
                            {leadStep(chosenDownload.id)}
                            {desktopDownloads === null ? <p className="ip-hint" role="status">Checking available downloads…</p>
                                : desktopDownloads === 'error' ? <div className="ip-recovery">
                                    <p role="alert">We couldn’t check app downloads.</p>
                                    <button className="ip-link" type="button" onClick={() => {
                                        setDesktopDownloads(null); setDesktopAttempt(value => value + 1);
                                    }}>Try again</button>
                                </div> : !available ? <p className="ip-hint" role="status">This ZIP is unavailable. Choose another device or contact IT.</p>
                                : <p className="ip-hint">Each ZIP includes all three setup guides.</p>}
                        </> : <>
                            <h3>Open in your browser</h3>
                            <p>Open your workspace link and sign in on Windows, macOS, Linux, iPhone, iPad or Android. No app download is needed.</p>
                            <a href="/guides/QS-VC-Getting-Started.pdf" target="_blank" rel="noreferrer" className="ip-link">Read joining guide<span className="mi" aria-hidden="true">north_east</span><span className="sr-only"> (PDF, opens in a new tab)</span></a>
                        </>}
                    </div>
                </div>
            </section>
            <section className="ip-wrap ip-tools" id="guides" aria-labelledby="ip-guides-title">
                <div className="ip-intro">
                    <h2 id="ip-guides-title">Guides and support</h2>
                    <a className="ip-link" href="/contact?interest=Enterprise">Contact QS-VC<span className="mi" aria-hidden="true">arrow_forward</span></a>
                </div>
                <div className="ip-guides">
                    {guides.map(([title, href]) => <a key={href} href={href} target="_blank" rel="noreferrer">
                        <span className="mi" aria-hidden="true">description</span>{title}
                        <span className="ip-pdf">PDF</span><span className="mi" aria-hidden="true">north_east</span>
                        <span className="sr-only"> (opens in a new tab)</span>
                    </a>)}
                </div>
            </section>
        </main>
        <SiteFooter />
        <DownloadFeedback state={downloadState} onDismiss={() => setDownloadState({ phase: 'idle' })}
            onCancel={() => {
                downloadRequest.current?.abort();
                downloadRequest.current = null;
                setDownloadState({ phase: 'idle' });
                requestAnimationFrame(() => downloadTrigger.current?.focus());
            }}
            onRetry={() => { if (lastPackage) startDownload(lastPackage); }} />
    </div>;
}
