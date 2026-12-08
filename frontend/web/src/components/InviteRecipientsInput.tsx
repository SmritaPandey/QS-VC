import { useEffect, useId, useState } from 'react';
import { getToken } from '../lib/session';
import '../styles/invite-recipients.css';

const AUTH_API = import.meta.env.VITE_AUTH_URL || '';
export const INVITE_EMAIL_REGEX = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

export interface InviteRecipient {
    key: string;
    email: string;
    displayName: string;
    userId?: string;
    isExternal: boolean;
}

interface OrgSearchUser {
    id: string;
    email: string;
    displayName: string;
    role?: string;
}

interface Props {
    recipients: InviteRecipient[];
    onChange: (next: InviteRecipient[]) => void;
    draftValue?: string;
    onDraftChange?: (draft: string) => void;
    disabled?: boolean;
    label?: string;
    placeholder?: string;
}

export function extractValidEmails(raw: string): { valid: string[]; invalid: string[] } {
    const parts = raw
        .split(/[\s,;]+/)
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);
    const valid: string[] = [];
    const invalid: string[] = [];
    for (const part of parts) {
        if (INVITE_EMAIL_REGEX.test(part)) valid.push(part);
        else invalid.push(part);
    }
    return { valid, invalid };
}

export default function InviteRecipientsInput({
    recipients,
    onChange,
    draftValue,
    onDraftChange,
    disabled = false,
    label = 'Invite participants (optional)',
    placeholder = 'Search org members or enter external email…',
}: Props) {
    const inputId = useId();
    const [internalQuery, setInternalQuery] = useState('');
    const query = draftValue !== undefined ? draftValue : internalQuery;
    const setQuery = (val: string) => {
        if (onDraftChange) onDraftChange(val);
        else setInternalQuery(val);
    };

    const [searching, setSearching] = useState(false);
    const [suggestions, setSuggestions] = useState<OrgSearchUser[]>([]);
    const [inputError, setInputError] = useState('');

    useEffect(() => {
        const q = query.trim();
        const token = getToken();
        if (!token || q.length < 1 || q.includes(',') || q.includes(' ')) {
            setSuggestions([]);
            setSearching(false);
            return;
        }
        const controller = new AbortController();
        const timer = window.setTimeout(async () => {
            setSearching(true);
            try {
                const res = await fetch(`${AUTH_API}/api/users/search?q=${encodeURIComponent(q)}`, {
                    headers: { Authorization: `Bearer ${token}` },
                    signal: controller.signal,
                });
                if (res.ok && !controller.signal.aborted) {
                    const data = await res.json();
                    setSuggestions(Array.isArray(data.users) ? data.users : []);
                }
            } catch {
                if (!controller.signal.aborted) setSuggestions([]);
            } finally {
                if (!controller.signal.aborted) setSearching(false);
            }
        }, 220);
        return () => {
            controller.abort();
            window.clearTimeout(timer);
        };
    }, [query]);

    const addRecipient = (candidate: InviteRecipient) => {
        const lower = candidate.email.toLowerCase();
        if (recipients.some(r => r.email.toLowerCase() === lower)) return;
        onChange([...recipients, candidate]);
    };

    const addOrgUser = (user: OrgSearchUser) => {
        addRecipient({
            key: user.id,
            userId: user.id,
            email: user.email.toLowerCase(),
            displayName: user.displayName || user.email,
            isExternal: false,
        });
        setQuery('');
        setSuggestions([]);
        setInputError('');
    };

    const commitEmailInput = (raw: string) => {
        const { valid, invalid } = extractValidEmails(raw);
        if (!valid.length && invalid.length) {
            setInputError('Enter a valid email address, such as name@company.com.');
            return false;
        }
        if (!valid.length) return false;

        const next = [...recipients];
        for (const email of valid) {
            if (next.some(r => r.email.toLowerCase() === email)) continue;
            const matchedOrg = suggestions.find(u => u.email.toLowerCase() === email);
            if (matchedOrg) {
                next.push({
                    key: matchedOrg.id,
                    userId: matchedOrg.id,
                    email,
                    displayName: matchedOrg.displayName || email,
                    isExternal: false,
                });
            } else {
                next.push({
                    key: `email:${email}`,
                    email,
                    displayName: email,
                    isExternal: true,
                });
            }
        }
        onChange(next);
        setQuery(invalid.join(', '));
        setSuggestions([]);
        setInputError(invalid.length ? `Could not add invalid address: ${invalid[0]}` : '');
        return true;
    };

    const trimmedQuery = query.trim().toLowerCase();
    const filteredSuggestions = suggestions.filter(
        u => !recipients.some(r => r.email.toLowerCase() === u.email.toLowerCase()),
    );
    const exactOrgMatch = filteredSuggestions.some(u => u.email.toLowerCase() === trimmedQuery);
    const alreadyAdded = recipients.some(r => r.email.toLowerCase() === trimmedQuery);
    const canOfferExternalAdd = Boolean(trimmedQuery && INVITE_EMAIL_REGEX.test(trimmedQuery) && !exactOrgMatch && !alreadyAdded);
    const hasExternal = recipients.some(r => r.isExternal);

    return (
        <div className="invite-recipients-box">
            <div className="invite-recipients-label-row">
                <label className="invite-recipients-label" htmlFor={inputId}>{label}</label>
                <span className="invite-recipients-sub">In-org or external email</span>
            </div>

            <div className="invite-recipients-shell">
                {recipients.length > 0 && (
                    <div className="invite-recipients-chips" aria-label="Invited recipients">
                        {recipients.map(r => (
                            <span key={r.key} className="invite-recipient-chip" data-external={r.isExternal}>
                                <span className="invite-recipient-chip-text" title={r.email}>
                                    {r.displayName !== r.email ? `${r.displayName}` : r.email}
                                </span>
                                {r.isExternal && <span className="qsvc-ext-badge" title="External participant outside your organisation">EXT</span>}
                                <button
                                    type="button"
                                    className="invite-recipient-chip-remove"
                                    disabled={disabled}
                                    aria-label={`Remove ${r.email}`}
                                    onClick={() => onChange(recipients.filter(item => item.key !== r.key))}
                                >
                                    <span className="mi" aria-hidden="true">close</span>
                                </button>
                            </span>
                        ))}
                    </div>
                )}

                <div className="invite-recipients-input-row">
                    <span className="mi" aria-hidden="true">mail</span>
                    <input
                        id={inputId}
                        type="text"
                        className="invite-recipients-input"
                        disabled={disabled}
                        value={query}
                        placeholder={placeholder}
                        onChange={e => {
                            const val = e.target.value;
                            if (val.includes(',') || val.includes(';')) {
                                commitEmailInput(val);
                            } else {
                                setQuery(val);
                                if (inputError) setInputError('');
                            }
                        }}
                        onKeyDown={e => {
                            if (e.key === 'Enter' && query.trim()) {
                                e.preventDefault();
                                commitEmailInput(query);
                            }
                        }}
                    />
                    {canOfferExternalAdd && (
                        <button
                            type="button"
                            className="invite-recipients-add-btn"
                            disabled={disabled}
                            onClick={() => commitEmailInput(query)}
                        >
                            + Add EXT
                        </button>
                    )}
                </div>
            </div>

            {(searching || filteredSuggestions.length > 0 || canOfferExternalAdd) && (
                <div className="invite-recipients-dropdown" role="listbox" aria-label="Matching people or external email">
                    {searching && <div className="invite-recipients-hint" style={{ padding: '6px 8px' }}>Searching organisation directory…</div>}
                    {filteredSuggestions.map(user => (
                        <button
                            type="button"
                            key={user.id}
                            className="invite-recipients-option"
                            onClick={() => addOrgUser(user)}
                        >
                            <span className="invite-recipients-option-copy">
                                <strong>{user.displayName}</strong>
                                <small>{user.email}</small>
                            </span>
                            <span className="invite-recipients-sub">Org member</span>
                        </button>
                    ))}
                    {canOfferExternalAdd && (
                        <button
                            type="button"
                            className="invite-recipients-option"
                            onClick={() => commitEmailInput(trimmedQuery)}
                        >
                            <span className="invite-recipients-option-copy">
                                <strong>Invite {trimmedQuery}</strong>
                                <small>Send external invitation email via SMTP</small>
                            </span>
                            <span className="qsvc-ext-badge">EXT</span>
                        </button>
                    )}
                </div>
            )}

            {inputError && <p className="invite-recipients-error" role="alert">{inputError}</p>}
            {hasExternal && (
                <p className="invite-recipients-hint">
                    External email recipients will receive an SMTP email invitation and show an <strong>EXT</strong> tag in the meeting.
                </p>
            )}
        </div>
    );
}
