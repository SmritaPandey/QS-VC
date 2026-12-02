import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import ActionContents from '../components/ActionContents';
import AccountWorkspaceFrame from '../components/AccountWorkspaceFrame';
import EnterpriseAnalytics from './EnterpriseAnalytics';
import { AUTH_API, beginSignIn, getToken, refreshSession } from '../lib/session';
import { useEntitlements, workspaceEnvironmentLabels } from '../lib/entitlements';
import { useSession } from '../lib/use-session';
import '../styles/organisation-sso.css';
import '../styles/enterprise-workspace.css';

type DeploymentMode = 'cloud' | 'intranet' | 'hybrid';
type Member = { id: string; email: string; displayName: string; role: 'owner' | 'member'; active: boolean };
type Organisation = {
    organization: { name: string; slug: string; deploymentMode: DeploymentMode; counterpartOrigin?: string | null; seatLimit: number; activeSeats: number };
    role: 'owner' | 'member';
    hasMoreMembers: boolean;
    members: Member[];
    invitations: { id: string; email: string; expiresAt: string }[];
    audit: { id: string; action: string; targetEmail: string; occurredAt: string }[];
};
type Invite = { token: string; expiresAt: string };
type ActivatedAccount = { email: string; tenantSlug: string; requiresAccessTerm?: boolean };

const deployments: Record<DeploymentMode, string> = { cloud: 'Online (Cloud)', intranet: 'Intranet (On-Premises)', hybrid: 'Hybrid' };
const clock = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const prefix = '/api/auth/workspace/enterprise';

async function request<T>(path: string, options: RequestInit = {}, session = getToken()): Promise<T> {
    const response = await fetch(AUTH_API + path, {
        ...options,
        headers: {
            ...(session && { Authorization: `Bearer ${session}` }),
            ...(options.body && { 'Content-Type': 'application/json' }),
        },
        cache: 'no-store',
        signal: options.signal || AbortSignal.timeout(10000),
    });
    const data = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) {
        if (typeof data?.error === 'string') throw new Error(data.error);
        if (response.status === 403) throw new Error('You do not have permission for this workspace.');
        throw new Error('The request could not be completed. Try again.');
    }
    return data as T;
}


function InviteLink({ invite }: { invite: Invite }) {
    const [copied, setCopied] = useState(false);
    const link = new URL('/enterprise/accept', window.location.origin);
    link.hash = new URLSearchParams({ token: invite.token }).toString();
    return <div className="organisation-sso-fields">
        <label className="enterprise-invite-link">One-time invitation link
            <input readOnly value={link.href} onFocus={event => event.currentTarget.select()} />
        </label>
        <p>Share this link privately with the invited person. It expires {clock.format(new Date(invite.expiresAt))}.</p>
        {navigator.clipboard && <button type="button" className="qsvc-action qsvc-action--secondary" onClick={async () => {
            try { await navigator.clipboard.writeText(link.href); setCopied(true); }
            catch { setCopied(false); }
        }}><ActionContents>{copied ? 'Link copied' : 'Copy invitation link'}</ActionContents></button>}
    </div>;
}

function EnterprisePeople({ token }: { token: string }) {
    const sessionAccess = useEntitlements();
    const [data, setData] = useState<Organisation>();
    const [page, setPage] = useState(1);
    const [loadedPage, setLoadedPage] = useState<number>();
    const [refresh, setRefresh] = useState(0);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    const [invite, setInvite] = useState<Invite>();
    const [confirm, setConfirm] = useState<Member>();
    const restoreFocus = useRef<string>();
    function closeConfirmation(member: Member) {
        restoreFocus.current = member.id;
        setConfirm(undefined);
    }

    useEffect(() => {
        const controller = new AbortController();
        request<Organisation>(`${prefix}?page=${page}`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) }, token)
            .then(value => {
                if (controller.signal.aborted) return;
                setData(value); setLoadedPage(page);
            })
            .catch(cause => {
                if (!controller.signal.aborted) setError(cause.message);
            });
        return () => controller.abort();
    }, [token, page, refresh]);

    async function change(path: string, options: RequestInit, success: string) {
        if (busy) return false;
        setBusy(true); setError(''); setNotice('');
        try {
            const result = await request<Invite | null>(prefix + path, options, token);
            if (result?.token) setInvite(result);
            setNotice(success);
            setRefresh(current => current + 1);
            return true;
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not save this change.');
            return false;
        } finally {
            setBusy(false);
        }
    }

    async function inviteMember(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const form = event.currentTarget;
        setInvite(undefined);
        const email = new FormData(form).get('email');
        if (await change('/invitations', { method: 'POST', body: JSON.stringify({ email }) }, 'Invitation created.')) form.reset();
    }

    function reload() {
        setError('');
        setRefresh(value => value + 1);
    }

    if (!data) return <>
        <h1>Enterprise workspace</h1>
        {error ? <><p role="alert">{error}</p><button type="button" className="qsvc-action qsvc-action--secondary" onClick={reload}><ActionContents>Retry</ActionContents></button></> : <p role="status">Loading enterprise workspace…</p>}
    </>;

    const { organization, role } = data;
    const cloud = sessionAccess.environment === 'hosted-online';
    const counterpart = sessionAccess.environment && organization.counterpartOrigin;
    return <>
        <h1>{organization.name}</h1>
        <div className="enterprise-workspace-summary">
            {sessionAccess.environment && <p>Current system · {workspaceEnvironmentLabels[sessionAccess.environment]}</p>}
            <p>{deployments[organization.deploymentMode]} · Enterprise · {role === 'owner' ? 'Owner' : 'Member'}</p>
            <p>{organization.activeSeats} of {organization.seatLimit} seats occupied on this system · Organisation ID {organization.slug}</p>
        </div>
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {counterpart && <section className="account-workspace-panel" aria-labelledby="enterprise-hybrid">
            <h2 id="enterprise-hybrid">Hybrid meeting placement</h2>
            <p>Each environment manages its own accounts, seat allocation, and meeting data. {cloud && 'Connect to your LAN or VPN to access the private workspace.'}</p>
            <ul className="account-workspace-links">
                {sessionAccess.features.includes('meeting_scheduling') && <li><Link to="/schedule">Schedule on {cloud ? 'Cloud' : 'this appliance'}</Link></li>}
                <li><a href={new URL('/enterprise', counterpart).href} rel="noreferrer">Open {cloud ? 'private' : 'Cloud'} workspace</a></li>
            </ul>
        </section>}
        {role === 'owner' && <>
            <EnterpriseAnalytics />
            <section className="organisation-sso-fields account-workspace-panel" aria-labelledby="enterprise-invite">
                <h2 id="enterprise-invite">Invite a member</h2>
                <form className="public-auth-form" onSubmit={inviteMember}>
                    <label>Work email <input required type="email" name="email" maxLength={255} /></label>
                    <button className="qsvc-action" disabled={busy}><ActionContents>Create invitation</ActionContents></button>
                </form>
                {invite && <InviteLink key={invite.token} invite={invite} />}
            </section>
            <section className="organisation-sso-fields account-workspace-panel" aria-labelledby="enterprise-people">
                <h2 id="enterprise-people">People</h2>
                {loadedPage !== page && (error
                    ? <button type="button" className="qsvc-action qsvc-action--secondary" onClick={reload}><ActionContents>Retry people page</ActionContents></button>
                    : <p role="status">Loading page {page}…</p>)}
                {loadedPage === page && <>
                    {!data.members.length && <p>No members on this page.</p>}
                    <ul className="organisation-sso-fields">{data.members.map(member => <li key={member.id}>
                        <p>{member.displayName} · {member.role === 'owner' ? 'Owner' : 'Member'} · {member.active ? 'Active' : 'Inactive'}</p>
                        <p>{member.email}</p>
                        {member.role !== 'owner' && (confirm?.id === member.id ? <div className="organisation-sso-fields">
                            <p>Deactivate {member.displayName}? Their sessions will be revoked and they will lose access to this workspace.</p>
                            <button type="button" className="qsvc-action" disabled={busy} onClick={async () => {
                                if (await change(`/members/${member.id}`, { method: 'PATCH', body: JSON.stringify({ active: false }) }, 'Member deactivated.')) closeConfirmation(member);
                            }}><ActionContents>Confirm deactivation</ActionContents></button>
                            <button type="button" className="qsvc-action qsvc-action--secondary" disabled={busy} autoFocus onClick={() => closeConfirmation(member)}><ActionContents>Cancel</ActionContents></button>
                        </div> : <button type="button" className="qsvc-action qsvc-action--secondary" disabled={busy}
                            aria-label={`${member.active ? 'Deactivate' : 'Restore'} ${member.displayName}`}
                            ref={element => {
                                if (element && restoreFocus.current === member.id) {
                                    element.focus();
                                    restoreFocus.current = undefined;
                                }
                            }}
                            onClick={() => member.active ? setConfirm(member) : void change(`/members/${member.id}`, { method: 'PATCH', body: JSON.stringify({ active: true }) }, 'Member restored.')}>
                            <ActionContents>{member.active ? 'Deactivate' : 'Restore'}</ActionContents>
                        </button>)}
                    </li>)}</ul>
                    {(page > 1 || data.hasMoreMembers) && <div className="enterprise-page-nav">
                        <button type="button" className="qsvc-action qsvc-action--secondary" disabled={busy || page === 1} onClick={() => { setError(''); setPage(page - 1); }}><ActionContents>Previous page</ActionContents></button>
                        <button type="button" className="qsvc-action qsvc-action--secondary" disabled={busy || !data.hasMoreMembers} onClick={() => { setError(''); setPage(page + 1); }}><ActionContents>Next page</ActionContents></button>
                    </div>}
                </>}
            </section>
            <section className="organisation-sso-fields account-workspace-panel" aria-labelledby="enterprise-invitations">
                <h2 id="enterprise-invitations">Pending invitations</h2>
                {!data.invitations.length && <p>No pending invitations.</p>}
                <ul className="organisation-sso-fields">{data.invitations.map(item => <li key={item.id}>
                    <p>{item.email} · Expires {clock.format(new Date(item.expiresAt))}</p>
                    <button type="button" className="qsvc-action qsvc-action--secondary" disabled={busy}
                        aria-label={`Revoke invitation for ${item.email}`}
                        onClick={async () => {
                            if (await change(`/invitations/${item.id}`, { method: 'DELETE' }, 'Invitation revoked.')) setInvite(undefined);
                        }}>
                        <ActionContents>Revoke invitation</ActionContents>
                    </button>
                </li>)}</ul>
            </section>
            <section className="organisation-sso-fields account-workspace-panel" aria-labelledby="enterprise-audit">
                <h2 id="enterprise-audit">Recent activity</h2>
                {!data.audit.length && <p>No activity recorded.</p>}
                <ul>{data.audit.map(item => <li key={item.id}>
                    {item.action.replace(/_/g, ' ')}{item.targetEmail && ` · ${item.targetEmail}`} · <time dateTime={item.occurredAt}>{clock.format(new Date(item.occurredAt))}</time>
                </li>)}</ul>
            </section>
        </>}
    </>;
}

export function EnterpriseWorkspace() {
    const session = useSession();
    const token = session.status === 'authenticated' ? getToken() : '';
    return <AccountWorkspaceFrame>
        {token ? <EnterprisePeople key={token} token={token} /> : <>
            <h1>Enterprise workspace</h1>
            {session.status === 'checking' ? <p role="status">Checking your account…</p> : session.status === 'unavailable'
                ? <button type="button" className="qsvc-action" onClick={() => void refreshSession()}><ActionContents>Retry account check</ActionContents></button>
                : <Link to="/login?next=%2Fenterprise">Sign in to your workspace</Link>}
        </>}
    </AccountWorkspaceFrame>;
}

export function EnterpriseProvisioning({ local = false }: { local?: boolean }) {
    const initialMode = local ? 'intranet' : 'cloud';
    const [mode, setMode] = useState<DeploymentMode>(initialMode);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [invite, setInvite] = useState<Invite>();
    const [notice, setNotice] = useState('');
    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy) return;
        const form = event.currentTarget;
        const fields = new FormData(form);
        setBusy(true); setError(''); setInvite(undefined); setNotice('');
        try {
            const value = await request<Invite>(prefix + '/tenants', {
                method: 'POST', body: JSON.stringify({
                    name: fields.get('name'), slug: fields.get('slug'), ownerEmail: fields.get('ownerEmail'),
                    deploymentMode: mode, seatLimit: Number(fields.get('seatLimit')),
                    ...(mode === 'hybrid' && { counterpartOrigin: fields.get('counterpartOrigin') }),
                }),
            });
            setInvite(value);
            setMode(initialMode);
            setNotice('Enterprise created. Share the invitation with the first owner.');
            form.reset();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not create the enterprise.');
        } finally { setBusy(false); }
    }
    async function replaceOwnerInvite(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy) return;
        const slug = String(new FormData(event.currentTarget).get('slug'));
        setBusy(true); setError(''); setInvite(undefined); setNotice('');
        try {
            const value = await request<Invite>(`${prefix}/tenants/${encodeURIComponent(slug)}/owner-invitation`, { method: 'POST' });
            setInvite(value);
            setNotice('Replacement invitation created. Share the new link with the first owner.');
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not replace the invitation.');
        } finally { setBusy(false); }
    }
    async function updateHybridAddress(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy) return;
        const fields = new FormData(event.currentTarget);
        const slug = encodeURIComponent(String(fields.get('slug')));
        setBusy(true); setError(''); setInvite(undefined); setNotice('');
        try {
            await request(`${prefix}/tenants/${slug}/counterpart`, {
                method: 'PATCH', body: JSON.stringify({ counterpartOrigin: fields.get('counterpartOrigin') }),
            });
            setNotice('Hybrid workspace address updated.');
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not update the Hybrid workspace address.');
        } finally { setBusy(false); }
    }
    return <section className="admin-deployment-panel organisation-sso enterprise-workspace" aria-labelledby="enterprise-provisioning">
        <h2 id="enterprise-provisioning">Create an enterprise</h2>
        {error && <p role="alert">{error}</p>}
        <form className="public-auth-form" onSubmit={submit}>
            <label>Organisation name <input name="name" required maxLength={255} /></label>
            <label>Organisation ID <input name="slug" required pattern="[a-z0-9]+(-[a-z0-9]+)*" maxLength={80} aria-describedby="enterprise-slug-help" /></label>
            <p id="enterprise-slug-help">Use lowercase letters, numbers, and single hyphens. The ID is used when signing in.</p>
            <label>First owner email <input name="ownerEmail" type="email" required maxLength={255} /></label>
            <label>Deployment mode <select value={mode} onChange={event => setMode(event.target.value as DeploymentMode)}>
                <option value={initialMode}>{deployments[initialMode]}</option>
                <option value="hybrid">Hybrid</option>
            </select></label>
            {mode === 'hybrid' && <>
                <label>{local ? 'Cloud' : 'Private appliance'} HTTPS address
                    <input name="counterpartOrigin" type="url" placeholder={local ? 'https://vc.example.com' : 'https://vc.example.internal'} required maxLength={255} />
                </label>
                <p>Create the same organisation on both systems and enter the other system’s address on each. Access and data stay on their respective systems.</p>
            </>}
            <label>Seat limit on this system <input name="seatLimit" type="number" required min={1} max={100000} defaultValue={25} /></label>
            <button className="qsvc-action" disabled={busy}><ActionContents>{busy ? 'Creating enterprise…' : 'Create enterprise'}</ActionContents></button>
        </form>
        <form className="public-auth-form" onSubmit={replaceOwnerInvite}>
            <h3>Replace a first-owner invitation</h3>
            <p>Use this if the owner has yet to activate their account and the original link was lost or expired.</p>
            <label>Organisation ID <input name="slug" required pattern="[a-z0-9]+(-[a-z0-9]+)*" maxLength={80} /></label>
            <button className="qsvc-action qsvc-action--secondary" disabled={busy}><ActionContents>Replace invitation</ActionContents></button>
        </form>
        <form className="public-auth-form" onSubmit={updateHybridAddress}>
            <h3>Update a Hybrid workspace address</h3>
            <label>Organisation ID <input name="slug" required pattern="[a-z0-9]+(-[a-z0-9]+)*" maxLength={80} /></label>
            <label>Other system’s HTTPS address <input name="counterpartOrigin" type="url" required maxLength={255} /></label>
            <button className="qsvc-action qsvc-action--secondary" disabled={busy}><ActionContents>Save address</ActionContents></button>
        </form>
        {notice && <p role="status">{notice}</p>}
        {invite && <InviteLink key={invite.token} invite={invite} />}
    </section>;
}

export function EnterpriseEnrollment() {
    const [token, setToken] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('token') || '');
    const [account, setAccount] = useState<ActivatedAccount>();
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const navigate = useNavigate();
    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy) return;
        const fields = new FormData(event.currentTarget);
        const password = String(fields.get('password'));
        if (new TextEncoder().encode(password).length > 72) {
            setError('Choose a password that uses 72 UTF-8 bytes or fewer.');
            return;
        }
        const completeSignIn = beginSignIn();
        setBusy(true); setError('');
        try {
            const activation = account ?? await request<ActivatedAccount>(prefix + '/accept', {
                method: 'POST', body: JSON.stringify({ token, displayName: fields.get('displayName'), password }),
            }, '');
            if (!account) {
                setAccount(activation);
                setToken('');
                window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
            }
            if (activation.requiresAccessTerm) return;
            const result = await request<{ token: string }>('/api/auth/login', {
                method: 'POST', body: JSON.stringify({ email: activation.email, tenantSlug: activation.tenantSlug, password }),
            }, '');
            if (typeof result?.token !== 'string' || !result.token) throw new Error('Sign-in is temporarily unavailable.');
            if (completeSignIn(result.token)) navigate('/enterprise', { replace: true });
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not activate this invitation.');
        } finally { setBusy(false); }
    }
    return <AccountWorkspaceFrame>
        <h1>Accept enterprise invitation</h1>
        {error && <p role="alert">{error}</p>}
        {account && <p role="status">Account created for {account.email} in {account.tenantSlug}. {account.requiresAccessTerm ? 'Ask your appliance administrator to assign your enterprise access term before signing in.' : 'Use the password you just created to sign in.'} <Link to={`/login?tenant=${encodeURIComponent(account.tenantSlug)}&next=%2Fenterprise`}>Open sign-in page</Link>.</p>}
        {!account?.requiresAccessTerm && ((token || account) ? <form className="public-auth-form" onSubmit={submit}>
            {!account && <label>Display name <input name="displayName" autoComplete="name" required maxLength={100} /></label>}
            <label>Password <input name="password" type="password" autoComplete={account ? 'current-password' : 'new-password'} required minLength={8} maxLength={72} /></label>
            <button className="qsvc-action" disabled={busy}><ActionContents>{busy ? 'Please wait…' : account ? 'Sign in' : 'Create account and sign in'}</ActionContents></button>
        </form> : <p>Open the complete invitation link from your organisation owner.</p>)}
    </AccountWorkspaceFrame>;
}
