import { useEffect, useRef, useState } from 'react';
import InviteRecipientsInput, { extractValidEmails, type InviteRecipient } from './InviteRecipientsInput';
import SelectionInput from './SelectionInput';
import { defaultSecurityMode, describeSecurityMode, e2eeRequiredForMode, type MeetingSecurityMode } from '../lib/meeting-security';
import { MEETING_FORMAT_FEATURES, MEETING_FORMAT_SPECS } from '../lib/meeting-formats';
import { hasFeature, useEntitlements } from '../lib/entitlements';

export type MeetingKind = 'instant' | 'conference' | 'team' | 'town_hall' | 'webinar';
export interface MeetingSetup { title: string; meetingKind: MeetingKind; startNow: boolean; inviteeEmails?: string[]; e2eeRequired?: boolean }

interface Props {
    action: 'link' | 'start';
    creating: boolean;
    guest?: boolean;
    defaultKind?: MeetingKind;
    onClose: () => void;
    onCreate: (setup: MeetingSetup) => void | Promise<void>;
}

const kinds: Array<{ value: MeetingKind; label: string; detail: string }> = [
    { value: 'instant', label: 'Instant meeting', detail: 'A simple room for a quick conversation.' },
    { value: 'conference', label: 'Conferencing', detail: 'A speaker-focused room with breakout rooms.' },
    { value: 'team', label: 'Team meeting', detail: 'A working session for your team.' },
    { value: 'town_hall', label: 'Town hall', detail: 'Updates for your organisation with moderated questions.' },
    { value: 'webinar', label: 'Webinar', detail: 'A presentation for an audience with Q&A and polls.' },
];

export default function MeetingSetupDialog({ action, creating, guest = false, defaultKind, onClose, onCreate }: Props) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const entitlements = useEntitlements();
    const allowedKind = (kind: MeetingKind) => !MEETING_FORMAT_FEATURES[kind] || (!guest && !entitlements.loading && hasFeature(entitlements, MEETING_FORMAT_FEATURES[kind]!));
    const [title, setTitle] = useState('');
    const preferredKind: MeetingKind = defaultKind || (action === 'start' && !guest ? 'conference' : 'instant');
    const initialKind: MeetingKind = allowedKind(preferredKind) ? preferredKind : 'instant';
    const [meetingKind, setMeetingKind] = useState<MeetingKind>(initialKind);
    const [securityMode, setSecurityMode] = useState<MeetingSecurityMode>(() => defaultSecurityMode(initialKind));
    const [securityTouched, setSecurityTouched] = useState(false);
    const [recipients, setRecipients] = useState<InviteRecipient[]>([]);
    const [draftEmail, setDraftEmail] = useState('');
    const [error, setError] = useState('');

    useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog?.showModal) return;
        const returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        dialog.showModal();
        return () => { if (dialog.open) dialog.close(); returnFocusTo?.focus(); };
    }, []);

    const submit = async (event: React.FormEvent) => {
        event.preventDefault();
        const trimmed = title.trim();
        if (!trimmed) { setError('Enter a meeting title before continuing.'); return; }
        const emails = [...recipients.map(r => r.email)];
        if (draftEmail.trim()) {
            const { valid, invalid } = extractValidEmails(draftEmail);
            if (invalid.length > 0 && valid.length === 0) {
                setError(`Enter a valid invite email (${invalid[0]}) or clear the invite field.`);
                return;
            }
            for (const email of valid) {
                if (!emails.includes(email)) emails.push(email);
            }
        }
        setError('');
        try {
            await onCreate({
                title: trimmed,
                meetingKind,
                startNow: action === 'start',
                e2eeRequired: e2eeRequiredForMode(securityMode),
                ...(emails.length ? { inviteeEmails: emails } : {}),
            });
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not create the meeting. Please try again.');
        }
    };

    const startNow = action === 'start';
    const close = () => { if (!creating) onClose(); };

    return <dialog ref={dialogRef} className="meeting-setup-dialog" aria-labelledby="meeting-setup-title" onCancel={event => { event.preventDefault(); if (!creating) close(); }}>
        <form onSubmit={submit} noValidate>
            <header className="meeting-setup-heading">
                <div className="meeting-setup-heading-icon" aria-hidden="true"><span className="mi">video_call</span></div>
                <div>
                    <h2 id="meeting-setup-title">Set up your meeting</h2>
                    <p className="meeting-setup-lead">Give your meeting a title{guest ? ' and choose a type.' : ', choose a type, and invite people.'}</p>
                </div>
                <button type="button" className="meeting-setup-close" aria-label="Close meeting setup" disabled={creating} onClick={close}><span className="mi" aria-hidden="true">close</span></button>
            </header>

            <div className="meeting-setup-title-field">
                <label className="meeting-setup-title-label" htmlFor="new-meeting-title">Meeting title</label>
                <input id="new-meeting-title" className="meeting-setup-title-input" autoComplete="off" maxLength={255} required value={title} onChange={event => setTitle(event.target.value)} placeholder="For example, Product planning" />
            </div>

            <fieldset className="meeting-setup-kinds">
                <legend>Meeting type</legend>
                {kinds.filter(kind => !guest || kind.value === 'instant').map(kind => <label key={kind.value} className="meeting-setup-kind" data-selected={meetingKind === kind.value}>
                    <SelectionInput type="radio" name="meeting-setup-kind" value={kind.value} disabled={!allowedKind(kind.value)} checked={meetingKind === kind.value} onChange={() => {
                        setMeetingKind(kind.value);
                        if (!securityTouched) setSecurityMode(defaultSecurityMode(kind.value));
                    }} />
                    <span className="meeting-setup-kind-copy"><span>{kind.label}</span><small>{allowedKind(kind.value) ? kind.detail : `Requires ${MEETING_FORMAT_SPECS[kind.value].minPlan} plan`}</small></span>
                </label>)}
            </fieldset>

            <div className="meeting-setup-security" role="radiogroup" aria-label="Security mode">
                <span className="meeting-setup-title-label">Security mode</span>
                <div className="meeting-setup-security-options">
                    {(['strict_e2ee', 'service_enabled'] as const).map(mode => {
                        const info = describeSecurityMode(mode);
                        const selected = securityMode === mode;
                        return (
                            <button
                                key={mode}
                                type="button"
                                role="radio"
                                aria-checked={selected}
                                className="meeting-setup-security-option"
                                data-selected={selected}
                                disabled={creating}
                                onClick={() => { setSecurityMode(mode); setSecurityTouched(true); }}
                            >
                                <span className="mi" aria-hidden="true">{mode === 'strict_e2ee' ? 'verified_user' : 'shield'}</span>
                                <span className="meeting-setup-kind-copy">
                                    <span>{info.label}</span>
                                    <small>{info.summary}</small>
                                </span>
                            </button>
                        );
                    })}
                </div>
            </div>

            {!guest && (
                <InviteRecipientsInput
                    recipients={recipients}
                    onChange={setRecipients}
                    draftValue={draftEmail}
                    onDraftChange={setDraftEmail}
                    disabled={creating}
                />
            )}

            <p className="meeting-setup-waiting"><span className="mi" aria-hidden="true">hourglass_top</span><span>Guests wait until you or a co-host admits them.</span></p>
            {error && <p className="meeting-setup-error" role="alert">{error}</p>}
            <div className="meeting-setup-actions">
                <button type="button" className="meeting-setup-secondary" disabled={creating} onClick={close}>Cancel</button>
                <button type="submit" className="meeting-setup-primary" disabled={creating} aria-busy={creating}>{creating ? 'Creating…' : startNow ? 'Start meeting' : 'Create invitation link'}</button>
            </div>
        </form>
    </dialog>;
}
