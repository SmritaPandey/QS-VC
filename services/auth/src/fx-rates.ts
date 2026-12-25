import { SUPPORTED_CURRENCIES, type SupportedCurrency } from '../../../shared/payment-pricing.mjs';

export type FxSnapshot = {
    base: 'INR';
    quote: SupportedCurrency;
    rate: number;
    date: string | null;
    source: 'identity' | 'configured' | 'ecb-frankfurter' | 'unavailable';
};

type CachedRates = {
    rates: Partial<Record<SupportedCurrency, number>>;
    dates: Partial<Record<SupportedCurrency, string>>;
    latestDate: string;
    fetchedAt: number;
};

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const RETRY_DELAY_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const SUPPORTED_SET = new Set<string>(SUPPORTED_CURRENCIES);

let memoryCache: CachedRates | null = null;
let pendingFetch: Promise<CachedRates | null> | null = null;
let retryAfter = 0;

export function normalizeCurrency(raw: unknown): SupportedCurrency {
    if (typeof raw !== 'string') return 'INR';
    const upper = raw.trim().toUpperCase();
    return SUPPORTED_SET.has(upper) ? upper as SupportedCurrency : 'INR';
}

export function currencyMinorDigits(currency: string): number {
    try {
        return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
    } catch {
        return 2;
    }
}

export function convertMinorAmount(amountMinor: number, fromCurrency: string, toCurrency: string, inrToFromRate: number, inrToToRate: number): number {
    if (fromCurrency === toCurrency) return amountMinor;
    const fromDigits = currencyMinorDigits(fromCurrency);
    const toDigits = currencyMinorDigits(toCurrency);
    const majorFrom = amountMinor / (10 ** fromDigits);
    const majorInr = fromCurrency === 'INR' ? majorFrom : majorFrom / inrToFromRate;
    const majorTo = toCurrency === 'INR' ? majorInr : majorInr * inrToToRate;
    return Math.max(1, Math.round(majorTo * (10 ** toDigits)));
}

function readConfiguredRates(): CachedRates | null {
    const raw = process.env.PAYMENT_FX_RATES_JSON;
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        const rates: Partial<Record<SupportedCurrency, number>> = { INR: 1 };
        const dates: Partial<Record<SupportedCurrency, string>> = {};
        const today = new Date().toISOString().slice(0, 10);
        for (const code of SUPPORTED_CURRENCIES) {
            if (code === 'INR') continue;
            const value = parsed[code];
            if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
                rates[code] = value;
                dates[code] = typeof parsed.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : today;
            }
        }
        return Object.keys(rates).length > 1 ? { rates, dates, latestDate: today, fetchedAt: Date.now() } : null;
    } catch {
        return null;
    }
}

async function fetchFrankfurterRates(): Promise<CachedRates | null> {
    if (process.env.QSVC_DEPLOYMENT === 'onprem' || process.env.DISABLE_LIVE_FX_RATES === 'true') return null;
    if (pendingFetch) return pendingFetch;
    const quotes = SUPPORTED_CURRENCIES.filter(code => code !== 'INR').join(',');
    pendingFetch = fetch(`https://api.frankfurter.dev/v2/rates?base=INR&quotes=${encodeURIComponent(quotes)}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    }).then(async response => {
        if (!response.ok) return null;
        const rows = await response.json().catch(() => null);
        if (!Array.isArray(rows) || rows.length === 0) return null;
        const rates: Partial<Record<SupportedCurrency, number>> = { INR: 1 };
        const dates: Partial<Record<SupportedCurrency, string>> = {};
        let latestDate = '';
        for (const row of rows) {
            if (row?.base !== 'INR' || typeof row?.quote !== 'string' || !SUPPORTED_SET.has(row.quote)
                || row.quote === 'INR' || typeof row?.rate !== 'number' || !Number.isFinite(row.rate) || row.rate <= 0
                || typeof row?.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) continue;
            rates[row.quote as SupportedCurrency] = row.rate;
            dates[row.quote as SupportedCurrency] = row.date;
            if (row.date > latestDate) latestDate = row.date;
        }
        if (!latestDate || Object.keys(rates).length < 2) return null;
        const next: CachedRates = { rates, dates, latestDate, fetchedAt: Date.now() };
        memoryCache = next;
        retryAfter = 0;
        return next;
    }).catch(() => {
        retryAfter = Date.now() + RETRY_DELAY_MS;
        return null;
    }).finally(() => {
        pendingFetch = null;
    });
    return pendingFetch;
}

export async function resolveInrFxRate(quote: SupportedCurrency): Promise<FxSnapshot> {
    if (quote === 'INR') {
        return { base: 'INR', quote: 'INR', rate: 1, date: new Date().toISOString().slice(0, 10), source: 'identity' };
    }
    const configured = readConfiguredRates();
    if (configured?.rates[quote]) {
        return {
            base: 'INR',
            quote,
            rate: configured.rates[quote]!,
            date: configured.dates[quote] || configured.latestDate,
            source: 'configured',
        };
    }
    if (memoryCache?.rates[quote] && Date.now() - memoryCache.fetchedAt < CACHE_TTL_MS) {
        return {
            base: 'INR',
            quote,
            rate: memoryCache.rates[quote]!,
            date: memoryCache.dates[quote] || memoryCache.latestDate,
            source: 'ecb-frankfurter',
        };
    }
    if (Date.now() >= retryAfter) {
        const fresh = await fetchFrankfurterRates();
        if (fresh?.rates[quote]) {
            return {
                base: 'INR',
                quote,
                rate: fresh.rates[quote]!,
                date: fresh.dates[quote] || fresh.latestDate,
                source: 'ecb-frankfurter',
            };
        }
    }
    if (memoryCache?.rates[quote]) {
        return {
            base: 'INR',
            quote,
            rate: memoryCache.rates[quote]!,
            date: memoryCache.dates[quote] || memoryCache.latestDate,
            source: 'ecb-frankfurter',
        };
    }
    return { base: 'INR', quote: 'INR', rate: 1, date: null, source: 'unavailable' };
}

/** Resolve INR->currency for any currency code (including configured PayPal settlement currency). */
export async function resolvePairRate(currency: SupportedCurrency): Promise<{ rate: number; date: string | null; source: FxSnapshot['source'] }> {
    const snap = await resolveInrFxRate(currency);
    if (snap.quote !== currency) return { rate: 0, date: null, source: 'unavailable' };
    return { rate: snap.rate, date: snap.date, source: snap.source };
}
