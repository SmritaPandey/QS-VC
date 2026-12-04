import { sessionMeetingRows } from '../lib/session-schedule';
import { meetingJoinPath } from '../lib/meeting-join-path';
import CancelScheduledMeeting from './CancelScheduledMeeting';
import AdminDashboardLink from './AdminDashboardLink';
import { useSession } from '../lib/use-session';
import ThemeSelect from './ThemeSelect';
import ActionContents from './ActionContents';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import BrandLogo from './BrandLogo';
import { clearSession, getToken, refreshSession } from '../lib/session';
import '../styles/workspace.css';
import '../styles/meeting-home.css';
import { hasFeature, useEntitlements } from '../lib/entitlements';
import { CrownBadge, TrialChip } from './PlanAccess';
import useScrollReveal from '../lib/scroll-reveal';
import HostedMeetings from './HostedMeetings';
import MeetingSetupDialog, { type MeetingSetup } from './MeetingSetupDialog';
import PendingInvitations from './PendingInvitations';
import AnimatedNumber from './AnimatedNumber';

const API = import.meta.env.VITE_MEETING_URL || import.meta.env.VITE_API_URL || '';
const ON_PREM = import.meta.env.VITE_DEPLOYMENT === 'onprem';
const workspaceFeatures = [
    { feature: 'meeting_scheduling', label: 'Webinar registration', icon: 'calendar_today' },
    { feature: 'cloud_recording', label: 'Cloud recording', icon: 'cloud_upload' },
    { feature: 'ai_captions', label: 'AI captions', icon: 'closed_caption' },
    { feature: 'background_effects', label: 'Background effects', icon: 'blur_on' },
    { feature: 'ai_noise_suppression', label: 'AI noise suppression', icon: 'graphic_eq' },
];
type Meeting = { id: string; meetingCode: string; title: string; status: string; scheduledStart?: string; createdAt: string; isHost?: boolean; canCancel?: boolean; canEnd?: boolean; previewPath?: string };
type View = 'day' | 'hosted' | 'invitations';
const VIEW_KEY = 'qsvc:workspace-view';
function savedView(): View { try { const v = localStorage.getItem(VIEW_KEY); return (v === 'hosted' || v === 'invitations') ? v : 'day'; } catch { return 'day'; } }
type Props = { creating: boolean; signingOut: boolean; sessionError: string; onCreate: (setup: MeetingSetup) => void | Promise<void>; onSignOut: () => void; onExpired: () => void };
function dateKey(date: Date) { return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`; }
function moveDay(date: Date, amount: number) { const next = new Date(date); next.setDate(next.getDate()+amount); return next; }

export default function SignedInWorkspace({ creating, signingOut, sessionError, onCreate, onSignOut, onExpired }: Props) {
    const navigate = useNavigate();
    const [selected, setSelected] = useState(() => new Date(new Date().setHours(0,0,0,0)));
    const session = useSession();
    const profile = session.profile;
    const entitlements = useEntitlements();
    const isAdmin = entitlements.isPlatformAdmin || profile?.role === 'admin';
    const planKey = entitlements.plan.replace(/_trial$/, '');
    const freeMember = entitlements.verified && entitlements.plan === 'guest' && !isAdmin;
    const planName = planKey === 'guest' ? 'Free member' : planKey === 'enterprise' ? 'Quantum-Premise' : planKey.charAt(0).toUpperCase() + planKey.slice(1);
    const trialActive = !isAdmin && entitlements.verified && entitlements.status === 'trial_active';
    const planReady = entitlements.isPlatformAdmin || (entitlements.verified && !entitlements.loading);
    const canSchedule = planReady && hasFeature(entitlements, 'meeting_scheduling');
    const canManagePlan = !ON_PREM && planReady && !isAdmin && planKey !== 'enterprise';
    const canDelegate = entitlements.verified && entitlements.meetingDelegation === true;
    const canComparePlans = canManagePlan && !canSchedule;
    const planStatus = isAdmin ? 'Administrator' : entitlements.loading ? 'Checking plan…'
        : !entitlements.verified ? 'Plan unavailable'
            : entitlements.status === 'trial_expired' ? `${planName} trial ended`
                : entitlements.status === 'paid_expired' ? `${planName} expired`
                    : entitlements.status === 'enterprise_pending' ? 'Quantum-Premise pending'
                        : entitlements.status === 'enterprise_rejected' ? 'Quantum-Premise not approved' : planName;
    const [organisationView, setOrganisationView] = useState(false);
    const [meetings, setMeetings] = useState<Meeting[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [join, setJoin] = useState('');
    const [joinError, setJoinError] = useState('');
    const [setupAction, setSetupAction] = useState<'link' | 'start' | null>(null);
    const [refresh, setRefresh] = useState(0);
    const [more, setMore] = useState(false);
    const [offset, setOffset] = useState(0);
    const [view, setViewState] = useState<View>(savedView);
    const [pendingInviteCount, setPendingInviteCount] = useState(0);
    const setView = (next: View) => { setViewState(next); try { localStorage.setItem(VIEW_KEY, next); } catch { /* per-viewer convenience only */ } };
    const profileError = session.status === 'unavailable';

    useEffect(() => {
        const token = getToken();
        if (!token) return;
        fetch(`${API}/api/notifications`, { headers: { Authorization: `Bearer ${token}` } })
            .then(res => res.json())
            .then(data => {
                if (Array.isArray(data.pendingInvitations)) {
                    setPendingInviteCount(data.pendingInvitations.length);
                }
            })
            .catch(() => {});
    }, [refresh]);
    const root = useRef<HTMLDivElement>(null);
    useScrollReveal(root);
    const selectedKey = dateKey(selected);
    useEffect(() => {
        window.scrollTo({top:0, left:0});
        const close = (event: PointerEvent) => {
            root.current?.querySelectorAll<HTMLDetailsElement>('.workspace-header details[open], .workspace-new[open]').forEach(detail => { if (!detail.contains(event.target as Node)) detail.open = false; });
        };
        document.addEventListener('pointerdown', close);
        return () => document.removeEventListener('pointerdown', close);
    }, []);
    useEffect(() => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);
        let active = true;
        setLoading(true); setError('');
        const day = new Date(selected); day.setHours(0,0,0,0);
        const query = new URLSearchParams({ start: day.toISOString(), end: moveDay(day,1).toISOString(), limit:'50', offset:String(offset) });
        const token = getToken();
        fetch(`${API}/api/meetings?${query}`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
            .then(async response => {
                if (!active || getToken() !== token) return;
                if (response.status === 401) { if (clearSession(token)) onExpired(); return; }
                if (!response.ok) throw new Error();
                const value = await response.json();
                if (!Array.isArray(value.meetings)) throw new Error();
                if (!active || getToken() !== token) return;
                setOrganisationView(value.visibility === 'organisation');
                const items = value.meetings.filter((m: Meeting) => typeof m.id === 'string' && typeof m.meetingCode === 'string');
                setMeetings(old => offset ? [...old, ...items.filter((m: Meeting) => !old.some(item => item.id === m.id))] : items);
                setMore(value.meetings.length === 50);
            }).catch(() => { if (active) setError('We couldn’t load your meetings. Try again.'); })
            .finally(() => { clearTimeout(timeout); if (active) setLoading(false); });
        return () => { active = false; clearTimeout(timeout); controller.abort(); };
    }, [selectedKey, offset, refresh, onExpired]);
    const selectDay = (day: Date) => { if (dateKey(day) === selectedKey) return; setSelected(day); setOffset(0); setMeetings([]); };
    const dayMeetings: Meeting[] = [...meetings, ...sessionMeetingRows(profile?.id).filter(meeting =>
        dateKey(new Date(meeting.scheduledStart)) === selectedKey)]
        .sort((a, b) => (a.scheduledStart || a.createdAt).localeCompare(b.scheduledStart || b.createdAt));
    const monday = moveDay(selected, -(selected.getDay()+6)%7);
    const newAction = (action: () => void) => {
        const detail = root.current?.querySelector<HTMLDetailsElement>('.workspace-new');
        if (detail) { detail.open = false; detail.querySelector<HTMLElement>('summary')?.focus(); }
        action();
    };
    const joinMeeting = (event: React.FormEvent) => {
        event.preventDefault(); setJoinError('');
        const target = meetingJoinPath(join, window.location.origin);
        if (!target) { setJoinError('Enter a meeting code or the full invitation link from this website.'); return; }
        navigate(target);
    };
    return <div className="workspace-shell meeting-home account-workspace" ref={root} onKeyDown={event => {
        if (event.key === 'Escape') root.current?.querySelectorAll<HTMLDetailsElement>('.workspace-header details[open], .workspace-new[open]').forEach(detail => { detail.open = false; detail.querySelector<HTMLElement>('summary')?.focus(); });
    }}>
        <header className="workspace-header">
            <a className="public-skip" href="#main-content">Skip to content</a>
            <Link className="workspace-brand" to="/app" aria-label="QS-VC meetings"><BrandLogo /></Link>
            <nav className="workspace-navigation" aria-label="Workspace"><Link to="/app" aria-current="page">Meetings</Link><Link to="/schedule">Schedule</Link>{canSchedule && <Link to="/schedule?meetingKind=town_hall">Town halls</Link>}{canSchedule && <Link to="/webinars">Webinars</Link>}<AdminDashboardLink /></nav>
            <div className="meeting-home-membership">
                <div className="meeting-home-plan" role="status">
                    {trialActive ? <TrialChip /> : <>
                        {entitlements.verified && !isAdmin && ['paid_active', 'enterprise_approved'].includes(entitlements.status) && <CrownBadge plan={entitlements.plan} />}
                        <span>{planStatus}</span>
                        {!isAdmin && !entitlements.loading && !entitlements.verified && <button className="meeting-home-plan-retry" type="button" onClick={() => window.dispatchEvent(new Event('qsvc:entitlements-refresh'))}>Retry</button>}
                    </>}
                </div>
                {ON_PREM ? <a className="meeting-home-plan-link" href="#workspace-plan-access">Plan access</a> :
                    canManagePlan && <Link className="meeting-home-plan-link" to="/pricing">{freeMember && !entitlements.trialUsed ? 'Choose a trial plan' : 'Manage plan'}</Link>}
            </div>
            <details className="workspace-account">
                <summary aria-label="Your account"><span className="workspace-account-initial" aria-hidden="true">{profile?.displayName.trim().charAt(0).toUpperCase() || 'Q'}</span></summary>
                <div className="workspace-dropdown"><ThemeSelect /><p>{profile?.displayName || (profileError ? 'Account unavailable' : 'Loading account…')}</p>{profile && <span>{profile.email}</span>}{profileError && <button className="qsvc-action qsvc-action--secondary" onClick={() => void refreshSession()}><ActionContents>Retry account</ActionContents></button>}<AdminDashboardLink /><Link to="/workspace">Plan and system access</Link>{entitlements.enterpriseWorkspace && <Link to="/enterprise">Enterprise dashboard</Link>}{entitlements.businessWorkspace && <Link to="/business">Business team dashboard</Link>}<Link to="/recordings">My recordings</Link>{canDelegate && <Link to="/organisation/meeting-admins">Meeting admins</Link>}<Link to="/organisation/sso">Sign-in settings</Link><Link to="/">Visit website<span className="mi" aria-hidden="true">north_east</span></Link><button disabled={signingOut} onClick={onSignOut}>{signingOut ? 'Signing out…' : 'Sign out'}<span className="mi" aria-hidden="true">logout</span></button></div>
            </details>
        </header>
        {sessionError && <p role="alert" className="workspace-alert">{sessionError}</p>}
        <main id="main-content" className="workspace-body">
            {entitlements.verified && (entitlements.pendingWorkspaceInvitations?.length ?? 0) > 0 && (
                <section className="workspace-invite-callout" aria-label="Pending workspace invitation" style={{ marginBottom: '12px', padding: '12px 16px', borderRadius: '12px', border: '1px solid var(--border-accent, rgba(16,185,129,0.35))', background: 'var(--surface-elevated, rgba(16,185,129,0.08))', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
                    <div>
                        <strong>
                            Workspace invitation waiting: {entitlements.pendingWorkspaceInvitations![0].workspaceName}
                        </strong>
                        <p style={{ margin: '2px 0 0', fontSize: '0.9rem', opacity: 0.85 }}>
                            {entitlements.pendingWorkspaceInvitations![0].kind === 'enterprise' ? 'Enterprise Control Console' : 'Business Team Dashboard'} · Role: {entitlements.pendingWorkspaceInvitations![0].role}
                        </p>
                    </div>
                    <Link
                        className="qsvc-action"
                        to={entitlements.pendingWorkspaceInvitations![0].kind === 'enterprise' ? '/enterprise' : '/business'}
                    >
                        <ActionContents>Review & Claim</ActionContents>
                    </Link>
                </section>
            )}
            <div className="account-workspace-tools">
            <section className="workspace-start" aria-label="Start or join a meeting">
                <p className="workspace-welcome">{profile ? `Welcome back, ${profile.displayName}.` : 'Welcome to QS-VC.'}</p>
                <h1>Your next meeting starts here.</h1>
                <p className="workspace-start-copy">Bring everyone together. Start a meeting or join with an invitation.</p>
                <div className="meeting-home-start-actions">
            <details className="workspace-new">
                <summary className="qsvc-action" aria-busy={creating}><ActionContents><span className="mi" aria-hidden="true">video_call</span>{creating ? 'Creating…' : 'New meeting'}<span className="mi workspace-new-caret" aria-hidden="true">expand_more</span></ActionContents></summary>
                <div className="workspace-dropdown"><button disabled={creating} onClick={() => newAction(() => setSetupAction('link'))}><span className="mi" aria-hidden="true">link</span>Create a link</button><button disabled={creating} onClick={() => newAction(() => setSetupAction('start'))}><span className="mi" aria-hidden="true">videocam</span>Start now</button><button onClick={() => newAction(() => navigate('/schedule'))}><span className="mi" aria-hidden="true">calendar_today</span>Schedule a meeting</button></div>
            </details>
                <div className="workspace-join-section"><p>Have an invitation?</p>
            <form className="workspace-join" onSubmit={joinMeeting}>
                <span className="mi" aria-hidden="true">keyboard</span>
                <label className="workspace-sr" htmlFor="workspace-code">Meeting code or link</label>
                <input id="workspace-code" value={join} onChange={event => setJoin(event.target.value)} placeholder="Enter a code or link" aria-invalid={Boolean(joinError)} aria-describedby={joinError ? 'workspace-join-error' : undefined} />
                <button type="submit" disabled={!join.trim()} className="qsvc-action"><ActionContents>Join</ActionContents></button>
            </form>
                    {joinError && <p role="alert" id="workspace-join-error" className="meeting-home-join-error">{joinError}</p>}
                </div>
                </div>
                <div className="workspace-preflight"><span className="mi" aria-hidden="true">tune</span><p>Check your camera, microphone and language before joining.</p></div>
            </section>
            <section className="account-workspace-access" id="workspace-plan-access" aria-labelledby="workspace-plan-title">
                <h2 id="workspace-plan-title">Plan access</h2>
                {!planReady ? <p>{entitlements.loading ? 'Checking which features are available…' : 'Feature availability will appear once your plan can be verified.'}</p> :
                    <dl>{workspaceFeatures.map(({ feature, label, icon }) => {
                        const included = hasFeature(entitlements, feature);
                        const minimum = entitlements.featureMinimumPlans[feature];
                        return <div key={feature}><dt><span className="mi" aria-hidden="true">{icon}</span>{label}</dt>
                            <dd data-included={Boolean(included)}>{included ? 'Included' : minimum ? `Requires active ${minimum.charAt(0).toUpperCase() + minimum.slice(1)} access` : 'Not included'}</dd></div>;
                    })}</dl>}
                {ON_PREM ? <p>Your organisation manages access for this workspace.</p> :
                    canComparePlans && <Link className="account-workspace-link" to="/pricing">Compare plans<span className="mi" aria-hidden="true">arrow_forward</span></Link>}
            </section>
            </div>
            <section className="workspace-main" aria-label="Your meetings" tabIndex={0}>
                <div className="workspace-agenda-intro"><span className="meeting-home-section-label">Your meetings</span><p>Make time for what’s next.</p></div>
                <div className="workspace-views" role="tablist" aria-label="Which meetings to show" onKeyDown={event => {
                    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
                    const index = tabs.indexOf(document.activeElement as HTMLButtonElement);
                    if (index < 0) return;
                    event.preventDefault();
                    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
                        : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
                    tabs[next].focus();
                    tabs[next].click();
                }}>
                    <button type="button" role="tab" id="tab-day" aria-selected={view === 'day'} tabIndex={view === 'day' ? 0 : -1} aria-controls="workspace-view-panel" onClick={() => setView('day')}><span className="mi mi-sm" aria-hidden="true">calendar_today</span>By day</button>
                    <button type="button" role="tab" id="tab-hosted" aria-selected={view === 'hosted'} tabIndex={view === 'hosted' ? 0 : -1} aria-controls="workspace-view-panel" onClick={() => setView('hosted')}><span className="mi mi-sm" aria-hidden="true">shield_person</span>I host</button>
                    <button type="button" role="tab" id="tab-invitations" aria-selected={view === 'invitations'} tabIndex={view === 'invitations' ? 0 : -1} aria-controls="workspace-view-panel" onClick={() => setView('invitations')}>
                        <span className="mi mi-sm" aria-hidden="true">mail</span>Invitations
                        {pendingInviteCount > 0 && <span className="workspace-badge"><AnimatedNumber value={pendingInviteCount} /></span>}
                    </button>
                </div>
                {view === 'invitations' ? (
                    <section id="workspace-view-panel" role="tabpanel" aria-labelledby="tab-invitations" className="workspace-schedule">
                        <div className="workspace-day-heading">
                            <div>
                                <h2>Invitations and updates</h2>
                                <p>Respond to invitations and view in-app notices.</p>
                            </div>
                        </div>
                        <PendingInvitations onCountChange={setPendingInviteCount} onExpired={onExpired} />
                    </section>
                ) : view === 'hosted' ? <section id="workspace-view-panel" role="tabpanel" aria-labelledby="tab-hosted" className="workspace-schedule"><div className="workspace-day-heading"><div><h2>Meetings I host</h2><p>Start, share or review the meetings you created.</p></div></div><HostedMeetings onExpired={onExpired} accountId={profile?.id} /></section> : <div id="workspace-view-panel" role="tabpanel" aria-labelledby="tab-day">
                <div className="workspace-day-heading"><div><h2>{selected.toLocaleDateString(undefined,{weekday:'long',month:'long',day:'numeric'})}</h2><p>{organisationView ? 'Meetings in your organisation' : 'Meetings you host, manage, joined or were invited to'}</p></div><div className="workspace-date-actions"><button onClick={() => selectDay(new Date(new Date().setHours(0,0,0,0)))}>Today</button><label className="workspace-date-picker"><span className="workspace-sr">Choose a date</span><input type="date" value={selectedKey} onChange={event => { const parts = event.target.value.split('-').map(Number); if (parts.length === 3 && parts.every(Boolean)) selectDay(new Date(parts[0],parts[1]-1,parts[2])); }} /></label></div></div>
                <div className="workspace-week" aria-label="Choose meeting day"><button className="workspace-week-arrow" aria-label="Previous week" onClick={() => selectDay(moveDay(selected,-7))}><span className="mi" aria-hidden="true">chevron_left</span></button><div className="workspace-days">{Array.from({length:7},(_,index) => { const day = moveDay(monday,index); return <button key={dateKey(day)} aria-label={day.toLocaleDateString(undefined,{weekday:'long',year:'numeric',month:'long',day:'numeric'})} aria-pressed={dateKey(day) === selectedKey} onClick={() => selectDay(day)}><span>{day.toLocaleDateString(undefined,{weekday:'short'})}</span><span>{day.getDate()}</span><i aria-hidden="true" data-today={dateKey(day) === dateKey(new Date())} /></button>; })}</div><button className="workspace-week-arrow" aria-label="Next week" onClick={() => selectDay(moveDay(selected,7))}><span className="mi" aria-hidden="true">chevron_right</span></button></div>
                <section className="workspace-schedule" aria-label="Meetings for the selected date" aria-busy={loading}>
                    {loading && !offset ? <div className="workspace-state" role="status"><span className="mi" aria-hidden="true">calendar_month</span><h2>Loading meetings…</h2><p>Your schedule will appear here.</p></div> : error ? <div className="workspace-state" role="alert"><span className="mi" aria-hidden="true">cloud_off</span><h2>Meetings aren’t available right now</h2><p>{error}</p><button className="qsvc-action qsvc-action--secondary" onClick={() => setRefresh(value => value+1)}><ActionContents>Try again</ActionContents></button></div> : !dayMeetings.length ? <div className="workspace-state"><div className="workspace-empty-calendar" aria-hidden="true"><span className="mi">event_available</span><i /></div><h2>No meetings on this day</h2><p>Set aside time for your next conversation.</p><Link className="qsvc-action" to="/schedule"><ActionContents><span className="mi" aria-hidden="true">add</span>Schedule a meeting</ActionContents></Link></div> : <><div className="workspace-list" key={selectedKey}>{dayMeetings.map(meeting => <article className="workspace-meeting-row" data-status={meeting.status} key={meeting.id}><time dateTime={meeting.scheduledStart || meeting.createdAt}>{new Date(meeting.scheduledStart || meeting.createdAt).toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'})}</time><div><h2>{meeting.title || 'Untitled meeting'}</h2><p><span className="workspace-code">{meeting.meetingCode}</span><span className="workspace-status">{meeting.status === 'active' ? 'In progress' : meeting.status === 'ended' ? 'Ended' : meeting.status === 'cancelled' ? 'Cancelled' : meeting.status === 'expired' ? 'Invitation expired' : 'Scheduled'}</span>{meeting.isHost && <span className="workspace-host-badge"><span className="mi" aria-hidden="true">shield_person</span>You host</span>}</p></div><div className="workspace-row-actions">{meeting.isHost && !meeting.previewPath && <Link className="workspace-row-join workspace-row-secondary" to={`/recordings/${encodeURIComponent(meeting.meetingCode)}`}>Recordings</Link>}{!meeting.previewPath && (meeting.status === 'active' ? (meeting.canEnd ?? meeting.isHost) : meeting.status === 'waiting' && (meeting.scheduledStart ? meeting.canCancel : (meeting.canEnd ?? meeting.isHost))) && <CancelScheduledMeeting
                    id={meeting.id} title={meeting.title || meeting.meetingCode} meetingCode={meeting.meetingCode}
                    instant={!meeting.scheduledStart} active={meeting.status === 'active'} onExpired={onExpired}
                    onCancelled={() => setMeetings(items => items.map(item => item.id === meeting.id ? { ...item, status: meeting.status === 'active' ? 'ended' : 'cancelled' } : item))} />}
                    {meeting.status !== 'ended' && meeting.status !== 'cancelled' && meeting.status !== 'expired' && <Link className="workspace-row-join qsvc-action" state={meeting.previewPath ? { title: meeting.title } : undefined} to={meeting.previewPath || `/meeting/${encodeURIComponent(meeting.meetingCode)}/preview`}><ActionContents>Join</ActionContents></Link>}</div></article>)}</div>{more && <button className="workspace-load-more qsvc-action qsvc-action--secondary" disabled={loading} onClick={() => setOffset(value => value+50)}><ActionContents>{loading ? 'Loading…' : 'Load more meetings'}</ActionContents></button>}</>}
                </section>
                </div>}
            </section>
        </main>
        {setupAction && <MeetingSetupDialog action={setupAction} creating={creating} onClose={() => setSetupAction(null)} onCreate={onCreate} />}
    </div>;
}
