import { useId, useState, type FormEvent } from 'react';
import RemoveButton from './RemoveButton';
import '../styles/governance-workspaces.css';
import '../styles/signage-editor.css';

export type SignageItem = {
    id: string;
    type: 'text' | 'image' | 'video';
    content: string;
    seconds: number;
    startsAt?: string;
    endsAt?: string;
};

const MAX_ITEMS = 30;
const MAX_CONTENT = 2048;
const MIN_SECONDS = 3;
const MAX_SECONDS = 120;

function localDateTime(iso?: string) {
    if (!iso) return '';
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) return '';
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function utcDateTime(value: string) {
    return value ? new Date(value).toISOString() : undefined;
}

function isMediaUrl(value: string) {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password;
    } catch {
        return false;
    }
}

export default function SignageEditor({ items, onSave, disabled = false }: {
    items: SignageItem[];
    onSave: (items: SignageItem[]) => Promise<void>;
    disabled?: boolean;
}) {
    const prefix = useId();
    const [draft, setDraft] = useState(items);
    const [published, setPublished] = useState(items);
    const [saving, setSaving] = useState(false);
    const [feedback, setFeedback] = useState<{ error: boolean; text: string }>();
    const dirty = JSON.stringify(draft) !== JSON.stringify(published);
    const locked = disabled || saving;
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone.replace(/_/g, ' ');

    function focus(field: string) {
        requestAnimationFrame(() => document.getElementById(`${prefix}-${field}`)?.focus());
    }

    function update(id: string, patch: Partial<SignageItem>) {
        setDraft(current => current.map(item => item.id === id ? { ...item, ...patch } : item));
        setFeedback(undefined);
    }

    function add() {
        if (draft.length >= MAX_ITEMS) return;
        const id = crypto.randomUUID();
        setDraft(current => [...current, { id, type: 'text', content: '', seconds: 10 }]);
        setFeedback(undefined);
        focus(`${id}-content`);
    }

    function move(index: number, offset: number) {
        const nextIndex = index + offset;
        if (nextIndex < 0 || nextIndex >= draft.length) return;
        const next = [...draft];
        const [item] = next.splice(index, 1);
        next.splice(nextIndex, 0, item);
        setDraft(next);
        setFeedback({ error: false, text: `Moved item to position ${nextIndex + 1}.` });
        focus(`${item.id}-heading`);
    }

    function remove(index: number) {
        const neighbor = draft[index + 1] ?? draft[index - 1];
        setDraft(current => current.filter((_, position) => position !== index));
        setFeedback({ error: false, text: `Removed item ${index + 1} from the draft.` });
        focus(neighbor ? `${neighbor.id}-heading` : 'add');
    }

    async function publish(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (locked || !dirty) return;
        const next = draft.map(item => ({ ...item, content: item.content.trim() }));
        for (const [index, item] of next.entries()) {
            if (!item.content || (item.type !== 'text' && !isMediaUrl(item.content))) {
                setFeedback({
                    error: true,
                    text: item.type === 'text'
                        ? `Enter a message for item ${index + 1}.`
                        : `Enter an HTTPS ${item.type} link without a username or password for item ${index + 1}.`,
                });
                focus(`${item.id}-content`);
                return;
            }
            if (item.startsAt && item.endsAt && Date.parse(item.startsAt) >= Date.parse(item.endsAt)) {
                setFeedback({ error: true, text: `The end time for item ${index + 1} must be after its start time.` });
                focus(`${item.id}-end`);
                return;
            }
        }

        setSaving(true);
        setFeedback(undefined);
        try {
            await onSave(next);
            setDraft(next);
            setPublished(next);
            setFeedback({ error: false, text: next.length ? 'Playlist published.' : 'Playlist cleared.' });
        } catch (error) {
            setFeedback({ error: true, text: error instanceof Error ? error.message : 'The playlist could not be published. Try again.' });
        } finally {
            setSaving(false);
        }
    }

    return (
        <form className="gov-stack signage-editor" aria-labelledby={`${prefix}-title`} onSubmit={publish}>
            <header className="signage-editor-header">
                <div>
                    <h2 id={`${prefix}-title`}>Signage playlist</h2>
                    <p>Items play in order. Add start and end times to control when each item can appear.</p>
                </div>
                <button id={`${prefix}-add`} type="button" className="gov-btn" disabled={locked || draft.length >= MAX_ITEMS} onClick={add}>Add item</button>
            </header>

            {draft.length === 0 && <p className="signage-editor-empty">Add a message, image, or video to show on this display.</p>}
            {draft.length >= MAX_ITEMS && <p className="signage-editor-message">This playlist has reached its 30-item limit.</p>}

            <ol className="signage-editor-list">
                {draft.map((item, index) => {
                    const itemId = `${prefix}-${item.id}`;
                    const contentLabel = item.type === 'text' ? 'Message' : `${item.type === 'image' ? 'Image' : 'Video'} URL`;
                    return (
                        <li key={item.id}>
                            <fieldset disabled={locked} aria-labelledby={`${itemId}-heading`}>
                                <div className="signage-item-header">
                                    <h3 id={`${itemId}-heading`} tabIndex={-1}>Item {index + 1}</h3>
                                    <div className="signage-item-actions">
                                        <button type="button" className="gov-btn gov-btn--compact" disabled={index === 0} onClick={() => move(index, -1)} aria-label={`Move item ${index + 1} up`}>Move up</button>
                                        <button type="button" className="gov-btn gov-btn--compact" disabled={index === draft.length - 1} onClick={() => move(index, 1)} aria-label={`Move item ${index + 1} down`}>Move down</button>
                                        <RemoveButton label={`Remove item ${index + 1}`} disabled={locked} tooltipSide="start" onClick={() => remove(index)} />
                                    </div>
                                </div>

                                <div className="signage-item-grid">
                                    <label>Content type
                                        <select className="gov-select" value={item.type} onChange={event => update(item.id, { type: event.target.value as SignageItem['type'] })}>
                                            <option value="text">Text</option>
                                            <option value="image">Image</option>
                                            <option value="video">Video</option>
                                        </select>
                                    </label>
                                    <label>Duration in seconds
                                        <input className="gov-input" type="number" min={MIN_SECONDS} max={MAX_SECONDS} required value={item.seconds || ''} onChange={event => update(item.id, { seconds: Number(event.target.value) })} />
                                    </label>
                                </div>

                                <label>{contentLabel}
                                    {item.type === 'text'
                                        ? <textarea className="gov-textarea" id={`${itemId}-content`} rows={3} maxLength={MAX_CONTENT} required value={item.content} onChange={event => update(item.id, { content: event.target.value })} />
                                        : <input className="gov-input" id={`${itemId}-content`} type="url" inputMode="url" maxLength={MAX_CONTENT} required value={item.content} onChange={event => update(item.id, { content: event.target.value })} />}
                                </label>

                                <details open={published.some(saved => saved.id === item.id && (saved.startsAt || saved.endsAt)) || undefined}>
                                    <summary>Schedule item</summary>
                                    <p>Times use {zone}. Leave either field blank to omit that limit.</p>
                                    <div className="signage-item-grid">
                                        <label>Starts at
                                            <input className="gov-input" type="datetime-local" value={localDateTime(item.startsAt)} onChange={event => update(item.id, { startsAt: utcDateTime(event.target.value) })} />
                                        </label>
                                        <label>Ends at
                                            <input className="gov-input" id={`${itemId}-end`} type="datetime-local" value={localDateTime(item.endsAt)} onChange={event => update(item.id, { endsAt: utcDateTime(event.target.value) })} />
                                        </label>
                                    </div>
                                </details>
                            </fieldset>
                        </li>
                    );
                })}
            </ol>

            {feedback && <p className="signage-editor-message" role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
            <footer className="signage-editor-actions">
                <button type="submit" className="gov-btn gov-btn--primary" disabled={locked || !dirty}>{saving ? 'Publishing…' : 'Publish playlist'}</button>
                {dirty && <button type="button" className="gov-btn gov-btn--ghost" disabled={locked} onClick={() => { setDraft(published); setFeedback(undefined); }}>Discard changes</button>}
            </footer>
        </form>
    );
}
