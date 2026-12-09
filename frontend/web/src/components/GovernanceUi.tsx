import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import RemoveButton from './RemoveButton';
import BrandLogo from './BrandLogo';
import { AUTH_API, clearSession, getToken, setSessionToken } from '../lib/session';
import { useSession } from '../lib/use-session';
export { TiltCard } from './InteractivePrimitives';

export type DeploymentMode = 'cloud' | 'hybrid' | 'intranet';

export const MODE_META: Record<DeploymentMode, { code: string; label: string; summary: string; badgeClass: string }> = {
    cloud: {
        code: 'MODE A',
        label: 'Online · Shared Cloud',
        summary: 'Cloud SFU pool, multi-tenant Postgres RLS, and cloud storage.',
        badgeClass: 'gov-badge--accent',
    },
    hybrid: {
        code: 'MODE B',
        label: 'Hybrid · Cloud CP + On-Prem',
        summary: 'Cloud control plane & cascade node paired with local edge SFU & storage.',
        badgeClass: 'gov-badge--warn',
    },
    intranet: {
        code: 'MODE C',
        label: 'Intranet · Full On-Premise',
        summary: 'Air-gapped local control plane, local SFU, signed offline license.',
        badgeClass: 'gov-badge--success',
    },
};

export const RESIDENCY_LABELS: Record<string, string> = {
    'in-mum': 'India · Mumbai',
    'in-hyd': 'India · Hyderabad',
    'eu-fra': 'Europe · Frankfurt',
    'us-east': 'US East · Virginia',
    'ap-sin': 'APAC · Singapore',
    'local-onprem': 'Local · Air-Gapped Intranet',
};

export function StatusBanners({
    error,
    notice,
    onClearError,
    onClearNotice,
}: {
    error?: string;
    notice?: string;
    onClearError?: () => void;
    onClearNotice?: () => void;
}) {
    return (
        <>
            {error && (
                <div className="gov-banner gov-banner--error" role="alert">
                    <span>{error}</span>
                    {onClearError && (
                        <button type="button" className="gov-btn gov-btn--compact gov-btn--ghost" onClick={onClearError}>
                            Dismiss
                        </button>
                    )}
                </div>
            )}
            {notice && (
                <div className="gov-banner gov-banner--success" role="status">
                    <span>{notice}</span>
                    {onClearNotice && (
                        <button type="button" className="gov-btn gov-btn--compact gov-btn--ghost" onClick={onClearNotice}>
                            Dismiss
                        </button>
                    )}
                </div>
            )}
        </>
    );
}

export function CopyCodeBox({ label, value }: { label?: string; value: string }) {
    const [copied, setCopied] = useState(false);
    return (
        <div className="gov-code-copy">
            <span>{label ? `${label}: ` : ''}{value}</span>
            <button
                type="button"
                className="gov-btn gov-btn--compact"
                onClick={() => {
                    void navigator.clipboard?.writeText(value);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1800);
                }}
            >
                {copied ? 'Copied' : 'Copy'}
            </button>
        </div>
    );
}

export function TimeWindowFilter({ days, onChange }: { days: 7 | 30 | 90; onChange: (days: 7 | 30 | 90) => void }) {
    return (
        <>
            {([7, 30, 90] as const).map(windowDays => (
                <button
                    key={windowDays}
                    type="button"
                    className={`gov-btn gov-btn--compact ${days === windowDays ? 'gov-btn--primary' : ''}`}
                    onClick={() => onChange(windowDays)}
                >
                    {windowDays} days
                </button>
            ))}
        </>
    );
}

export function SeatMeter({
    used,
    reserved,
    limit,
    label = 'Seat allocation',
    legendText,
}: {
    used: number;
    reserved?: number;
    limit: number;
    label?: string;
    legendText?: string;
}) {
    const safeLimit = Math.max(1, limit);
    const usedPct = Math.min(100, Math.round((used / safeLimit) * 100));
    const reservedPct = Math.min(Math.max(0, 100 - usedPct), Math.round(((reserved || 0) / safeLimit) * 100));
    return (
        <div className="gov-seat-meter" aria-label={label}>
            <div className="gov-seat-bar-track" role="progressbar" aria-valuenow={used} aria-valuemin={0} aria-valuemax={safeLimit}>
                <div className="gov-seat-bar-used" style={{ width: `${usedPct}%` }} />
                {reservedPct > 0 && <div className="gov-seat-bar-reserved" style={{ width: `${reservedPct}%` }} />}
            </div>
            <div className="gov-seat-legend">
                {legendText ? (
                    <span>{legendText}</span>
                ) : (
                    <>
                        <span>{used} active</span>
                        {reserved ? <span>{reserved} pending invite{reserved === 1 ? '' : 's'}</span> : null}
                        <span>{Math.max(0, limit - used - (reserved || 0))} available of {limit} seats</span>
                    </>
                )}
            </div>
        </div>
    );
}

export function InlineConfirmButton({
    label,
    confirmLabel = 'Confirm',
    danger = true,
    busy = false,
    onConfirm,
    removeLabel,
}: {
    label: string;
    confirmLabel?: string;
    danger?: boolean;
    busy?: boolean;
    onConfirm: () => void;
    removeLabel?: string;
}) {
    const [arm, setArm] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const cancel = useRef<HTMLButtonElement>(null);
    const restoreFocus = useRef(false);

    useEffect(() => {
        if (!removeLabel) return;
        if (arm) cancel.current?.focus();
        else if (restoreFocus.current && !busy) {
            trigger.current?.focus();
            restoreFocus.current = false;
        }
    }, [arm, busy, removeLabel]);

    const dismiss = () => {
        restoreFocus.current = true;
        setArm(false);
    };

    if (!arm && removeLabel) {
        return (
            <RemoveButton buttonRef={trigger} label={busy ? 'Removing…' : removeLabel} disabled={busy} onClick={() => setArm(true)} />
        );
    }

    if (!arm) {
        return (
            <button type="button" disabled={busy} className={`gov-btn gov-btn--compact ${danger ? 'gov-btn--danger' : ''}`} onClick={() => setArm(true)}>
                {label}
            </button>
        );
    }
    return (
        <span className="gov-inline-confirm" onKeyDown={event => {
            if (removeLabel && event.key === 'Escape') {
                event.stopPropagation();
                dismiss();
            }
        }}>
            <button
                type="button"
                disabled={busy}
                className={`gov-btn gov-btn--compact ${danger ? 'gov-btn--danger' : 'gov-btn--primary'}`}
                onClick={() => { dismiss(); onConfirm(); }}
            >
                {busy ? 'Working…' : confirmLabel}
            </button>
            <button ref={cancel} type="button" disabled={busy} className="gov-btn gov-btn--compact gov-btn--ghost" onClick={dismiss}>
                Cancel
            </button>
        </span>
    );
}

export type DailyChartPoint = {
    day: string;
    meetings: number;
    secondaryValue: number;
    secondaryLabel: string;
};

export function InteractiveDailyChart({
    points,
    title,
    emptyMessage = 'No recorded sessions in this window yet.',
}: {
    points: DailyChartPoint[];
    title: string;
    emptyMessage?: string;
}) {
    const [activeIdx, setActiveIdx] = useState<number | null>(null);
    if (!points.length) return <p className="gov-subtitle">{emptyMessage}</p>;
    const visible = points.slice(-14);
    const maxMeetings = Math.max(1, ...visible.map(p => p.meetings));
    const focused = visible[activeIdx ?? visible.length - 1];

    return (
        <div className="gov-chart-box" aria-label={title}>
            <div className="gov-bar-strip">
                {visible.map((point, index) => {
                    const heightPct = Math.max(10, Math.round((point.meetings / maxMeetings) * 100));
                    const isFocused = focused?.day === point.day;
                    return (
                        <button
                            key={point.day}
                            type="button"
                            className={`gov-bar-btn ${isFocused ? 'is-active' : ''}`}
                            aria-label={`${point.day}: ${point.meetings} meetings, ${point.secondaryValue} ${point.secondaryLabel}`}
                            onClick={() => setActiveIdx(index)}
                            onMouseEnter={() => setActiveIdx(index)}
                            onFocus={() => setActiveIdx(index)}
                        >
                            <span className="gov-bar-track" aria-hidden="true">
                                <span className="gov-bar-fill" style={{ height: `${heightPct}%` }} />
                            </span>
                            <span className="gov-bar-label">{point.day.slice(5)}</span>
                        </button>
                    );
                })}
            </div>
            {focused && (
                <div className="gov-chart-legend" role="status" aria-live="polite">
                    <span>{focused.day}</span>
                    <span>{focused.meetings} meeting{focused.meetings === 1 ? '' : 's'} · {focused.secondaryValue} {focused.secondaryLabel}</span>
                </div>
            )}
        </div>
    );
}

export function PeakHoursHistogram({ buckets }: { buckets: Array<{ hour: number; meetings: number }> }) {
    const [selectedBucket, setSelectedBucket] = useState<number | null>(null);
    const grouped = Array.from({ length: 8 }, (_, idx) => {
        const startHour = idx * 3;
        const total = [0, 1, 2].reduce((sum, offset) => sum + (buckets.find(b => b.hour === startHour + offset)?.meetings ?? 0), 0);
        return { startHour, meetings: total, label: `${String(startHour).padStart(2, '0')}h` };
    });
    const maxCount = Math.max(1, ...grouped.map(g => g.meetings));
    const peak = grouped.reduce((best, cur) => (cur.meetings > best.meetings ? cur : best), grouped[0]);
    const active = selectedBucket != null ? grouped[selectedBucket] : peak;

    return (
        <div className="gov-chart-box" aria-label="Peak meeting hours UTC histogram">
            <div className="gov-bar-strip">
                {grouped.map((bucket, idx) => {
                    const heightPct = bucket.meetings > 0 ? Math.max(12, Math.round((bucket.meetings / maxCount) * 100)) : 8;
                    const isFocused = active.startHour === bucket.startHour;
                    return (
                        <button
                            key={bucket.startHour}
                            type="button"
                            className={`gov-bar-btn ${isFocused ? 'is-active' : ''}`}
                            aria-label={`${String(bucket.startHour).padStart(2, '0')}:00–${String((bucket.startHour + 3) % 24).padStart(2, '0')}:00 UTC — ${bucket.meetings} sessions`}
                            onClick={() => setSelectedBucket(idx)}
                            onMouseEnter={() => setSelectedBucket(idx)}
                            onFocus={() => setSelectedBucket(idx)}
                        >
                            <span className="gov-bar-track" aria-hidden="true">
                                <span className="gov-bar-fill" style={{ height: `${heightPct}%` }} />
                            </span>
                            <span className="gov-bar-label">{bucket.label}</span>
                        </button>
                    );
                })}
            </div>
            <div className="gov-chart-legend" role="status" aria-live="polite">
                <span>Peak activity window</span>
                <span>{String(active.startHour).padStart(2, '0')}:00–{String((active.startHour + 3) % 24).padStart(2, '0')}:00 UTC ({active.meetings} sessions)</span>
            </div>
        </div>
    );
}

type EnrollmentPreview = {
    status: 'valid' | 'claimed' | 'expired' | 'inactive' | 'not_found' | 'seat_limit_reached';
    kind: 'business' | 'enterprise';
    workspaceName: string | null;
    tenantSlug: string | null;
    plan: string | null;
    role: string | null;
    department: string | null;
    deploymentMode: string | null;
    maskedEmail: string | null;
    matchesViewer: boolean | null;
    ssoRequired: boolean;
    accountExists: boolean;
    expiresAt: string | null;
};

export function WorkspaceEnrollment({
    themeClass,
    title,
    pendingMessage,
    acceptEndpoint,
    successFormat,
    dashboardPath,
    dashboardLabel,
    acceptPath,
}: {
    themeClass: 'gov-theme-business' | 'gov-theme-enterprise';
    title: string;
    pendingMessage: string;
    acceptEndpoint: string;
    successFormat: (role: string) => string;
    dashboardPath: string;
    dashboardLabel: string;
    acceptPath: string;
}) {
    const [params] = useSearchParams();
    const token = params.get('token') || '';
    const session = useSession();
    const hasSessionToken = Boolean(getToken()) && session.status !== 'anonymous';
    const isEnterprise = themeClass === 'gov-theme-enterprise';
    const previewEndpoint = acceptEndpoint.replace(/\/accept$/, '/invitation-preview');
    const acceptReturnPath = token ? `${acceptPath}?token=${encodeURIComponent(token)}` : acceptPath;

    const [preview, setPreview] = useState<EnrollmentPreview | null>(null);
    const [status, setStatus] = useState<'loading' | 'needs_auth' | 'wrong_account' | 'working' | 'done' | 'error' | 'unavailable'>('loading');
    const [message, setMessage] = useState('');
    const [claimedRole, setClaimedRole] = useState<string>('');
    const attemptedTokenRef = useRef<string>('');

    useEffect(() => {
        if (!token) {
            setStatus('error');
            setMessage('Invitation token is missing from this link.');
            return;
        }
        let cancelled = false;
        const authToken = getToken();
        setStatus('loading');
        setMessage('');

        const run = async () => {
            let loadedPreview: EnrollmentPreview | null = null;
            try {
                const res = await fetch(`${AUTH_API}${previewEndpoint}?token=${encodeURIComponent(token)}`, {
                    headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
                });
                if (res.ok) {
                    loadedPreview = await res.json() as EnrollmentPreview;
                }
            } catch {
                // Preview is progressive enhancement; fallback cleanly to standard claim flow.
            }
            if (cancelled) return;
            setPreview(loadedPreview);

            if (loadedPreview && loadedPreview.status !== 'valid') {
                if (loadedPreview.status === 'claimed') {
                    setStatus('done');
                    setMessage(
                        loadedPreview.workspaceName
                            ? `Invitation to ${loadedPreview.workspaceName} has already been claimed.`
                            : 'This workspace invitation has already been claimed.',
                    );
                    return;
                }
                setStatus('unavailable');
                setMessage(
                    loadedPreview.status === 'expired'
                        ? 'This invitation link has expired. Ask your workspace administrator to resend a fresh invitation.'
                        : loadedPreview.status === 'inactive'
                        ? 'This workspace is currently suspended or inactive.'
                        : loadedPreview.status === 'seat_limit_reached'
                        ? 'All seats in this workspace are currently occupied. Ask your workspace administrator to add or free a seat.'
                        : 'This invitation link could not be found. It may have been revoked or replaced by a newer link.',
                );
                return;
            }

            if (!authToken) {
                setStatus('needs_auth');
                return;
            }

            if (loadedPreview && loadedPreview.matchesViewer === false) {
                setStatus('wrong_account');
                setMessage(
                    `You are currently signed in as ${session.profile?.email || 'another account'}, while this seat is reserved for ${loadedPreview.maskedEmail || 'the invited address'}.`,
                );
                return;
            }

            const attemptKey = `${acceptEndpoint}:${token}:${authToken}`;
            if (attemptedTokenRef.current === attemptKey) return;
            attemptedTokenRef.current = attemptKey;

            setStatus('working');
            try {
                const data = await authFetchJson<{ role: string; workspaceName?: string; sessionToken?: string | null }>(acceptEndpoint, {
                    method: 'POST',
                    body: JSON.stringify({ token }),
                });
                if (cancelled) return;
                if (data.sessionToken) setSessionToken(data.sessionToken);
                window.dispatchEvent(new Event('qsvc:entitlements-refresh'));
                setClaimedRole(data.role || loadedPreview?.role || 'member');
                setStatus('done');
                setMessage(successFormat(data.role));
            } catch (err) {
                if (cancelled) return;
                setStatus('error');
                setMessage(err instanceof Error ? err.message : 'Unable to accept invitation.');
            }
        };

        void run();
        return () => { cancelled = true; };
    }, [token, acceptEndpoint, previewEndpoint, successFormat, hasSessionToken, session.profile?.email]);

    const handleRetryClaim = async () => {
        if (!token) return;
        setStatus('working');
        setMessage('');
        try {
            const data = await authFetchJson<{ role: string; sessionToken?: string | null }>(acceptEndpoint, {
                method: 'POST',
                body: JSON.stringify({ token }),
            });
            if (data.sessionToken) setSessionToken(data.sessionToken);
            window.dispatchEvent(new Event('qsvc:entitlements-refresh'));
            setClaimedRole(data.role || preview?.role || 'member');
            setStatus('done');
            setMessage(successFormat(data.role));
        } catch (err) {
            setStatus('error');
            setMessage(err instanceof Error ? err.message : 'Unable to accept invitation.');
        }
    };

    const handleSwitchAccount = () => {
        clearSession();
        attemptedTokenRef.current = '';
        setStatus('needs_auth');
        setMessage('');
    };

    const ssoUrl = `/login?${new URLSearchParams({
        ...(preview?.tenantSlug ? { tenant: preview.tenantSlug } : {}),
        next: acceptReturnPath,
    }).toString()}`;
    const loginUrl = `/login?next=${encodeURIComponent(acceptReturnPath)}`;
    const signupUrl = `/signup?next=${encodeURIComponent(acceptReturnPath)}`;

    return (
        <main className={`gov-page ${themeClass}`}>
            <div className="gov-container" style={{ maxWidth: '680px' }}>
                <section className="gov-card">
                    <div className="gov-brand-cluster">
                        <Link to="/app" className="gov-logo-link" aria-label="QS-VC Meetings">
                            <BrandLogo />
                        </Link>
                        <div>
                            <h1 className="gov-title">{title}</h1>
                            {preview?.workspaceName && (
                                <p className="gov-subtitle">
                                    Workspace: <strong>{preview.workspaceName}</strong>
                                </p>
                            )}
                        </div>
                    </div>

                    {preview && preview.status !== 'not_found' && (
                        <div className="gov-kpi-grid" aria-label="Invited seat details">
                            <div className="gov-dept-row">
                                <span className="gov-kpi-label">Assigned role</span>
                                <span className="gov-badge gov-badge--accent">{claimedRole || preview.role || 'member'}</span>
                            </div>
                            <div className="gov-dept-row">
                                <span className="gov-kpi-label">{isEnterprise ? 'License / mode' : 'Team plan'}</span>
                                <span className="gov-cell-title">
                                    {preview.plan || (isEnterprise ? 'Enterprise' : 'Business')}
                                    {isEnterprise && preview.deploymentMode ? ` · ${preview.deploymentMode}` : ''}
                                </span>
                            </div>
                            {preview.department && (
                                <div className="gov-dept-row">
                                    <span className="gov-kpi-label">Department</span>
                                    <span className="gov-cell-title">{preview.department}</span>
                                </div>
                            )}
                            {preview.maskedEmail && (
                                <div className="gov-dept-row">
                                    <span className="gov-kpi-label">Reserved for</span>
                                    <span className="gov-cell-title">{preview.maskedEmail}</span>
                                </div>
                            )}
                        </div>
                    )}

                    {(status === 'loading' || status === 'working') && (
                        <p className="gov-subtitle" role="status">{status === 'loading' ? 'Checking invitation details…' : pendingMessage}</p>
                    )}

                    {status === 'needs_auth' && (
                        <>
                            <div className="gov-banner gov-banner--success" role="status">
                                <span>
                                    {preview?.workspaceName
                                        ? `Your ${preview.role || 'member'} seat in ${preview.workspaceName} is ready.`
                                        : 'Your workspace seat invitation is ready to claim.'}
                                    {preview?.ssoRequired
                                        ? ' Sign in through your organisation SSO to activate your license.'
                                        : preview?.accountExists
                                        ? ' Sign in with your invited email to activate immediately.'
                                        : ' Create a QS-VC account (or sign in) to join immediately.'}
                                </span>
                            </div>
                            <div className="gov-actions-row">
                                {preview?.ssoRequired ? (
                                    <Link className="gov-btn gov-btn--primary" to={ssoUrl}>
                                        Sign in with Organisation SSO
                                    </Link>
                                ) : preview?.accountExists ? (
                                    <>
                                        <Link className="gov-btn gov-btn--primary" to={loginUrl}>
                                            Sign in &amp; claim seat
                                        </Link>
                                        <Link className="gov-btn" to={signupUrl}>
                                            Create new account
                                        </Link>
                                    </>
                                ) : (
                                    <>
                                        <Link className="gov-btn gov-btn--primary" to={signupUrl}>
                                            Create account &amp; join
                                        </Link>
                                        <Link className="gov-btn" to={loginUrl}>
                                            Already have an account? Sign in
                                        </Link>
                                    </>
                                )}
                                {preview?.ssoRequired && (
                                    <Link className="gov-btn" to={loginUrl}>Use password sign-in</Link>
                                )}
                            </div>
                        </>
                    )}

                    {status === 'wrong_account' && (
                        <>
                            <div className="gov-banner gov-banner--error" role="alert">{message}</div>
                            <div className="gov-actions-row">
                                <button type="button" className="gov-btn gov-btn--primary" onClick={handleSwitchAccount}>
                                    Sign out &amp; switch account
                                </button>
                                <Link className="gov-btn" to={dashboardPath}>{dashboardLabel}</Link>
                                <Link className="gov-btn" to="/app">Meetings Home</Link>
                            </div>
                        </>
                    )}

                    {status === 'done' && (
                        <>
                            <div className="gov-banner gov-banner--success" role="status">{message}</div>
                            <div className="gov-actions-row">
                                <Link className="gov-btn gov-btn--primary" to={dashboardPath}>{dashboardLabel}</Link>
                                <Link className="gov-btn" to="/workspace">Plan &amp; Seat Overview</Link>
                                <Link className="gov-btn" to="/app">Meetings Home</Link>
                            </div>
                        </>
                    )}

                    {status === 'unavailable' && (
                        <>
                            <div className="gov-banner gov-banner--error" role="alert">{message}</div>
                            <div className="gov-actions-row">
                                <Link className="gov-btn gov-btn--primary" to={hasSessionToken ? '/workspace' : loginUrl}>
                                    {hasSessionToken ? 'Open Plan & Workspaces' : 'Sign in'}
                                </Link>
                                <Link className="gov-btn" to="/app">Meetings Home</Link>
                            </div>
                        </>
                    )}

                    {status === 'error' && (
                        <>
                            <div className="gov-banner gov-banner--error" role="alert">{message}</div>
                            <div className="gov-actions-row">
                                {token && hasSessionToken && (
                                    <button type="button" className="gov-btn gov-btn--primary" onClick={() => void handleRetryClaim()}>
                                        Retry claim
                                    </button>
                                )}
                                {!hasSessionToken && token && (
                                    <Link className="gov-btn gov-btn--primary" to={signupUrl}>Create account &amp; join</Link>
                                )}
                                <Link className={hasSessionToken ? 'gov-btn' : 'gov-btn'} to={loginUrl}>
                                    {hasSessionToken ? 'Switch account' : 'Sign in with invited email'}
                                </Link>
                                <Link className="gov-btn" to="/app">Home</Link>
                            </div>
                        </>
                    )}
                </section>
            </div>
        </main>
    );
}

export function downloadFile(filename: string, content: string, mimeType: string) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
}

function escapeCsvCell(value: unknown): string {
    const str = String(value ?? '');
    const neutralized = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
    return `"${neutralized.replace(/"/g, '""')}"`;
}

export function downloadCsvReport(filename: string, headers: string[], rows: Array<Array<unknown>>) {
    const lines = [
        headers.map(escapeCsvCell).join(','),
        ...rows.map(row => row.map(escapeCsvCell).join(',')),
    ];
    downloadFile(filename, lines.join('\n'), 'text/csv;charset=utf-8;');
}

export async function authFetchJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = getToken();
    const response = await fetch(`${AUTH_API}${path}`, {
        ...init,
        headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(init.headers || {}),
        },
    });
    if (response.status === 401 && token) {
        clearSession(token);
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(typeof body?.error === 'string' ? body.error : `Request failed (${response.status})`);
    }
    return body as T;
}
