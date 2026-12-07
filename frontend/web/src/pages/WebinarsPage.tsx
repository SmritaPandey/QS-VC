import RemoveButton from '../components/RemoveButton';
import SelectionInput from '../components/SelectionInput';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import SiteNav from '../components/SiteNav';
import SiteFooter from '../components/SiteFooter';
import { useSession } from '../lib/use-session';
import {
    createWebinarRoom,
    EMPTY_WEBINAR,
    formatWebinarSchedule,
    nextCustomFieldId,
    normalizeHexColor,
    normalizeWebinarRecord,
    prepareWebinarPayload,
    WEBINAR_API,
    webinarRequest,
    type OwnedWebinarMeeting,
    type WebinarCustomField,
    type WebinarData,
} from '../lib/webinar-client';
import '../styles/webinars.css';

export { WEBINAR_API, webinarRequest };
export type WebinarField = WebinarCustomField;
export type { WebinarData };
export const emptyWebinar: WebinarData = EMPTY_WEBINAR;

export function WebinarLayout({ children }: { children: ReactNode }) {
    return (
        <div className="public-site">
            <SiteNav />
            <main className="webinars-page">{children}</main>
            <SiteFooter />
        </div>
    );
}

export function WebinarPresentation({ data, children }: { data: WebinarData; children: ReactNode }) {
    const accent = normalizeHexColor(data.branding?.accent);
    const hasSpotsInfo = typeof data.remainingSpots === 'number';
    return (
        <article className="webinar-presentation" style={{ borderTopColor: accent }}>
            {data.branding?.backgroundUrl && (
                <img className="webinar-banner" src={data.branding.backgroundUrl} alt="" referrerPolicy="no-referrer" />
            )}
            <div className="webinar-presentation-body">
                {data.branding?.logoUrl && (
                    <img className="webinar-brand" src={data.branding.logoUrl} alt="Organizer logo" referrerPolicy="no-referrer" />
                )}
                <div className="webinar-presentation-meta">
                    <span className="webinar-eyebrow">QS-VC quantum-safe webinar</span>
                    {hasSpotsInfo && (
                        <span className={`webinar-capacity-pill ${data.remainingSpots! > 0 ? 'is-open' : 'is-full'}`}>
                            {data.remainingSpots! > 0 ? `${data.remainingSpots} spots left` : 'Registration full'}
                        </span>
                    )}
                </div>
                <h1>{data.title}</h1>
                <p className="webinar-schedule-line">
                    <span className="mi" aria-hidden="true">calendar_today</span>
                    <time dateTime={data.scheduledStart || undefined}>
                        {formatWebinarSchedule(data.scheduledStart, data.scheduledEnd)}
                    </time>
                </p>
                {data.description && <p className="webinar-description">{data.description}</p>}
                {!!data.speakers?.length && (
                    <section className="webinar-speakers-card" aria-label="Webinar speakers">
                        <h2>Speakers and moderators</h2>
                        <ul className="webinar-speaker-list">
                            {data.speakers.map((speaker, index) => (
                                <li key={`${speaker.name}-${index}`}>
                                    <strong>{speaker.name}</strong>
                                    <span className="webinar-role-chip">{speaker.role === 'moderator' ? 'Moderator' : 'Speaker'}</span>
                                </li>
                            ))}
                        </ul>
                    </section>
                )}
                {data.branding?.introVideoUrl && (
                    <video className="webinar-intro" controls preload="none" src={data.branding.introVideoUrl}>
                        Your browser cannot play this introduction.
                    </video>
                )}
                {children}
            </div>
        </article>
    );
}

export function WebinarFields({
    fields,
    answers,
    onChange,
    disabled = false,
}: {
    fields: WebinarField[];
    answers: Record<string, string>;
    onChange: (id: string, value: string) => void;
    disabled?: boolean;
}) {
    return (
        <>
            {fields.map(field => (
                <label key={field.id}>
                    <span>
                        {field.label}
                        {field.required ? ' *' : ' (optional)'}
                    </span>
                    {field.type === 'select' ? (
                        <select
                            required={field.required}
                            disabled={disabled}
                            value={answers[field.id] || ''}
                            onChange={event => onChange(field.id, event.target.value)}
                        >
                            <option value="">Choose an option</option>
                            {field.options?.map(option => (
                                <option key={option} value={option}>{option}</option>
                            ))}
                        </select>
                    ) : (
                        <input
                            type={field.type}
                            required={field.required}
                            disabled={disabled}
                            maxLength={500}
                            value={answers[field.id] || ''}
                            onChange={event => onChange(field.id, event.target.value)}
                        />
                    )}
                </label>
            ))}
        </>
    );
}

export default function WebinarsPage() {
    // Keep this exact 8-hook sequence at the top so shallow/positional test runners stay aligned.
    const session = useSession();
    const [webinars, setWebinars] = useState<WebinarData[]>([]);
    const [meetings, setMeetings] = useState<OwnedWebinarMeeting[]>([]);
    const [form, setForm] = useState<WebinarData>({ ...emptyWebinar });
    const [busy, setBusy] = useState(false);
    const [loading, setLoading] = useState(true);
    const [rosterLoading, setRosterLoading] = useState(false);
    const [notice, setNotice] = useState('');
    const [error, setError] = useState('');

    async function load() {
        setLoading(true);
        try {
            const [list, owned] = await Promise.all([
                webinarRequest<{ webinars: WebinarData[] }>('/'),
                webinarRequest<{ meetings: OwnedWebinarMeeting[] }>('/owned-meetings'),
            ]);
            const nextWebinars = (list.webinars || []).map(normalizeWebinarRecord);
            const nextMeetings = owned.meetings || [];
            setWebinars(nextWebinars);
            setMeetings(nextMeetings);
            if (nextMeetings.length) {
                setForm(previous => (!previous.id && !previous.meetingId ? { ...previous, meetingId: nextMeetings[0].id } : previous));
            }
        } catch (cause) {
            setError((cause as Error).message);
        } finally {
            setLoading(false);
        }
    }

    useEffect(() => {
        if (session.status === 'authenticated') void load();
        else if (session.status !== 'checking') setLoading(false);
    }, [session.status, session.profile?.id]);

    async function edit(id: string, offset = 0) {
        setError('');
        setRosterLoading(true);
        try {
            const loaded = await webinarRequest(`/${id}?limit=100&offset=${offset}`);
            setForm(normalizeWebinarRecord(loaded));
        } catch (cause) {
            setError((cause as Error).message);
        } finally {
            setRosterLoading(false);
        }
    }

    async function save(event: FormEvent) {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError('');
        setNotice('');
        try {
            const payload = prepareWebinarPayload(form);
            const saved = await webinarRequest(form.id ? `/${form.id}` : '/', {
                method: form.id ? 'PATCH' : 'POST',
                body: JSON.stringify(payload),
            });
            await edit(saved.id, saved.id === form.id ? form.registrationOffset || 0 : 0);
            await load();
            setNotice('Webinar saved. Registration approval remains separate from live waiting-room admission.');
        } catch (cause) {
            setError((cause as Error).message);
        } finally {
            setBusy(false);
        }
    }

    async function removeDraft(webinar: WebinarData) {
        if (!webinar.id || busy || !window.confirm(`Permanently remove the draft “${webinar.title}”? The meeting room will stay available.`)) return;
        setBusy(true);
        setError('');
        setNotice('');
        try {
            await webinarRequest(`/${encodeURIComponent(webinar.id)}`, { method: 'DELETE' });
            setWebinars(current => current.filter(item => item.id !== webinar.id));
            setForm(current => current.id === webinar.id ? { ...emptyWebinar, meetingId: meetings[0]?.id || '' } : current);
            setNotice('Webinar draft removed.');
        } catch (cause) {
            setError((cause as Error).message);
        } finally {
            setBusy(false);
        }
    }

    async function review(id: string, status: string) {
        if (!form.id || busy) return;
        setBusy(true);
        setError('');
        try {
            await webinarRequest(`/${form.id}/registrations/${id}`, {
                method: 'PATCH',
                body: JSON.stringify({ status }),
            });
            await edit(form.id, form.registrationOffset || 0);
            setNotice(status === 'approved'
                ? 'Attendee approved and provisioned with a guest access pass.'
                : 'Registration marked rejected.');
        } catch (cause) {
            setError((cause as Error).message);
        } finally {
            setBusy(false);
        }
    }

    async function removeRegistration(registration: { id: string; name: string }) {
        if (!form.id || busy || !window.confirm(`Remove registration for ${registration.name}? Any issued guest access link will stop working.`)) return;
        setBusy(true);
        setError('');
        try {
            await webinarRequest(`/${encodeURIComponent(form.id)}/registrations/${encodeURIComponent(registration.id)}`, {
                method: 'DELETE',
            });
            await edit(form.id, form.registrationOffset || 0);
            await load();
            setNotice(`Removed registration for ${registration.name}.`);
        } catch (cause) {
            setError((cause as Error).message);
        } finally {
            setBusy(false);
        }
    }

    async function createRoomFromForm(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy) return;
        const formEl = event.currentTarget;
        const raw = new FormData(formEl);
        const title = String(raw.get('roomTitle') || '').trim() || 'Webinar Room';
        const dateVal = String(raw.get('roomDate') || '').trim();
        const timeVal = String(raw.get('roomTime') || '').trim();
        const duration = Number(raw.get('roomDuration') || 60);
        const maxParticipants = Number(raw.get('roomCapacity') || 300);
        const e2eeRequired = raw.get('roomE2ee') === 'on';

        setBusy(true);
        setError('');
        setNotice('');
        try {
            let scheduledStart: string | undefined;
            if (dateVal || timeVal) {
                if (!dateVal || !timeVal) {
                    throw new Error('Provide both date and time to schedule a webinar room, or leave both blank for an instant room.');
                }
                const timestamp = new Date(`${dateVal}T${timeVal}`).getTime();
                if (!Number.isFinite(timestamp) || timestamp < Date.now() - 60_000) {
                    throw new Error('Choose a start date and time that is not in the past.');
                }
                scheduledStart = new Date(timestamp).toISOString();
            }
            const created = await createWebinarRoom({
                title,
                scheduledStart,
                durationMinutes: Number.isFinite(duration) ? duration : 60,
                maxParticipants: Number.isFinite(maxParticipants) ? maxParticipants : 300,
                e2eeRequired,
            });
            setMeetings(previous => [created, ...previous.filter(m => m.id !== created.id)]);
            if (!form.id) {
                setForm(previous => ({
                    ...previous,
                    meetingId: created.id,
                    title: previous.title.trim() ? previous.title : created.title,
                }));
            }
            formEl.reset();
            const details = formEl.closest('details');
            if (details) details.open = false;
            setNotice(`Webinar room ${created.meetingCode || ''} created and ready for registration.`);
        } catch (cause) {
            setError((cause as Error).message);
        } finally {
            setBusy(false);
        }
    }

    async function copyText(value: string, label: string) {
        try {
            await navigator.clipboard?.writeText(value);
            setNotice(`${label} copied to clipboard.`);
        } catch {
            setNotice(`${label}: ${value}`);
        }
    }

    function update<K extends keyof WebinarData>(key: K, value: WebinarData[K]) {
        setForm(previous => ({ ...previous, [key]: value }));
    }

    if (session.status !== 'authenticated') {
        return (
            <WebinarLayout>
                <section className="webinar-auth-gate">
                    <p className="webinar-eyebrow">Organizer workspace</p>
                    <h1>Webinars</h1>
                    <p>{loading ? 'Checking your account…' : 'Sign in to organize webinars, provision encrypted rooms, and review registrations.'}</p>
                    <Link className="btn-primary webinar-pill-link" to="/login">Sign in</Link>
                </section>
            </WebinarLayout>
        );
    }

    const selectedMeeting = meetings.find(m => m.id === form.meetingId);
    const activeMeetingCode = form.meetingCode || selectedMeeting?.meetingCode;
    const publicRegisterUrl = form.publicId ? `${window.location.origin}/webinars/register/${form.publicId}` : '';

    return (
        <WebinarLayout>
            <header className="webinar-page-header">
                <div>
                    <p className="webinar-eyebrow">Organizer workspace</p>
                    <h1>Webinars</h1>
                    <p>Provision webinar rooms, customize registration pages, approve attendees, and preview the live event flow.</p>
                </div>
                <div className="webinar-header-actions">
                    <Link to="/schedule?meetingKind=webinar">
                        <span className="mi" aria-hidden="true">calendar_today</span>
                        Schedule recurring series
                    </Link>
                    <Link to="/app">
                        <span className="mi" aria-hidden="true">video_call</span>
                        Back to Meetings
                    </Link>
                </div>
            </header>

            {error && <p className="webinar-alert" role="alert">{error}</p>}
            {notice && <p className="webinar-status-banner" role="status">{notice}</p>}
            {loading && <p className="webinar-loading" role="status">Loading webinars…</p>}

            <details className="webinar-room-creator" open={!loading && !meetings.length && !form.id}>
                <summary>
                    <span className="mi" aria-hidden="true">add_circle</span>
                    <span>Create or schedule a new webinar room</span>
                    <small>{meetings.length ? `${meetings.length} room${meetings.length === 1 ? '' : 's'} available` : 'No rooms linked yet'}</small>
                </summary>
                <form className="webinar-room-creator-form" onSubmit={event => void createRoomFromForm(event)}>
                    <fieldset disabled={busy}>
                        <legend className="sr-only">New webinar room configuration</legend>
                        <div className="webinar-creator-grid">
                            <label>
                                Room title
                                <input name="roomTitle" type="text" required maxLength={200} placeholder="Q3 Product & PQC Briefing" />
                            </label>
                            <label>
                                Max participants
                                <input name="roomCapacity" type="number" min={2} max={1500} defaultValue={300} />
                            </label>
                            <label>
                                Scheduled date (optional)
                                <input name="roomDate" type="date" />
                            </label>
                            <label>
                                Start time (optional)
                                <input name="roomTime" type="time" />
                            </label>
                            <label>
                                Duration
                                <select name="roomDuration" defaultValue="60">
                                    <option value="30">30 minutes</option>
                                    <option value="60">1 hour</option>
                                    <option value="90">1.5 hours</option>
                                    <option value="120">2 hours</option>
                                </select>
                            </label>
                            <label className="webinar-checkbox">
                                <input name="roomE2ee" type="checkbox" defaultChecked />
                                Quantum-safe E2EE required
                            </label>
                        </div>
                        <div className="webinar-creator-actions">
                            <button type="submit" className="btn-primary">
                                {busy ? 'Creating room…' : 'Create webinar room'}
                            </button>
                            <span className="webinar-help">Leave date &amp; time blank for an instant webinar room you can start any time.</span>
                        </div>
                    </fieldset>
                </form>
            </details>

            <div className="webinar-workspace">
                <aside aria-label="Your webinars">
                    <button
                        type="button"
                        disabled={busy || rosterLoading}
                        onClick={() => {
                            setError('');
                            setNotice('');
                            setForm({
                                ...emptyWebinar,
                                meetingId: meetings[0]?.id || '',
                                customFields: [],
                                branding: { ...emptyWebinar.branding },
                                speakers: [],
                            });
                        }}
                    >
                        New webinar
                    </button>
                    {!loading && !webinars.length && <p className="webinar-empty-aside">No webinars yet.</p>}
                    <ul>
                        {webinars.map(webinar => (
                            <li key={webinar.id} className="webinar-organizer-row">
                                <button
                                    type="button"
                                    disabled={busy || rosterLoading}
                                    onClick={() => void edit(webinar.id!)}
                                    aria-pressed={form.id === webinar.id}
                                >
                                    <strong>{webinar.title}</strong>
                                    <small>
                                        {webinar.published ? 'Registration open' : 'Draft'}
                                        {typeof webinar.pendingCount === 'number' && webinar.pendingCount > 0 ? ` · ${webinar.pendingCount} pending` : ''}
                                        {typeof webinar.approvedCount === 'number' ? ` · ${webinar.approvedCount} approved` : ''}
                                    </small>
                                </button>
                                {webinar.canRemove && <RemoveButton label={`Remove webinar draft ${webinar.title}`} tooltipSide="start"
                                    disabled={busy || rosterLoading} onClick={() => void removeDraft(webinar)} />}
                            </li>
                        ))}
                    </ul>
                </aside>

                <div>
                    <form className="webinar-form" onSubmit={event => void save(event)}>
                        <div className="webinar-form-head">
                            <div>
                                <h2>{form.id ? 'Edit webinar' : 'Create webinar'}</h2>
                                {activeMeetingCode && (
                                    <p className="webinar-room-meta">
                                        Room code: <code>{activeMeetingCode}</code>
                                        {' · '}
                                        {formatWebinarSchedule(form.scheduledStart ?? selectedMeeting?.scheduledStart, form.scheduledEnd ?? selectedMeeting?.scheduledEnd)}
                                    </p>
                                )}
                            </div>
                            {form.id && activeMeetingCode && (
                                <Link className="webinar-pill-link" to={`/meeting/${encodeURIComponent(activeMeetingCode)}/preview`}>
                                    Open host room
                                </Link>
                            )}
                        </div>

                        <fieldset disabled={busy || rosterLoading}>
                            <legend className="sr-only">Webinar details</legend>

                            <label>
                                Webinar meeting link
                                <select
                                    required
                                    value={form.meetingId}
                                    disabled={!!form.id}
                                    onChange={event => update('meetingId', event.target.value)}
                                >
                                    <option value="">Choose a webinar link</option>
                                    {meetings.map(meeting => (
                                        <option value={meeting.id} key={meeting.id}>
                                            {meeting.title}
                                            {meeting.meetingCode ? ` (${meeting.meetingCode})` : ''}
                                            {meeting.scheduledStart ? ` · ${new Date(meeting.scheduledStart).toLocaleDateString()}` : ' · Instant'}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            {!meetings.length && !loading && (
                                <p className="webinar-help">Use “Create or schedule a new webinar room” above to generate a dedicated room before saving.</p>
                            )}

                            <label>
                                Webinar title
                                <input required maxLength={200} value={form.title} onChange={event => update('title', event.target.value)} />
                            </label>

                            <label>
                                About the webinar
                                <textarea maxLength={4000} rows={4} value={form.description} onChange={event => update('description', event.target.value)} />
                            </label>

                            <label>
                                Registration limit
                                <input
                                    required
                                    type="number"
                                    min={1}
                                    max={30000}
                                    value={form.registrationLimit || ''}
                                    onChange={event => update('registrationLimit', event.target.value === '' ? 0 : Number(event.target.value))}
                                />
                            </label>
                            <p className="webinar-help">This caps registrations. Live meeting capacity depends on your workspace plan.</p>

                            <label className="webinar-checkbox">
                                <SelectionInput
                                    type="checkbox"
                                    checked={form.published}
                                    onChange={event => update('published', event.target.checked)}
                                />
                                Open the registration page
                            </label>

                            <h3>Registration form</h3>
                            <p className="webinar-help">Name and email are included automatically. Add up to eight extra fields.</p>

                            {form.customFields.map((field, index) => (
                                <div className="webinar-field-editor" key={field.id}>
                                    <div className="webinar-field-row">
                                        <label>
                                            Field label
                                            <input
                                                required
                                                maxLength={100}
                                                value={field.label}
                                                onChange={event => update(
                                                    'customFields',
                                                    form.customFields.map((item, i) => (i === index ? { ...item, label: event.target.value } : item)),
                                                )}
                                            />
                                        </label>
                                        <label>
                                            Type
                                            <select
                                                value={field.type}
                                                onChange={event => {
                                                    const nextType = event.target.value as WebinarField['type'];
                                                    update(
                                                        'customFields',
                                                        form.customFields.map((item, i) => {
                                                            if (i !== index) return item;
                                                            if (nextType === 'select') {
                                                                return { ...item, type: nextType, options: item.options?.length ? item.options : [''] };
                                                            }
                                                            const { options: _discard, ...rest } = item;
                                                            return { ...rest, type: nextType };
                                                        }),
                                                    );
                                                }}
                                            >
                                                {(['text', 'email', 'tel', 'select'] as const).map(type => (
                                                    <option key={type} value={type}>{type}</option>
                                                ))}
                                            </select>
                                        </label>
                                    </div>
                                    {field.type === 'select' && (
                                        <label>
                                            Options, one per line
                                            <textarea
                                                required
                                                rows={3}
                                                value={field.options?.join('\n') || ''}
                                                onChange={event => update(
                                                    'customFields',
                                                    form.customFields.map((item, i) => (
                                                        i === index ? { ...item, options: event.target.value.split('\n').slice(0, 10) } : item
                                                    )),
                                                )}
                                            />
                                        </label>
                                    )}
                                    <div className="webinar-field-footer">
                                        <label className="webinar-checkbox">
                                            <SelectionInput
                                                type="checkbox"
                                                checked={field.required}
                                                onChange={event => update(
                                                    'customFields',
                                                    form.customFields.map((item, i) => (i === index ? { ...item, required: event.target.checked } : item)),
                                                )}
                                            />
                                            Required
                                        </label>
                                        <RemoveButton label={`Remove field ${field.label || index + 1}`} tooltipSide="start"
                                            onClick={() => update('customFields', form.customFields.filter((_, i) => i !== index))} />
                                    </div>
                                </div>
                            ))}

                            <button
                                type="button"
                                disabled={form.customFields.length >= 8}
                                onClick={() => update('customFields', [
                                    ...form.customFields,
                                    { id: nextCustomFieldId(form.customFields), label: '', type: 'text', required: false },
                                ])}
                            >
                                Add registration field
                            </button>

                            <h3>Branding</h3>
                            <p className="webinar-help">Use HTTPS media URLs or same-origin /paths without credentials.</p>
                            {(['logoUrl', 'backgroundUrl', 'introVideoUrl'] as const).map(key => (
                                <label key={key}>
                                    {key === 'logoUrl' ? 'Logo URL' : key === 'backgroundUrl' ? 'Banner image URL' : 'Introduction video URL'}
                                    <input
                                        type="text"
                                        inputMode="url"
                                        placeholder="https://example.com/asset.png"
                                        maxLength={2048}
                                        value={form.branding[key]}
                                        onChange={event => update('branding', { ...form.branding, [key]: event.target.value })}
                                    />
                                </label>
                            ))}
                            <label>
                                Accent colour
                                <div className="webinar-color-row">
                                    <input
                                        type="color"
                                        value={normalizeHexColor(form.branding.accent)}
                                        onChange={event => update('branding', { ...form.branding, accent: event.target.value })}
                                    />
                                    <code>{normalizeHexColor(form.branding.accent)}</code>
                                </div>
                            </label>

                            <h3>Event programme</h3>
                            <p className="webinar-help">Programme labels describe roles publicly. Host and presenter permissions stay controlled inside the room.</p>
                            {form.speakers.map((speaker, index) => (
                                <div className="webinar-field-editor" key={index}>
                                    <div className="webinar-field-row">
                                        <label>
                                            Name
                                            <input
                                                required
                                                maxLength={100}
                                                value={speaker.name}
                                                onChange={event => update(
                                                    'speakers',
                                                    form.speakers.map((item, i) => (i === index ? { ...item, name: event.target.value } : item)),
                                                )}
                                            />
                                        </label>
                                        <label>
                                            Programme role
                                            <select
                                                value={speaker.role}
                                                onChange={event => update(
                                                    'speakers',
                                                    form.speakers.map((item, i) => (
                                                        i === index ? { ...item, role: event.target.value as 'speaker' | 'moderator' } : item
                                                    )),
                                                )}
                                            >
                                                <option value="speaker">Speaker</option>
                                                <option value="moderator">Moderator</option>
                                            </select>
                                        </label>
                                    </div>
                                    <RemoveButton label={`Remove person ${speaker.name || index + 1}`} tooltipSide="start"
                                            onClick={() => update('speakers', form.speakers.filter((_, i) => i !== index))} />
                                </div>
                            ))}

                            <button
                                type="button"
                                disabled={form.speakers.length >= 20}
                                onClick={() => update('speakers', [...form.speakers, { name: '', role: 'speaker' }])}
                            >
                                Add speaker or moderator
                            </button>

                            <div className="webinar-actions">
                                <button className="btn-primary" type="submit">{busy ? 'Saving…' : 'Save webinar'}</button>
                                {form.id && <Link to={`/webinars/${form.id}/preview`}>Preview registration page</Link>}
                                {form.publicId && form.published && <Link to={`/webinars/register/${form.publicId}`}>Open registration page</Link>}
                                {publicRegisterUrl && form.published && (
                                    <button type="button" onClick={() => void copyText(publicRegisterUrl, 'Registration link')}>
                                        Copy registration link
                                    </button>
                                )}
                            </div>
                        </fieldset>
                    </form>

                    {form.id && (
                        <section className="webinar-roster">
                            <div className="webinar-roster-head">
                                <div>
                                    <h2>Registrations</h2>
                                    <p className="webinar-help">Approving grants a guest access pass tied to this webinar room.</p>
                                </div>
                                <button
                                    type="button"
                                    disabled={busy || rosterLoading}
                                    onClick={() => void edit(form.id!, form.registrationOffset || 0)}
                                >
                                    Refresh registrations
                                </button>
                            </div>
                            {rosterLoading && <p role="status">Loading registrations…</p>}
                            {!form.registrations?.length ? (
                                <p className="webinar-empty-roster">No registrations yet.</p>
                            ) : (
                                <div className="webinar-table-wrap">
                                    <table>
                                        <thead>
                                            <tr>
                                                <th>Name and email</th>
                                                <th>Answers</th>
                                                <th>Status</th>
                                                <th>Review</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {form.registrations.map(registration => (
                                                <tr key={registration.id}>
                                                    <td>
                                                        <strong>{registration.name}</strong>
                                                        <small>{registration.email}</small>
                                                    </td>
                                                    <td>
                                                        {Object.entries(registration.answers || {}).map(([key, value]) => (
                                                            <p key={key}>
                                                                {form.customFields.find(field => field.id === key)?.label || key}: {value}
                                                            </p>
                                                        ))}
                                                    </td>
                                                    <td>
                                                        <span className={`webinar-status-pill is-${registration.status}`}>
                                                            {registration.status}
                                                        </span>
                                                    </td>
                                                    <td>
                                                        <div className="webinar-review-actions">
                                                            <button
                                                                type="button"
                                                                disabled={busy || rosterLoading || registration.status === 'approved'}
                                                                onClick={() => void review(registration.id, 'approved')}
                                                            >
                                                                Approve
                                                            </button>
                                                            <button
                                                                type="button"
                                                                disabled={busy || rosterLoading || registration.status === 'rejected'}
                                                                onClick={() => void review(registration.id, 'rejected')}
                                                            >
                                                                Reject
                                                            </button>
                                                            <RemoveButton
                                                                label={`Remove registration for ${registration.name}`}
                                                                tooltipSide="start"
                                                                disabled={busy || rosterLoading}
                                                                onClick={() => void removeRegistration(registration)}
                                                            />
                                                        </div>
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                            <nav className="webinar-pagination" aria-label="Registration pages">
                                <button
                                    type="button"
                                    disabled={busy || rosterLoading || !form.registrationOffset}
                                    onClick={() => void edit(form.id!, Math.max(0, (form.registrationOffset || 0) - 100))}
                                >
                                    Previous
                                </button>
                                <span role="status">Page {Math.floor((form.registrationOffset || 0) / 100) + 1}</span>
                                <button
                                    type="button"
                                    disabled={busy || rosterLoading || form.nextOffset == null}
                                    onClick={() => void edit(form.id!, form.nextOffset!)}
                                >
                                    Next
                                </button>
                            </nav>
                        </section>
                    )}
                </div>
            </div>
        </WebinarLayout>
    );
}
