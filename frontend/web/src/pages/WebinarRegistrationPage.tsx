import SelectionInput from '../components/SelectionInput';
import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
    WebinarFields,
    WebinarLayout,
    WebinarPresentation,
    webinarRequest,
    type WebinarData,
} from './WebinarsPage';
import {
    normalizeWebinarRecord,
    sanitizeReceiptToken,
    WebinarApiError,
} from '../lib/webinar-client';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export default function WebinarRegistrationPage() {
    const { publicId } = useParams();
    const navigate = useNavigate();
    const [data, setData] = useState<WebinarData | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [name, setName] = useState('');
    const [email, setEmail] = useState('');
    const [answers, setAnswers] = useState<Record<string, string>>({});
    const [consent, setConsent] = useState(false);
    const [receipt, setReceipt] = useState('');
    const [status, setStatus] = useState('');
    const [meetingCode, setMeetingCode] = useState('');
    const [busy, setBusy] = useState(false);

    const receiptKey = `qsvc:webinar:registration:${publicId}`;

    useEffect(() => {
        let active = true;
        setLoading(true);
        setError('');
        try {
            const rawStored = sessionStorage.getItem(receiptKey);
            const cleanStored = sanitizeReceiptToken(rawStored);
            if (rawStored && !cleanStored) {
                sessionStorage.removeItem(receiptKey);
            }
            setReceipt(cleanStored || '');
        } catch {
            // New registration works without stored recovery.
        }

        if (!publicId || !UUID_REGEX.test(publicId)) {
            setError('This webinar registration link is incomplete or invalid.');
            setLoading(false);
            return () => { active = false; };
        }

        void webinarRequest<WebinarData>(`/public/${publicId}`)
            .then(value => {
                if (active) setData(normalizeWebinarRecord(value));
            })
            .catch(cause => {
                if (active) setError(cause.message || 'This registration page is unavailable or closed.');
            })
            .finally(() => {
                if (active) setLoading(false);
            });

        return () => { active = false; };
    }, [publicId, receiptKey]);

    async function check() {
        const cleanReceipt = sanitizeReceiptToken(receipt);
        if (!cleanReceipt || !publicId || busy) {
            if (receipt && !cleanReceipt) {
                try { sessionStorage.removeItem(receiptKey); } catch { /* ignore */ }
                setReceipt('');
                setStatus('');
                setError('Saved receipt expired or was corrupted. Submit registration again.');
            }
            return;
        }
        setBusy(true);
        setError('');
        try {
            const result = await webinarRequest<{ status: string; meetingCode?: string }>(`/public/${publicId}/status`, {
                method: 'POST',
                body: JSON.stringify({ receipt: cleanReceipt }),
            });
            setStatus(result.status);
            setMeetingCode(result.meetingCode || '');
        } catch (cause) {
            if (cause instanceof WebinarApiError && (cause.invalidReceipt || cause.status === 400 || cause.status === 404)) {
                try { sessionStorage.removeItem(receiptKey); } catch { /* ignore */ }
                setReceipt('');
                setStatus('');
                setMeetingCode('');
                setError(cause.message || 'Saved registration receipt could not be verified. Register again below.');
            } else {
                setError((cause as Error).message || 'Your registration status could not be checked.');
            }
        } finally {
            setBusy(false);
        }
    }

    async function submit(event: FormEvent) {
        event.preventDefault();
        if (busy || !data || !publicId) return;
        setBusy(true);
        setError('');
        try {
            const filteredAnswers: Record<string, string> = {};
            for (const field of data.customFields) {
                const value = (answers[field.id] || '').trim();
                if (value) filteredAnswers[field.id] = value;
            }
            const result = await webinarRequest<{ receipt: string; status: string }>(`/public/${publicId}/registrations`, {
                method: 'POST',
                body: JSON.stringify({
                    name: name.trim(),
                    email: email.trim(),
                    answers: filteredAnswers,
                    consent,
                    website: '',
                }),
            });
            setReceipt(result.receipt);
            setStatus(result.status);
            try {
                sessionStorage.setItem(receiptKey, result.receipt);
            } catch {
                setError('Your registration was saved. Keep this page open to check your status.');
            }
        } catch (cause) {
            setError((cause as Error).message || 'Registration could not be saved.');
        } finally {
            setBusy(false);
        }
    }

    function resetSavedReceipt() {
        try { sessionStorage.removeItem(receiptKey); } catch { /* ignore */ }
        setReceipt('');
        setStatus('');
        setMeetingCode('');
        setError('');
    }

    function join() {
        const cleanCode = meetingCode.trim().toUpperCase();
        if (!cleanCode) return;
        try {
            sessionStorage.setItem(`qsvc:webinar:${cleanCode}`, receipt);
        } catch {
            // Continue with query + navigation state fallback even if sessionStorage fails.
        }
        navigate(`/meeting/${encodeURIComponent(cleanCode)}/preview?guest=${encodeURIComponent(receipt)}`, {
            state: { guestToken: receipt, title: data?.title },
        });
    }

    const registrationClosed = data?.registrationOpen === false;

    return (
        <WebinarLayout>
            {loading ? (
                <p className="webinar-loading" role="status">Loading webinar…</p>
            ) : data ? (
                <WebinarPresentation data={data}>
                    {error && <p className="webinar-alert" role="alert">{error}</p>}
                    {receipt ? (
                        <section className="webinar-registration-status">
                            <div className="webinar-status-row">
                                <h2>Your registration</h2>
                                {status && <span className={`webinar-status-pill is-${status}`}>{status}</span>}
                            </div>
                            <p role="status">
                                {status === 'approved'
                                    ? 'Your registration is approved. Use Continue to meeting when the session is open.'
                                    : status === 'rejected'
                                        ? 'The organizer did not approve this registration.'
                                        : status === 'pending'
                                            ? 'Registration saved. The organizer will review your details.'
                                            : 'Check the status of your saved registration.'}
                            </p>
                            <div className="webinar-status-actions">
                                <button type="button" disabled={busy} onClick={() => void check()}>
                                    {busy ? 'Checking…' : 'Check registration status'}
                                </button>
                                {status === 'approved' && meetingCode && (
                                    <button className="btn-primary" type="button" onClick={join}>
                                        Continue to meeting
                                    </button>
                                )}
                                <button type="button" disabled={busy} onClick={resetSavedReceipt}>
                                    New registration
                                </button>
                            </div>
                            <p className="webinar-help">Approval grants attendee access. The host may also hold attendees in a waiting room until start.</p>
                        </section>
                    ) : registrationClosed ? (
                        <section className="webinar-registration-status">
                            <h2>Registration closed</h2>
                            <p role="status">
                                {data.meetingStatus === 'ended' || data.meetingStatus === 'cancelled'
                                    ? 'This webinar session has already ended or been cancelled.'
                                    : 'This webinar has reached its maximum number of registrations.'}
                            </p>
                        </section>
                    ) : (
                        <form className="webinar-form" onSubmit={event => void submit(event)}>
                            <h2>Register to attend</h2>
                            <fieldset disabled={busy}>
                                <legend className="sr-only">Registration details</legend>
                                <label>
                                    <span>Name *</span>
                                    <input
                                        required
                                        autoComplete="name"
                                        maxLength={100}
                                        value={name}
                                        onChange={event => setName(event.target.value)}
                                    />
                                </label>
                                <label>
                                    <span>Email *</span>
                                    <input
                                        required
                                        type="email"
                                        autoComplete="email"
                                        maxLength={255}
                                        value={email}
                                        onChange={event => setEmail(event.target.value)}
                                    />
                                </label>
                                <WebinarFields
                                    fields={data.customFields}
                                    answers={answers}
                                    onChange={(id, value) => setAnswers(previous => ({ ...previous, [id]: value }))}
                                />
                                <label className="webinar-checkbox">
                                    <SelectionInput
                                        required
                                        type="checkbox"
                                        checked={consent}
                                        onChange={event => setConsent(event.target.checked)}
                                    />
                                    I agree to share these details with the organizer to manage my attendance.
                                </label>
                                <button className="btn-primary" type="submit">
                                    {busy ? 'Registering…' : 'Submit registration'}
                                </button>
                            </fieldset>
                        </form>
                    )}
                </WebinarPresentation>
            ) : (
                <div className="webinar-auth-gate">
                    <h1>Webinar registration</h1>
                    <p className="webinar-alert" role="alert">{error || 'This registration page is unavailable.'}</p>
                </div>
            )}
        </WebinarLayout>
    );
}
