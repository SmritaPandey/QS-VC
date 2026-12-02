import { Link } from 'react-router-dom';
import AccountWorkspaceFrame from '../components/AccountWorkspaceFrame';
import { useEntitlements, workspaceEnvironmentLabels } from '../lib/entitlements';
import RECORDING_STORAGE_GIB from '../../../../shared/recording-storage-gib.json';
import { useSession } from '../lib/use-session';
import '../styles/organisation-sso.css';

const planStatuses: Record<string, string> = {
    paid_active: 'Active',
    paid_expired: 'Subscription expired',
    trial_active: 'Trial active',
    trial_expired: 'Trial ended',
    enterprise_approved: 'Approved',
    enterprise_pending: 'Pending approval',
    enterprise_rejected: 'Access declined',
};
const featureLabels: Record<string, string> = {
    meeting_scheduling: 'Meeting scheduling',
    ai_captions: 'AI captions',
    background_effects: 'Background effects',
    ai_noise_suppression: 'AI noise suppression',
    cloud_recording: 'Server recording',
};

export default function PlanWorkspace() {
    const session = useSession();
    const access = useEntitlements();
    const environment = access.environment && workspaceEnvironmentLabels[access.environment];
    const cloud = access.environment === 'hosted-online';
    const title = access.environment === 'onprem-online' ? 'On-premises online workspace'
        : access.environment === 'onprem-intranet' ? 'On-premises intranet workspace'
            : access.plan === 'business' && access.status === 'paid_active' ? 'Business workspace' : 'Your workspace';
    const enterprise = access.plan === 'enterprise' && access.status === 'enterprise_approved';
    const storagePlan = access.isPlatformAdmin ? 'enterprise' : access.plan.replace(/_trial$/, '');
    const recordingGiB = access.features.includes('cloud_recording') && storagePlan in RECORDING_STORAGE_GIB
        ? RECORDING_STORAGE_GIB[storagePlan as keyof typeof RECORDING_STORAGE_GIB] : null;
    const plan = access.plan === 'guest' ? 'Free' : access.plan.replace('_trial', ' trial').replace(/^./, first => first.toUpperCase());
    return <AccountWorkspaceFrame>
        <h1>{title}</h1>
        {session.status === 'anonymous' && <Link to="/login?next=%2Fworkspace">Sign in to view your workspace</Link>}
        {(session.status === 'checking' || (session.status === 'authenticated' && access.loading)) && <p role="status">Checking your workspace…</p>}
        {(session.status === 'unavailable' || (session.status === 'authenticated' && !access.loading && (!access.verified || !environment))) &&
            <p role="alert">Workspace access is unavailable. <button type="button" onClick={() => window.location.reload()}>Try again</button></p>}
        {session.status === 'authenticated' && access.verified && !access.loading && environment && <>
            <dl className="account-workspace-facts">
                <div><dt>Current system</dt><dd>{environment}</dd></div>
                <div><dt>Account plan</dt><dd>{plan}</dd></div>
                <div><dt>Plan status</dt><dd>{planStatuses[access.status] ?? 'Unavailable'}</dd></div>
                {recordingGiB !== null && <div><dt>Recording storage allowance</dt><dd>{recordingGiB} GiB</dd></div>}
                {access.privateConversationLimitSeconds !== undefined && <div><dt>Private conversation limit</dt>
                    <dd>{access.privateConversationLimitSeconds === null ? 'Unlimited' : `${access.privateConversationLimitSeconds / 60} minutes`}</dd></div>}
            </dl>
            <section className="account-workspace-panel" aria-labelledby="workspace-capabilities">
                <h2 id="workspace-capabilities">Meeting capabilities</h2>
                <ul className="account-capabilities">{Object.entries(featureLabels).map(([key, label]) => <li key={key}>
                    <span>{label}</span><span data-included={access.features.includes(key)}>{access.features.includes(key) ? 'Included' : 'Unavailable'}</span>
                </li>)}</ul>
            </section>
            <section className="account-workspace-panel" aria-labelledby="workspace-tools">
                <h2 id="workspace-tools">Workspace tools</h2>
                <ul className="account-workspace-links">
                    <li><Link to="/app">Your meetings</Link></li>
                    {access.features.includes('meeting_scheduling') && <li><Link to="/schedule">Schedule a meeting</Link></li>}
                    {access.meetingDelegation && <li><Link to="/organisation/meeting-admins">Manage meeting delegates</Link></li>}
                    {access.enterpriseWorkspace && <li><Link to="/enterprise">Enterprise dashboard</Link></li>}
                    {cloud && !enterprise && !access.isPlatformAdmin && <li><Link to="/pricing">Compare plans</Link></li>}
                </ul>
            </section>
        </>}
    </AccountWorkspaceFrame>;
}
