export type DownloadState =
    | { phase: 'idle' }
    | { phase: 'working'; received: number; total: number | null; browserManaged?: boolean }
    | { phase: 'handed-off' }
    | { phase: 'done'; checksum: string; size: number; archive: 'macos' | 'windows' | 'linux' }
    | { phase: 'error'; message: string };

function megabytes(bytes: number) { return `${(bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0)} MB`; }

/**
 * Whole-window feedback for a download: the viewport edge glows (teal while working,
 * brighter on success, red on failure) and a message card reports progress and the result.
 */
export default function DownloadFeedback({ state, onDismiss, onRetry, onCancel }: {
    state: DownloadState; onDismiss: () => void; onRetry: () => void; onCancel: () => void;
}) {
    if (state.phase === 'idle') return null;
    const percent = state.phase === 'working' && state.total ? Math.min(100, Math.round(state.received / state.total * 100)) : null;
    const visualPhase = state.phase === 'handed-off' ? 'done' : state.phase;
    return <>
        <div className="download-glow" data-phase={visualPhase} aria-hidden="true" />
        <div className="download-toast" data-phase={visualPhase} role={state.phase === 'error' ? 'alert' : 'status'} aria-live={state.phase === 'error' ? 'assertive' : 'polite'}>
            <span className="download-toast-icon mi" aria-hidden="true">{state.phase === 'working' ? 'downloading' : visualPhase === 'done' ? 'task_alt' : 'error'}</span>
            <div className="download-toast-body">
                {state.phase === 'working' && <>
                    <strong>{state.browserManaged ? 'Preparing your download…' : 'Downloading QS-VC…'}</strong>
                    {!state.browserManaged && <span>{percent !== null ? `${percent}% · ${megabytes(state.received)} of ${megabytes(state.total!)}` : `${megabytes(state.received)} received`}</span>}
                    <span className="download-progress" role="progressbar" aria-label="Download progress" aria-valuenow={percent ?? undefined} data-indeterminate={percent === null || undefined}><i style={percent !== null ? { width: `${percent}%` } : undefined} /></span>
                    {!state.browserManaged && <button type="button" className="ip-link" onClick={onCancel}>Cancel download</button>}
                </>}
                {state.phase === 'handed-off' && <>
                    <strong>Download sent to your browser.</strong>
                    <span>Check your browser’s downloads for progress.</span>
                </>}
                {state.phase === 'done' && <>
                    <strong>Download complete.</strong>
                    <span>{state.archive === 'macos' ? 'Mac' : state.archive === 'linux' ? 'Linux x64' : 'Windows'} ZIP · {megabytes(state.size)}. Check your browser’s downloads for the file.</span>
                    <span className="download-checksum">SHA-256: <code>{state.checksum}</code></span>
                    <span>Compare the checksum with the value supplied by your administrator before installing.</span>
                </>}
                {state.phase === 'error' && <>
                    <strong>Download failed.</strong>
                    <span>{state.message}</span>
                    <button type="button" className="ip-link" onClick={onRetry}>Retry download</button>
                </>}
            </div>
            {state.phase !== 'working' && <button type="button" className="download-toast-close" aria-label="Dismiss message" onClick={onDismiss}><span className="mi" aria-hidden="true">close</span></button>}
        </div>
    </>;
}
