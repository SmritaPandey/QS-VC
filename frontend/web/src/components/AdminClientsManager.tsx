import { useCallback, useEffect, useMemo, useState, type CSSProperties, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { prepareBrandLogo } from '../lib/branding';
import {
    CLIENT_ICON_OPTIONS,
    ClientIndustryGlyph,
    INDUSTRY_PRESETS,
    type ShowcaseClient,
} from '../lib/showcase-clients';
import { authFetchJson, InlineConfirmButton, StatusBanners } from './GovernanceUi';
import '../styles/governance-workspaces.css';

type ClientDraft = {
    name: string;
    industry: string;
    tagline: string;
    iconName: string;
    logoDataUrl: string | null;
    accentColor: string;
    websiteUrl: string;
    sortOrder: number;
    isActive: boolean;
};

function makeEmptyDraft(nextOrder = 70): ClientDraft {
    return {
        name: '',
        industry: 'Technology & AI',
        tagline: '',
        iconName: 'rocket_launch',
        logoDataUrl: null,
        accentColor: '#2563eb',
        websiteUrl: '',
        sortOrder: nextOrder,
        isActive: true,
    };
}

export default function AdminClientsManager() {
    const [clients, setClients] = useState<ShowcaseClient[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [busyId, setBusyId] = useState<string | null>(null);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [search, setSearch] = useState('');
    const [editingId, setEditingId] = useState<string | null>(null);
    const [draft, setDraft] = useState<ClientDraft>(() => makeEmptyDraft(70));

    const loadClients = useCallback(async () => {
        setLoading(true);
        try {
            const data = await authFetchJson<{ clients: ShowcaseClient[] }>('/api/auth/admin/showcase-clients');
            const list = Array.isArray(data.clients) ? data.clients : [];
            setClients(list);
            const maxOrder = list.reduce((max, item) => Math.max(max, item.sortOrder), 0);
            setDraft(prev => (editingId ? prev : { ...prev, sortOrder: prev.name ? prev.sortOrder : maxOrder + 10 }));
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to load showcase clients.');
        } finally {
            setLoading(false);
        }
    }, [editingId]);

    useEffect(() => {
        void loadClients();
    }, [loadClients]);

    const applyPreset = (preset: (typeof INDUSTRY_PRESETS)[number]) => {
        setDraft(prev => {
            const isSampleTagline = !prev.tagline.trim() || INDUSTRY_PRESETS.some(p => p.sampleTagline === prev.tagline);
            return {
                ...prev,
                industry: preset.industry,
                iconName: preset.iconName,
                accentColor: preset.accentColor,
                tagline: isSampleTagline ? preset.sampleTagline : prev.tagline,
            };
        });
    };

    const handleLogoUpload = async (files: FileList | null) => {
        const file = files?.[0];
        if (!file) return;
        setError('');
        try {
            const dataUrl = await prepareBrandLogo(file);
            setDraft(prev => ({ ...prev, logoDataUrl: dataUrl }));
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not process logo image. Use PNG, JPEG, or WebP.');
        }
    };

    const resetForm = (listSnapshot = clients) => {
        const nextOrder = listSnapshot.reduce((max, item) => Math.max(max, item.sortOrder), 0) + 10;
        setEditingId(null);
        setDraft(makeEmptyDraft(nextOrder));
    };

    const handleSubmit = async (event: FormEvent) => {
        event.preventDefault();
        setError('');
        setNotice('');

        if (draft.name.trim().length < 2) {
            setError('Enter a client or organisation name (at least 2 characters).');
            return;
        }
        if (draft.industry.trim().length < 2) {
            setError('Enter or choose an industry genre.');
            return;
        }

        setSaving(true);
        try {
            const payload = {
                name: draft.name.trim(),
                industry: draft.industry.trim(),
                tagline: draft.tagline.trim(),
                iconName: draft.iconName,
                logoDataUrl: draft.logoDataUrl,
                accentColor: draft.accentColor,
                websiteUrl: draft.websiteUrl.trim() || null,
                sortOrder: Number.isFinite(Number(draft.sortOrder)) ? Number(draft.sortOrder) : 0,
                isActive: draft.isActive,
            };

            if (editingId) {
                const updated = await authFetchJson<{ client: ShowcaseClient }>(`/api/auth/admin/showcase-clients/${editingId}`, {
                    method: 'PATCH',
                    body: JSON.stringify(payload),
                });
                const nextList = clients.map(item => (item.id === editingId ? updated.client : item));
                nextList.sort((a, b) => a.sortOrder - b.sortOrder);
                setClients(nextList);
                setNotice(`Updated "${updated.client.name}" in the homepage orbital directory.`);
                resetForm(nextList);
            } else {
                const created = await authFetchJson<{ client: ShowcaseClient }>('/api/auth/admin/showcase-clients', {
                    method: 'POST',
                    body: JSON.stringify(payload),
                });
                const nextList = [...clients, created.client].sort((a, b) => a.sortOrder - b.sortOrder);
                setClients(nextList);
                setNotice(`Added "${created.client.name}" (${created.client.industry}) to the homepage orbital frame.`);
                resetForm(nextList);
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to save showcase client.');
        } finally {
            setSaving(false);
        }
    };

    const handleToggleVisibility = async (client: ShowcaseClient) => {
        setBusyId(client.id);
        setError('');
        setNotice('');
        try {
            const updated = await authFetchJson<{ client: ShowcaseClient }>(`/api/auth/admin/showcase-clients/${client.id}`, {
                method: 'PATCH',
                body: JSON.stringify({ isActive: !client.isActive }),
            });
            setClients(prev => prev.map(item => (item.id === client.id ? updated.client : item)));
            setNotice(updated.client.isActive
                ? `"${updated.client.name}" is now visible on the homepage.`
                : `"${updated.client.name}" is hidden from the homepage.`);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to update visibility.');
        } finally {
            setBusyId(null);
        }
    };

    const handleNudgeOrder = async (client: ShowcaseClient, delta: number) => {
        setBusyId(client.id);
        setError('');
        try {
            const updated = await authFetchJson<{ client: ShowcaseClient }>(`/api/auth/admin/showcase-clients/${client.id}`, {
                method: 'PATCH',
                body: JSON.stringify({ sortOrder: client.sortOrder + delta }),
            });
            setClients(prev =>
                prev.map(item => (item.id === client.id ? updated.client : item))
                    .sort((a, b) => a.sortOrder - b.sortOrder),
            );
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to reorder client.');
        } finally {
            setBusyId(null);
        }
    };

    const handleDeleteClient = async (client: ShowcaseClient) => {
        setBusyId(client.id);
        setError('');
        setNotice('');
        try {
            await authFetchJson(`/api/auth/admin/showcase-clients/${client.id}`, {
                method: 'DELETE',
            });
            const nextList = clients.filter(item => item.id !== client.id);
            setClients(nextList);
            if (editingId === client.id) resetForm(nextList);
            setNotice(`Permanently removed "${client.name}" from the database.`);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unable to remove client.');
        } finally {
            setBusyId(null);
        }
    };

    const startEditing = (client: ShowcaseClient) => {
        setEditingId(client.id);
        setDraft({
            name: client.name,
            industry: client.industry,
            tagline: client.tagline,
            iconName: client.iconName,
            logoDataUrl: client.logoDataUrl,
            accentColor: client.accentColor,
            websiteUrl: client.websiteUrl || '',
            sortOrder: client.sortOrder,
            isActive: client.isActive,
        });
        setError('');
        setNotice('');
    };

    const filteredClients = useMemo(() => {
        const needle = search.trim().toLowerCase();
        if (!needle) return clients;
        return clients.filter(c =>
            c.name.toLowerCase().includes(needle)
            || c.industry.toLowerCase().includes(needle)
            || c.tagline.toLowerCase().includes(needle),
        );
    }, [clients, search]);

    const visibleCount = clients.filter(c => c.isActive).length;

    return (
        <div className="admin-clients-manager">
            <div className="tab-header">
                <div>
                    <h2>Customers &amp; clients showcase</h2>
                    <p>
                        Manage the client and customer icons orbiting the interactive Mady hub on the public homepage.
                        Connect organisations across any industry in seconds.
                    </p>
                </div>
                <div className="admin-users-header-actions">
                    <span className="badge">
                        {visibleCount} live / {clients.length} total
                    </span>
                    <Link className="admin-btn admin-btn--secondary admin-btn--compact" to="/#clients">
                        Preview homepage orbit
                    </Link>
                </div>
            </div>

            <StatusBanners
                error={error}
                notice={notice}
                onClearError={() => setError('')}
                onClearNotice={() => setNotice('')}
            />

            <div className="gov-card admin-clients-composer">
                <div className="gov-card-head">
                    <div>
                        <span className="gov-kicker">{editingId ? 'Edit client record' : 'Quick add client'}</span>
                        <h3>{editingId ? `Update ${draft.name || 'client'}` : 'Add new client to homepage orbit'}</h3>
                    </div>
                    <div className="admin-clients-live-preview">
                        <span className="admin-clients-preview-label">Homepage node preview</span>
                        <div
                            className="admin-clients-preview-pill"
                            style={{ '--client-accent': draft.accentColor } as CSSProperties}
                        >
                            <span className="admin-clients-preview-badge">
                                {draft.logoDataUrl ? (
                                    <img src={draft.logoDataUrl} alt="" />
                                ) : (
                                    <ClientIndustryGlyph iconName={draft.iconName} size={20} />
                                )}
                            </span>
                            <span>
                                <strong>{draft.name.trim() || 'Client name'}</strong>
                                <small>{draft.industry.trim() || 'Industry genre'}</small>
                            </span>
                        </div>
                    </div>
                </div>

                <div className="admin-clients-presets">
                    <span className="admin-clients-presets-label">1-click industry preset:</span>
                    <div className="admin-clients-preset-chips">
                        {INDUSTRY_PRESETS.map(preset => (
                            <button
                                key={preset.industry}
                                type="button"
                                className={`admin-clients-preset-chip ${draft.industry === preset.industry ? 'is-active' : ''}`}
                                style={{ '--preset-accent': preset.accentColor } as CSSProperties}
                                onClick={() => applyPreset(preset)}
                            >
                                <ClientIndustryGlyph iconName={preset.iconName} size={15} />
                                <span>{preset.industry}</span>
                            </button>
                        ))}
                    </div>
                </div>

                <form onSubmit={handleSubmit} className="admin-clients-form">
                    <div className="gov-form-grid">
                        <label className="gov-field">
                            <span>Client or organisation name *</span>
                            <input
                                type="text"
                                className="gov-input"
                                value={draft.name}
                                onChange={e => setDraft(prev => ({ ...prev, name: e.target.value }))}
                                placeholder="e.g. State Reserve Bank or Zenith Hospitals"
                                maxLength={100}
                                required
                            />
                        </label>

                        <label className="gov-field">
                            <span>Industry / genre *</span>
                            <input
                                type="text"
                                className="gov-input"
                                value={draft.industry}
                                onChange={e => setDraft(prev => ({ ...prev, industry: e.target.value }))}
                                placeholder="e.g. FinTech & Banking"
                                maxLength={80}
                                required
                            />
                        </label>

                        <label className="gov-field admin-clients-field-wide">
                            <span>Short connection tagline</span>
                            <input
                                type="text"
                                className="gov-input"
                                value={draft.tagline}
                                onChange={e => setDraft(prev => ({ ...prev, tagline: e.target.value }))}
                                placeholder="How Mady / QS-VC connects this customer across teams"
                                maxLength={240}
                            />
                        </label>

                        <label className="gov-field">
                            <span>Website URL (optional https://)</span>
                            <input
                                type="url"
                                className="gov-input"
                                value={draft.websiteUrl}
                                onChange={e => setDraft(prev => ({ ...prev, websiteUrl: e.target.value }))}
                                placeholder="https://example.org"
                                maxLength={512}
                            />
                        </label>

                        <div className="admin-clients-compact-fields">
                            <label className="gov-field">
                                <span>Accent color</span>
                                <div className="admin-clients-color-row">
                                    <input
                                        type="color"
                                        aria-label="Client accent color"
                                        value={draft.accentColor}
                                        onChange={e => setDraft(prev => ({ ...prev, accentColor: e.target.value }))}
                                    />
                                    <code>{draft.accentColor}</code>
                                </div>
                            </label>

                            <label className="gov-field">
                                <span>Orbit order</span>
                                <input
                                    type="number"
                                    className="gov-input"
                                    value={draft.sortOrder}
                                    onChange={e => setDraft(prev => ({ ...prev, sortOrder: Number(e.target.value) || 0 }))}
                                    min={-1000}
                                    max={10000}
                                />
                            </label>
                        </div>
                    </div>

                    <div className="admin-clients-visual-row">
                        <div>
                            <span className="admin-clients-field-label">Or pick a vector industry icon</span>
                            <div className="admin-clients-icon-grid" role="group" aria-label="Choose industry icon">
                                {CLIENT_ICON_OPTIONS.map(option => {
                                    const selected = draft.iconName === option.id && !draft.logoDataUrl;
                                    return (
                                        <button
                                            key={option.id}
                                            type="button"
                                            title={option.label}
                                            aria-label={option.label}
                                            aria-pressed={selected}
                                            className={`admin-clients-icon-btn ${selected ? 'is-selected' : ''}`}
                                            onClick={() => setDraft(prev => ({ ...prev, iconName: option.id, logoDataUrl: null }))}
                                        >
                                            <ClientIndustryGlyph iconName={option.id} size={18} />
                                        </button>
                                    );
                                })}
                            </div>
                        </div>

                        <div className="admin-clients-upload-box">
                            <span className="admin-clients-field-label">Or upload client logo (PNG / JPEG / WebP)</span>
                            <div className="admin-clients-upload-actions">
                                <label className="gov-btn gov-btn--compact">
                                    Upload logo
                                    <input
                                        type="file"
                                        accept="image/png,image/jpeg,image/webp"
                                        className="sr-only"
                                        onChange={e => void handleLogoUpload(e.target.files)}
                                    />
                                </label>
                                {draft.logoDataUrl && (
                                    <button
                                        type="button"
                                        className="gov-btn gov-btn--compact gov-btn--ghost"
                                        onClick={() => setDraft(prev => ({ ...prev, logoDataUrl: null }))}
                                    >
                                        Use vector icon instead
                                    </button>
                                )}
                            </div>
                        </div>
                    </div>

                    <div className="admin-clients-submit-row">
                        <label className="gov-check-label">
                            <input
                                type="checkbox"
                                checked={draft.isActive}
                                onChange={e => setDraft(prev => ({ ...prev, isActive: e.target.checked }))}
                            />
                            <span>Publish immediately on homepage</span>
                        </label>

                        <div className="gov-actions-row">
                            {editingId && (
                                <button
                                    type="button"
                                    className="gov-btn gov-btn--ghost"
                                    disabled={saving}
                                    onClick={() => resetForm()}
                                >
                                    Cancel edit
                                </button>
                            )}
                            <button type="submit" className="gov-btn gov-btn--primary" disabled={saving}>
                                {saving ? 'Saving…' : editingId ? 'Save client changes' : 'Add client to homepage'}
                            </button>
                        </div>
                    </div>
                </form>
            </div>

            <div className="gov-card">
                <div className="gov-card-head">
                    <div>
                        <span className="gov-kicker">Database directory</span>
                        <h3>Configured clients ({clients.length})</h3>
                    </div>
                    <input
                        type="search"
                        className="gov-input admin-clients-search"
                        placeholder="Search client or industry…"
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                        aria-label="Search configured showcase clients"
                    />
                </div>

                {loading ? (
                    <p className="gov-subtitle">Loading showcase clients…</p>
                ) : filteredClients.length === 0 ? (
                    <p className="gov-subtitle">
                        {clients.length === 0
                            ? 'No clients saved in the database yet. Use Quick add client above to publish your first one.'
                            : 'No clients match your search filter.'}
                    </p>
                ) : (
                    <div className="admin-clients-list" role="list">
                        {filteredClients.map(client => {
                            const isBusy = busyId === client.id;
                            return (
                                <div
                                    key={client.id}
                                    role="listitem"
                                    className={`admin-clients-row ${!client.isActive ? 'is-hidden' : ''}`}
                                    style={{ '--client-accent': client.accentColor } as CSSProperties}
                                >
                                    <div className="admin-clients-row-main">
                                        <span className="admin-clients-preview-badge">
                                            {client.logoDataUrl ? (
                                                <img src={client.logoDataUrl} alt="" />
                                            ) : (
                                                <ClientIndustryGlyph iconName={client.iconName} size={20} />
                                            )}
                                        </span>
                                        <div className="admin-clients-row-text">
                                            <div className="admin-clients-row-title">
                                                <strong>{client.name}</strong>
                                                <span className="gov-badge gov-badge--accent">{client.industry}</span>
                                                <span className={`gov-badge ${client.isActive ? 'gov-badge--success' : 'gov-badge--warn'}`}>
                                                    {client.isActive ? 'Visible on homepage' : 'Hidden draft'}
                                                </span>
                                            </div>
                                            {client.tagline && <p>{client.tagline}</p>}
                                            <div className="admin-clients-row-meta">
                                                <span>Order #{client.sortOrder}</span>
                                                {client.websiteUrl && (
                                                    <a href={client.websiteUrl} target="_blank" rel="noopener noreferrer">
                                                        {client.websiteUrl}
                                                    </a>
                                                )}
                                            </div>
                                        </div>
                                    </div>

                                    <div className="admin-clients-row-actions">
                                        <button
                                            type="button"
                                            className="gov-btn gov-btn--compact gov-btn--ghost"
                                            disabled={isBusy}
                                            title="Move earlier in orbit"
                                            onClick={() => void handleNudgeOrder(client, -10)}
                                        >
                                            Earlier
                                        </button>
                                        <button
                                            type="button"
                                            className="gov-btn gov-btn--compact gov-btn--ghost"
                                            disabled={isBusy}
                                            title="Move later in orbit"
                                            onClick={() => void handleNudgeOrder(client, 10)}
                                        >
                                            Later
                                        </button>
                                        <button
                                            type="button"
                                            className="gov-btn gov-btn--compact"
                                            disabled={isBusy}
                                            onClick={() => startEditing(client)}
                                        >
                                            Edit
                                        </button>
                                        <button
                                            type="button"
                                            className="gov-btn gov-btn--compact"
                                            disabled={isBusy}
                                            onClick={() => void handleToggleVisibility(client)}
                                        >
                                            {client.isActive ? 'Hide' : 'Show'}
                                        </button>
                                        <InlineConfirmButton
                                            label="Remove"
                                            removeLabel={`Remove ${client.name}`}
                                            confirmLabel="Delete from DB"
                                            busy={isBusy}
                                            onConfirm={() => void handleDeleteClient(client)}
                                        />
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        </div>
    );
}
