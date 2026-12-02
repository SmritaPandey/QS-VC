import { useEffect, useState, type FormEvent } from 'react';
import { BRANDING_API, DEFAULT_BRANDING, prepareBrandLogo, type OrganisationBranding as Branding } from '../lib/branding';
import { clearSession, getToken } from '../lib/session';
import TenantBrand from './TenantBrand';
import '../styles/organisation-branding.css';

function normalizeBranding(raw: unknown): Branding {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const accent = typeof obj.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(obj.accent) ? obj.accent : DEFAULT_BRANDING.accent;
    return {
        organisationName: typeof obj.organisationName === 'string' ? obj.organisationName : DEFAULT_BRANDING.organisationName,
        accent,
        logoDataUrl: typeof obj.logoDataUrl === 'string' && obj.logoDataUrl.startsWith('data:image/') ? obj.logoDataUrl : null,
    };
}

export default function OrganisationBranding() {
    const [branding, setBranding] = useState<Branding>(DEFAULT_BRANDING);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const headersFor = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

    useEffect(() => {
        const controller = new AbortController();
        const token = getToken();
        void fetch(BRANDING_API, {
            headers: headersFor(token),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
            cache: 'no-store',
        }).then(async response => {
            if (controller.signal.aborted || getToken() !== token) return;
            if (response.status === 401) { clearSession(token); return; }
            if (!response.ok) throw new Error('Organisation branding could not be loaded.');
            const value = await response.json().catch(() => null);
            if (!controller.signal.aborted && value) setBranding(normalizeBranding(value));
        }).catch(cause => {
            if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Organisation branding could not be loaded.');
        }).finally(() => {
            if (!controller.signal.aborted) setLoading(false);
        });
        return () => controller.abort();
    }, []);

    async function save(event: FormEvent) {
        event.preventDefault(); if (busy || loading) return;
        const token = getToken();
        setBusy(true); setError(''); setNotice('');
        try {
            const response = await fetch(BRANDING_API, {
                method: 'PATCH',
                headers: headersFor(token),
                body: JSON.stringify(branding),
                signal: AbortSignal.timeout(8000),
            });
            if (getToken() !== token) return;
            if (response.status === 401) { clearSession(token); return; }
            const value = await response.json().catch(() => null);
            if (!response.ok) throw new Error((value && typeof value.error === 'string' && value.error) || 'Branding could not be saved.');
            setBranding(normalizeBranding(value));
            setNotice('Branding saved. New meeting and prejoin pages will use this identity.');
        } catch (cause) { setError(cause instanceof Error ? cause.message : 'Branding could not be saved.'); }
        finally { setBusy(false); }
    }

    return (
        <section className="system-section organisation-branding" aria-labelledby="organisation-branding-title">
            <header>
                <h2 id="organisation-branding-title">Organisation branding</h2>
                <p>Set the identity shown in your organisation’s meeting and prejoin pages. Logos stay inside this service.</p>
            </header>
            {loading && <p role="status">Loading branding…</p>}
            {error && <p className="admin-inline-status is-error" role="alert">{error}</p>}
            {notice && <p className="admin-inline-status is-success" role="status">{notice}</p>}
            <form onSubmit={event => { void save(event); }}>
                <fieldset disabled={loading || busy}>
                    <legend className="sr-only">Meeting branding</legend>
                    <label htmlFor="organisation-brand-name">
                        Organisation name
                        <input id="organisation-brand-name" required maxLength={80} value={branding.organisationName} onChange={event => setBranding(current => ({ ...current, organisationName: event.target.value }))} />
                    </label>
                    <label htmlFor="organisation-brand-logo">
                        Logo image
                        <input id="organisation-brand-logo" type="file" accept="image/png,image/jpeg,image/webp" onChange={event => {
                            const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
                            setBusy(true); setError(''); setNotice('');
                            void prepareBrandLogo(file).then(logoDataUrl => setBranding(current => ({ ...current, logoDataUrl }))).catch(cause => setError(cause instanceof Error ? cause.message : 'Logo could not be read.')).finally(() => setBusy(false));
                        }} />
                    </label>
                    <p className="branding-help">PNG, JPEG or WebP, up to 2 MB. Images are resized and saved as a small PNG. External image links are not used.</p>
                    {branding.logoDataUrl && (
                        <button type="button" className="admin-btn admin-btn--secondary" onClick={() => setBranding(current => ({ ...current, logoDataUrl: null }))}>
                            Remove logo
                        </button>
                    )}
                    <label htmlFor="organisation-brand-accent">
                        Accent colour
                        <input id="organisation-brand-accent" type="color" value={branding.accent} onChange={event => setBranding(current => ({ ...current, accent: event.target.value }))} />
                    </label>
                    <p className="branding-help">The accent decorates the identity mark. Meeting text and controls keep their accessible theme colours.</p>
                    <div className="branding-preview" aria-label="Meeting identity preview"><TenantBrand branding={branding} /></div>
                    <button type="submit" className="admin-btn admin-btn--primary">{busy ? 'Saving…' : 'Save branding'}</button>
                </fieldset>
            </form>
        </section>
    );
}
