import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import PaymentPage, { PaymentProviderChoices, openCashfreeSubscription, prepareCashfreeSubscription } from './PaymentPage';

afterEach(() => vi.unstubAllGlobals());

it.each(['production', 'sandbox'] as const)('opens the documented Cashfree subscription SDK in %s mode', async mode => {
    const subscriptionsCheckout = vi.fn(async () => ({}));
    const checkout = vi.fn();
    const Cashfree = vi.fn(() => ({ subscriptionsCheckout, checkout }));
    vi.stubGlobal('window', { Cashfree });
    await openCashfreeSubscription('sub_session_test', mode);
    expect(Cashfree).toHaveBeenCalledWith({ mode });
    expect(subscriptionsCheckout).toHaveBeenCalledWith({ subsSessionId: 'sub_session_test', redirectTarget: '_self' });
    expect(checkout).not.toHaveBeenCalled();
});

it('handles subscription SDK errors without exposing provider diagnostics', async () => {
    vi.stubGlobal('window', { Cashfree: () => ({ subscriptionsCheckout: async () => ({ error: { message: 'private provider diagnostic' } }) }) });
    await expect(openCashfreeSubscription('sub_session_test', 'production')).rejects.toThrow('We couldn’t open Cashfree. Please try again.');
});

it('rejects an outdated SDK without falling back to the one-time checkout', async () => {
    const checkout = vi.fn();
    vi.stubGlobal('window', { Cashfree: () => ({ checkout }) });
    await expect(openCashfreeSubscription('sub_session_test', 'production')).rejects.toThrow('Refresh this page');
    expect(checkout).not.toHaveBeenCalled();
});

it('rejects a missing subscription session before SDK access', async () => {
    await expect(openCashfreeSubscription('', 'production')).rejects.toThrow('We couldn’t open Cashfree');
});

it('preflights subscription support without starting checkout, then reuses that client for immediate handoff', async () => {
    const subscriptionsCheckout = vi.fn(async () => ({}));
    const Cashfree = vi.fn(() => ({ subscriptionsCheckout }));
    vi.stubGlobal('window', { Cashfree });
    const ready = await prepareCashfreeSubscription('production');
    expect(subscriptionsCheckout).not.toHaveBeenCalled();
    await openCashfreeSubscription('subscription-session', 'production', ready);
    expect(Cashfree).toHaveBeenCalledTimes(1);
    expect(subscriptionsCheckout).toHaveBeenCalledWith({ subsSessionId: 'subscription-session', redirectTarget: '_self' });
});

it('rejects unknown provider mode before SDK or mandate creation', async () => {
    const Cashfree = vi.fn();
    vi.stubGlobal('window', { Cashfree });
    await expect(prepareCashfreeSubscription()).rejects.toThrow('We couldn’t open Cashfree');
    expect(Cashfree).not.toHaveBeenCalled();
});

it('removes a failed provider script so retry can load checkout successfully', async () => {
    const scripts: Array<{ onerror?: () => void; onload?: () => void; remove: () => void; setAttribute: () => void }> = [];
    const providerWindow = { setTimeout, clearTimeout, Cashfree: undefined as Window['Cashfree'] };
    vi.stubGlobal('window', providerWindow);
    vi.stubGlobal('document', {
        querySelector: () => null,
        createElement: () => {
            const script = { remove: vi.fn(), setAttribute: vi.fn() };
            scripts.push(script);
            return script;
        },
        head: { appendChild: vi.fn() },
    });
    const first = prepareCashfreeSubscription('production');
    scripts[0].onerror!();
    await expect(first).rejects.toThrow('Check your connection');
    expect(scripts[0].remove).toHaveBeenCalledOnce();
    const retry = prepareCashfreeSubscription('production');
    const subscriptionsCheckout = vi.fn();
    providerWindow.Cashfree = () => ({ subscriptionsCheckout });
    scripts[1].onload!();
    await expect(retry).resolves.toEqual({ subscriptionsCheckout });
    expect(scripts).toHaveLength(2);
});

const render = (url: string) => renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [url] }, createElement(PaymentPage)));
describe('payment selection', () => {
    it('shows the selected plan while live pricing and provider availability load', () => {
        const html = render('/payment?plan=Pro');
        expect(html).toContain('QS-VC Pro');
        expect(html).toContain('Review the monthly price, GST and renewal terms before continuing.');
        expect(html).toContain('Loading current price…');
        expect(html).toContain('Order summary');
        expect(html).toContain('Contact information');
        expect(html).not.toContain('payment-due-today');
        expect(html).toContain('Loading payment providers…');
        expect(html).toContain('role="status"');
    });
    it('explains that the fourteen-day trial is one-time and starts after provider confirmation', () => {
        const html = render('/payment?plan=Starter&trial=1');
        expect(html).toContain('Set up your Starter trial.');
        expect(html).not.toContain('payment-due-today');
        expect(html).toContain('One free 14-day trial per account.');
        expect(html).toContain('Your trial starts when recurring payments are approved and lasts at least 14 days.');
        expect(html).toContain('Choose a payment provider');
    });
    it('rejects unknown plans instead of inventing a price', () => {
        expect(render('/payment?plan=Other')).toContain('Choose a plan first.');
    });
});

describe('payment gateway choices', () => {
    const quote = { enabled: true, trialEnabled: true, currency: 'INR', baseAmount: '57.00', taxAmount: '10.26', totalAmount: '67.26' };
    const providers = {
        cashfree: { ...quote, mode: 'live' as const },
        razorpay: { ...quote, mode: 'test' as const },
        paypal: { ...quote, enabled: false, trialEnabled: false, mode: 'test' as const },
    };
    const choices = (available: ('cashfree' | 'razorpay' | 'paypal')[], loading = false) => renderToStaticMarkup(createElement(PaymentProviderChoices, {
        selected: 'cashfree', available, providers, loading, disabled: false, onSelect: () => {},
    }));
    const radio = (html: string, value: string) => html.match(/<input\b[^>]*>/g)!.find(tag => tag.includes(`value="${value}"`))!;

    it('keeps live Cashfree and test Razorpay selectable while showing PayPal as blocked', () => {
        const html = choices(['cashfree', 'razorpay']);
        expect(html).toContain('Cashfree UPI AutoPay');
        expect(html).toContain('BHIM');
        expect(html).toContain('>Live</span>');
        expect(html).toContain('>Test mode</span>');
        expect(html).toContain('PayPal');
        expect(html).toContain('>Unavailable</span>');
        expect(radio(html, 'cashfree')).toContain('checked');
        expect(radio(html, 'cashfree')).not.toContain('disabled');
        expect(radio(html, 'razorpay')).not.toContain('disabled');
        expect(radio(html, 'paypal')).toContain('disabled');
        expect(radio(html, 'paypal')).not.toContain('checked');
    });

    it('keeps all choices visible and disabled when no gateway is available', () => {
        const html = choices([]);
        for (const provider of ['cashfree', 'razorpay', 'paypal']) {
            expect(radio(html, provider)).toContain('disabled');
            expect(radio(html, provider)).not.toContain('checked');
        }
        expect(html.match(/Unavailable/g)).toHaveLength(3);
    });

    it('shows pending choices without claiming that checkout is ready', () => {
        const html = choices([], true);
        expect(html.match(/>Checking…<\/span>/g)).toHaveLength(3);
        expect(html).not.toContain('>Live</span>');
        expect(html).not.toContain('>Unavailable</span>');
    });

    it('keeps a configured test gateway blocked when its recurring checkout is not ready', () => {
        const html = choices(['cashfree']);
        expect(html).toContain('Test mode · Unavailable');
        expect(radio(html, 'razorpay')).toContain('disabled');
        expect(radio(html, 'cashfree')).not.toContain('disabled');
    });
});

describe('checkout expiry and confirmation boundaries', () => {
    const billing = { id: 'attempt', plan: 'pro' as const, status: 'pending', billingMode: 'subscription' as const, currentPeriodEnd: null };
    it('does not confirm access from a provider callback, pending status or an old upgrade plan', async () => {
        const { hasConfirmedCheckoutAccess } = await import('./PaymentPage');
        expect(hasConfirmedCheckoutAccess(billing, { status: 'paid_active', plan: 'pro' }, 'pro', false)).toBe(false);
        expect(hasConfirmedCheckoutAccess({ ...billing, status: 'active' }, { status: 'paid_active', plan: 'starter' }, 'pro', false)).toBe(false);
        expect(hasConfirmedCheckoutAccess({ ...billing, status: 'active', plan: 'starter' }, { status: 'paid_active', plan: 'pro' }, 'pro', false)).toBe(false);
        expect(hasConfirmedCheckoutAccess({ ...billing, status: 'active' }, { status: 'paid_active', plan: 'pro' }, 'pro', false)).toBe(true);
    });
    it('confirms a trial mandate only when server authorization and exact trial entitlement agree', async () => {
        const { hasConfirmedCheckoutAccess } = await import('./PaymentPage');
        expect(hasConfirmedCheckoutAccess({ ...billing, authorizationPending: true }, { status: 'trial_active', plan: 'pro_trial' }, 'pro', true)).toBe(true);
        expect(hasConfirmedCheckoutAccess(billing, { status: 'trial_active', plan: 'pro_trial' }, 'pro', true)).toBe(false);
        expect(hasConfirmedCheckoutAccess({ ...billing, status: 'expired' }, { status: 'trial_active', plan: 'pro_trial' }, 'pro', true)).toBe(false);
    });
    it('closes the actual Razorpay handle at the absolute remaining deadline, then reconciles', async () => {
        vi.useFakeTimers();
        try {
            const { armRazorpayExpiry } = await import('./PaymentPage');
            vi.stubGlobal('window', { setTimeout, clearTimeout });
            vi.setSystemTime(1000);
            const close = vi.fn(); const reconcile = vi.fn();
            armRazorpayExpiry({ close }, 31000, reconcile);
            await vi.advanceTimersByTimeAsync(29999);
            expect(close).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            expect(close).toHaveBeenCalledOnce();
            expect(reconcile).toHaveBeenCalledOnce();
        } finally { vi.useRealTimers(); }
    });
    it('can cancel the modal timer on dismiss without marking payment failed', async () => {
        vi.useFakeTimers();
        try {
            const { armRazorpayExpiry } = await import('./PaymentPage');
            vi.stubGlobal('window', { setTimeout, clearTimeout });
            const close = vi.fn(); const reconcile = vi.fn();
            const timer = armRazorpayExpiry({ close }, Date.now() + 180000, reconcile);
            clearTimeout(timer);
            await vi.advanceTimersByTimeAsync(180001);
            expect(close).not.toHaveBeenCalled();
            expect(reconcile).not.toHaveBeenCalled();
        } finally { vi.useRealTimers(); }
    });
});


it('leaves verifying after confirmed pending-checkout cancellation while preserving cancelled paid-period access', async () => {
    const { checkoutPhaseAfterStatus } = await import('./PaymentPage');
    const cancelled = { id: 'attempt', plan: 'pro' as const, status: 'cancelled', billingMode: 'subscription' as const, currentPeriodEnd: null };
    expect(checkoutPhaseAfterStatus('verifying', cancelled)).toBe('dismissed');
    expect(checkoutPhaseAfterStatus('confirmed', { ...cancelled, currentPeriodEnd: '2026-12-15T00:00:00Z' })).toBe('confirmed');
    expect(checkoutPhaseAfterStatus('verifying', { ...cancelled, status: 'pending', authorizationPending: true })).toBe('verifying');
});

describe('billing term switcher, justification, currency pills, and comparison drawer', () => {
    it('renders one-month, monthly, and 1-year prepaid options with plan justification', () => {
        const html = render('/payment?plan=Business&billing=annual_prepaid');
        expect(html).toContain('1 Month Pass');
        expect(html).toContain('Monthly');
        expect(html).toContain('1 Year');
        expect(html).toContain('1 full year (365 days)');
        expect(html).toContain('Best for:');
        expect(html).toContain('50 GiB cloud recording storage per user');
        expect(html).toContain('Compare QS-VC with Google Meet, Zoho, Zoom &amp; Teams');
        expect(html).toContain('One-time payment for 365 days of access.');
    });

    it('renders direct vs settlement currency badges on payment providers', () => {
        const quote = { enabled: true, trialEnabled: false, currency: 'USD', baseAmount: '10.00', taxAmount: '1.80', totalAmount: '11.80' };
        const html = renderToStaticMarkup(createElement(PaymentProviderChoices, {
            selected: 'razorpay',
            available: ['cashfree', 'razorpay'],
            providers: {
                cashfree: { ...quote, currency: 'INR', mode: 'live' },
                razorpay: { ...quote, currency: 'USD', mode: 'test' },
                paypal: { ...quote, enabled: false, mode: 'test' },
            },
            loading: false,
            disabled: false,
            billingMode: 'one_time',
            selectedCurrency: 'USD',
            onSelect: () => {},
        }));
        expect(html).toContain('Charges in USD');
        expect(html).toContain('Settles in INR');
    });
});
