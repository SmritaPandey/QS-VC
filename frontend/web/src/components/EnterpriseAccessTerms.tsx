import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AUTH_API, clearSession, getToken } from '../lib/session';

type Customer = {
    id: string;
    email: string;
    display_name: string;
    workspace_url: string | null;
    expires_at: string | null;
};

class AccessRequestError extends Error {}

const endpoint = `${AUTH_API}/api/auth/enterprise/terms`;

export default function EnterpriseAccessTerms({
    canIssueLicense = true,
    prefillEmail = '',
    prefillSignal = 0,
}: {
    canIssueLicense?: boolean;
    prefillEmail?: string;
    prefillSignal?: number;
}) {
    const [customer, setCustomer] = useState<Customer | null>(null);
    const [emailInput, setEmailInput] = useState('');
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const detailsRef = useRef<HTMLDetailsElement | null>(null);
    const emailInputRef = useRef<HTMLInputElement | null>(null);
    const lookupControllerRef = useRef<AbortController | null>(null);

    async function request(url: string, options?: RequestInit) {
        const token = getToken();
        const signal = options?.signal
            ? AbortSignal.any([options.signal, AbortSignal.timeout(8000)])
            : AbortSignal.timeout(8000);
        const response = await fetch(url, {
            ...options,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            signal,
        });
        if (getToken() !== token) throw new AccessRequestError('The signed-in account changed.');
        if (response.status === 401) clearSession(token);
        if (!response.ok) {
            const errors: Record<number, string> = {
                400: 'Check the email, workspace URL and expiry.',
                401: 'Sign in again to manage access.',
                403: 'Only platform admins can manage access.',
                404: 'No active customer account was found.',
                409: 'Multiple accounts match this email. Resolve the duplicate before approving access.',
            };
            throw new AccessRequestError(errors[response.status] || 'Access settings are unavailable. Try again.');
        }
        return response.json();
    }

    async function lookupCustomerByEmail(email: string) {
        if (!email) return;
        lookupControllerRef.current?.abort();
        const controller = new AbortController();
        lookupControllerRef.current = controller;
        setCustomer(null);
        setMessage('');
        setError('');
        setBusy(true);
        try {
            const result = await request(`${endpoint}?${new URLSearchParams({ email })}`, { signal: controller.signal });
            if (!controller.signal.aborted) setCustomer(result);
        } catch (reason) {
            if (!controller.signal.aborted) {
                setError(reason instanceof AccessRequestError ? reason.message : 'Customer lookup failed.');
            }
        } finally {
            if (lookupControllerRef.current === controller) setBusy(false);
        }
    }

    useEffect(() => () => lookupControllerRef.current?.abort(), []);

    useEffect(() => {
        if (!prefillSignal || !prefillEmail.trim()) return;
        const normalized = prefillEmail.trim();
        setOpen(true);
        setEmailInput(normalized);
        void lookupCustomerByEmail(normalized);
        const reduceMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        if (typeof window !== 'undefined') {
            window.requestAnimationFrame(() => {
                detailsRef.current?.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'nearest' });
                emailInputRef.current?.focus({ preventScroll: true });
            });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [prefillSignal, prefillEmail]);

    async function findCustomer(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        await lookupCustomerByEmail(emailInput.trim());
    }

    async function saveTerm(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy || !customer) return;
        const fields = new FormData(event.currentTarget);
        const expires = new Date(String(fields.get('expiresAt') || ''));
        setMessage('');
        setError('');
        if (!Number.isFinite(expires.getTime()) || expires.getTime() <= Date.now()) {
            setError('Choose an expiry in the future.');
            return;
        }
        const rawWorkspace = String(fields.get('workspaceUrl') || '').trim();
        const normalizedWorkspace = /^https?:\/\//i.test(rawWorkspace) ? rawWorkspace : (rawWorkspace ? `https://${rawWorkspace}` : '');
        if (!normalizedWorkspace) {
            setError('Enter an HTTPS workspace address.');
            return;
        }
        setBusy(true);
        try {
            const term = await request(`${endpoint}/${encodeURIComponent(customer.id)}`, {
                method: 'PUT',
                body: JSON.stringify({ workspaceUrl: normalizedWorkspace, expiresAt: expires.toISOString() }),
            });
            setCustomer({ ...customer, workspace_url: term.workspace_url, expires_at: term.expires_at });
            setMessage(`Access saved through ${new Date(term.expires_at).toLocaleString()}.`);
        } catch (reason) {
            setError(reason instanceof AccessRequestError ? reason.message : 'Access could not be saved.');
        } finally {
            setBusy(false);
        }
    }

    async function issueLicense(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!customer || busy) return;
        const installationId = String(new FormData(event.currentTarget).get('installationId')).trim();
        setBusy(true);
        setError('');
        try {
            const license = await request(endpoint + '/' + encodeURIComponent(customer.id) + '/onprem-license', {
                method: 'POST', body: JSON.stringify({ installationId }),
            });
            const url = URL.createObjectURL(new Blob([JSON.stringify(license)], { type: 'application/json' }));
            const link = document.createElement('a');
            link.href = url;
            link.download = 'qsvc-onprem-license.json';
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 30000);
            setMessage('License downloaded. Send it to the customer’s server administrator.');
        } catch (reason) {
            setError(reason instanceof AccessRequestError ? reason.message : 'Could not issue the On-prem license.');
        } finally { setBusy(false); }
    }

    return (
        <details ref={detailsRef} id="enterprise-access-terms" className="admin-access-terms" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
            <summary>
                <span className="mi" aria-hidden="true">domain</span>
                <span>Quantum-Premise access terms</span>
                {customer && <span className="admin-access-pill">{customer.email}</span>}
            </summary>
            <div className="admin-access-terms-content">
                <form className="admin-access-lookup" onSubmit={findCustomer}>
                    <div>
                        <label htmlFor="enterprise-customer-email">Customer email</label>
                        <input
                            ref={emailInputRef}
                            id="enterprise-customer-email"
                            name="email"
                            type="email"
                            required
                            maxLength={255}
                            value={emailInput}
                            onChange={event => setEmailInput(event.target.value)}
                            placeholder="customer@organisation.example"
                        />
                    </div>
                    <button type="submit" className="admin-btn admin-btn--primary" disabled={busy}>
                        {busy ? 'Finding…' : 'Find customer'}
                    </button>
                </form>

                {customer && (
                    <form key={customer.id} className="admin-access-term-form" onSubmit={saveTerm}>
                        <div className="admin-access-customer-meta">
                            <strong>{customer.display_name}</strong>
                            <span>({customer.email})</span>
                            <span>· {customer.expires_at ? `Current expiry: ${new Date(customer.expires_at).toLocaleString()}` : 'No dated access term.'}</span>
                        </div>
                        <p>Choose the agreed end date for the monthly, annual, or custom term.</p>
                        <div className="admin-access-fields-row">
                            <div>
                                <label htmlFor="enterprise-workspace-url">HTTPS workspace URL</label>
                                <input id="enterprise-workspace-url" name="workspaceUrl" type="url" required maxLength={2048} defaultValue={customer.workspace_url || ''} />
                            </div>
                            <div>
                                <label htmlFor="enterprise-expires-at">Access ends in your local time</label>
                                <input id="enterprise-expires-at" name="expiresAt" type="datetime-local" required />
                            </div>
                        </div>
                        <button type="submit" className="admin-btn admin-btn--primary" disabled={busy}>Save access term</button>
                    </form>
                )}

                {canIssueLicense && customer?.expires_at && Date.parse(customer.expires_at) > Date.now() && (
                    <form className="admin-access-license-form" onSubmit={issueLicense}>
                        <div>
                            <label htmlFor="onprem-installation-id">On-prem installation ID</label>
                            <input id="onprem-installation-id" name="installationId" required maxLength={36} placeholder="UUID from On-prem server" />
                        </div>
                        <button type="submit" className="admin-btn admin-btn--secondary" disabled={busy}>Download signed license</button>
                    </form>
                )}

                {busy && <p role="status">Working…</p>}
                {message && <p className="admin-inline-status is-success" role="status">{message}</p>}
                {error && <p className="admin-inline-status is-error" role="alert">{error}</p>}
            </div>
        </details>
    );
}
