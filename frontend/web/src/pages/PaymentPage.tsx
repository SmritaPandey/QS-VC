import SelectionInput from '../components/SelectionInput';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import CheckoutProgress, { calibrateCheckoutClock, type CheckoutClock, type CheckoutPhase } from '../components/CheckoutProgress';
import SiteNav from '../components/SiteNav';
import SiteFooter from '../components/SiteFooter';
import CurrencyRateSelector from '../components/CurrencyRateSelector';
import PlatformComparisonTable from '../components/PlatformComparisonTable';
import PLAN_LEVEL from '../../../../shared/plan-levels.json';
import {
    BILLING_PERIODS,
    TRIAL_DAYS,
    getAnnualSavingsMinor,
    isOneTimeBilling,
    type BillingPeriod,
    type PaidPlanKey,
} from '../../../../shared/payment-pricing.mjs';
import { BILLING_TERM_INFO, PLAN_JUSTIFICATIONS, PRIMARY_BILLING_PERIODS } from '../lib/plan-catalog';
import { plans } from './PricingPage';
import { AUTH_API, getToken, refreshSession } from '../lib/session';
import { useSession } from '../lib/use-session';
import { useEntitlements } from '../lib/entitlements';
import { formatRateDate, useCurrencyRates, type DisplayCurrency } from '../lib/currency-rates';
import '../styles/product-shell.css';
import '../styles/payment.css';

type Gateway = 'razorpay' | 'paypal' | 'cashfree';
type FxInfo = { base: 'INR'; quote: string; rate: number; date: string | null; source: 'identity' | 'configured' | 'ecb-frankfurter' | 'unavailable' };
type LaunchOfferInfo = {
    id: string;
    label: string;
    percent: number;
    firstTimeOnly: boolean;
    endsAt: string;
    regularBaseAmount?: string;
    regularTotalAmount?: string;
};
type GatewayOption = {
    enabled: boolean;
    trialEnabled: boolean;
    supportsOneTime?: boolean;
    supportsRecurring?: boolean;
    mode?: 'live' | 'test' | 'unknown';
    maxBillingCycles?: number | null;
    currency: string;
    settlementCurrency?: string;
    directCurrency?: boolean;
    baseAmount: string;
    taxAmount: string;
    totalAmount: string;
    regularBaseAmount?: string;
    regularTotalAmount?: string;
    launchOffer?: LaunchOfferInfo | null;
    displayCurrency?: string;
    displayBaseAmount?: string;
    displayTaxAmount?: string;
    displayTotalAmount?: string;
    promotion?: { percent: number; cycles: number; regularBaseAmount: string; regularTotalAmount: string } | null;
};
type Options = {
    billing?: BillingPeriod;
    billingMode?: 'one_time' | 'subscription';
    durationDays?: number | null;
    savingsAnnualBaseAmount?: string | null;
    requestedCurrency?: string;
    isFirstTimeEligible?: boolean;
    launchOffer?: LaunchOfferInfo | null;
    fx?: FxInfo;
    paymentsEnabled: boolean;
    taxPercent: number;
    trialDays: number;
    providers: Record<Gateway, GatewayOption>;
};
type PaymentStatus = {
    id: string;
    plan: PaidPlanKey;
    status: string;
    billingMode: 'subscription' | 'one_time';
    billingPeriod?: BillingPeriod;
    durationDays?: number | null;
    currentPeriodEnd: string | null;
    provider?: Gateway;
    currency?: string;
    totalAmount?: string;
    displayCurrency?: string | null;
    selectedCurrencyTotal?: string | null;
    replacesSubscriptionId?: string | null;
    expiresAt?: string | null;
    serverNow?: string;
    authorizationPending?: boolean;
    canRetry?: boolean;
} | null;
type CheckoutResult = {
    provider: Gateway;
    checkoutId?: string;
    expiresAt?: string | null;
    serverNow?: string;
    subscription_id?: string;
    order_id?: string;
    keyId?: string;
    amount?: number;
    currency?: string;
    email?: string;
    recurring?: boolean;
    billingMode?: 'one_time' | 'subscription';
    durationDays?: number;
    approvalUrl?: string;
    sessionId?: string;
    mode?: 'sandbox' | 'production';
};
type EntitlementSnapshot = { plan?: string; status?: string; trialEndsAt?: string | null };

export function checkoutPhaseAfterStatus(previous: CheckoutPhase, result: PaymentStatus): CheckoutPhase {
    if (result?.status === 'cancelled' && result.currentPeriodEnd === null) return 'dismissed';
    if (result?.authorizationPending) return 'verifying';
    if (result?.status === 'expired') return 'expired';
    return previous;
}

export function hasConfirmedCheckoutAccess(billing: NonNullable<PaymentStatus>, current: EntitlementSnapshot | null, plan: string | undefined, trial: boolean) {
    if (!plan || billing.plan !== plan) return false;
    if (trial) return current?.status === 'trial_active' && current.plan === `${plan}_trial`
        && (billing.status === 'active' || (billing.status === 'pending' && billing.authorizationPending === true));
    return billing.status === 'active' && current?.status === 'paid_active' && current.plan === plan;
}

export function armRazorpayExpiry(checkout: { close: () => void }, deadline: number, onExpired: () => void) {
    return window.setTimeout(() => { checkout.close(); onExpired(); }, Math.max(0, deadline - Date.now()));
}

declare global {
    interface Window {
        Razorpay?: new (options: Record<string, unknown>) => { open: () => void; close: () => void; on: (event: string, callback: (value: Record<string, unknown>) => void) => void };
        Cashfree?: (input: { mode: 'sandbox' | 'production' }) => {
            subscriptionsCheckout?: (options: { subsSessionId: string; redirectTarget: '_self' }) => Promise<unknown> | unknown;
            checkout?: (options: { paymentSessionId: string; redirectTarget: '_self' }) => Promise<unknown> | unknown;
        };
    }
}

const GATEWAYS: Gateway[] = ['cashfree', 'razorpay', 'paypal'];
const DEFAULT_PROVIDER: GatewayOption = { enabled: false, trialEnabled: false, currency: '', baseAmount: '', taxAmount: '', totalAmount: '' };
const OPTIONS_UNAVAILABLE = 'We couldn’t load payment options. Please try again.';

class CheckoutError extends Error {}
class PaymentStatusRateLimit extends Error {
    constructor(readonly retryAfterMs: number) { super('Payment status requests are temporarily limited.'); }
}

function formatMoney(amount: string | number, currency: string) {
    const number = typeof amount === 'number' ? amount : Number(amount);
    if (!Number.isFinite(number)) return '—';
    try { return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', { style: 'currency', currency }).format(number); }
    catch { return `${currency} ${number.toFixed(2)}`; }
}

function formatDate(value?: string | null) {
    if (!value) return '';
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(undefined, { dateStyle: 'long' }).format(date) : '';
}

function planLabel(plan?: string) {
    const key = plan?.replace(/_trial$/, '');
    return plans.find(item => item.key === key)?.name ?? 'another';
}

function renewalTerms(maxBillingCycles?: number | null) {
    if (maxBillingCycles === null) return 'Renews monthly until you cancel.';
    if (typeof maxBillingCycles === 'number' && Number.isSafeInteger(maxBillingCycles) && maxBillingCycles > 0) return `Renews monthly for up to ${maxBillingCycles} billing cycles. You can cancel anytime.`;
    return '';
}

function convertDisplayAmount(amount: string, from: string, to: DisplayCurrency, rates: Partial<Record<DisplayCurrency, number>>) {
    const parsed = Number(amount);
    const fromCode = from as DisplayCurrency;
    const fromRate = from === 'INR' ? 1 : rates[fromCode];
    const toRate = to === 'INR' ? 1 : rates[to];
    if (!Number.isFinite(parsed) || !fromRate || !toRate) return '';
    try { return new Intl.NumberFormat(to === 'INR' ? 'en-IN' : 'en', { style: 'currency', currency: to }).format(parsed / fromRate * toRate); }
    catch { return ''; }
}

function loadProviderScript(name: 'razorpay' | 'cashfree'): Promise<boolean> {
    const isLoaded = () => name === 'razorpay' ? Boolean(window.Razorpay) : Boolean(window.Cashfree);
    if (isLoaded()) return Promise.resolve(true);
    return new Promise(resolve => {
        let timeout = 0;
        let settled = false;
        let script: HTMLScriptElement | null = null;
        const finish = (loaded: boolean) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timeout);
            if (!loaded) script?.remove();
            resolve(loaded);
        };
        timeout = window.setTimeout(() => finish(isLoaded()), 12000);
        const attribute = `data-qsvc-${name}`;
        const existing = document.querySelector<HTMLScriptElement>(`script[${attribute}]`);
        script = existing;
        if (existing) {
            existing.addEventListener('load', () => finish(isLoaded()), { once: true });
            existing.addEventListener('error', () => finish(false), { once: true });
            return;
        }
        script = document.createElement('script');
        script.src = name === 'razorpay'
            ? 'https://checkout.razorpay.com/v1/checkout.js'
            : 'https://sdk.cashfree.com/js/v3/cashfree.js';
        script.async = true;
        script.setAttribute(attribute, 'true');
        script.onload = () => finish(isLoaded());
        script.onerror = () => finish(false);
        document.head.appendChild(script);
    });
}

function gatewayName(gateway: Gateway, billingMode: 'one_time' | 'subscription' = 'subscription') {
    if (gateway === 'cashfree') return billingMode === 'one_time' ? 'Cashfree (UPI & Cards)' : 'Cashfree UPI AutoPay';
    return gateway === 'razorpay' ? 'Razorpay' : 'PayPal';
}

type CashfreeClient = ReturnType<NonNullable<Window['Cashfree']>>;

export async function prepareCashfreeSubscription(mode?: 'sandbox' | 'production'): Promise<CashfreeClient> {
    if (mode !== 'sandbox' && mode !== 'production') throw new CheckoutError('We couldn’t open Cashfree. Try again or choose another payment option.');
    const loaded = await loadProviderScript('cashfree');
    if (!loaded || !window.Cashfree) throw new CheckoutError('We couldn’t open Cashfree. Check your connection and try again.');
    const cashfree = window.Cashfree({ mode });
    if (typeof cashfree.subscriptionsCheckout !== 'function') throw new CheckoutError('Cashfree could not load. Refresh this page and try again.');
    return cashfree;
}

export async function openCashfreeSubscription(sessionId?: string, mode?: 'sandbox' | 'production', prepared?: CashfreeClient) {
    if (!sessionId?.trim() || (mode !== 'sandbox' && mode !== 'production')) throw new CheckoutError('We couldn’t open Cashfree. Try again or choose another payment option.');
    const cashfree = prepared ?? await prepareCashfreeSubscription(mode);
    const result = await cashfree.subscriptionsCheckout!({ subsSessionId: sessionId, redirectTarget: '_self' });
    if (result && typeof result === 'object' && 'error' in result && result.error) throw new CheckoutError('We couldn’t open Cashfree. Please try again.');
}

export async function openCashfreeOrder(sessionId?: string, mode?: 'sandbox' | 'production') {
    if (!sessionId?.trim() || (mode !== 'sandbox' && mode !== 'production')) throw new CheckoutError('We couldn’t open Cashfree. Try again or choose another payment option.');
    const loaded = await loadProviderScript('cashfree');
    if (!loaded || !window.Cashfree) throw new CheckoutError('We couldn’t open Cashfree. Check your connection and try again.');
    const cashfree = window.Cashfree({ mode });
    if (typeof cashfree.checkout !== 'function') throw new CheckoutError('Cashfree could not load. Refresh this page and try again.');
    const result = await cashfree.checkout({ paymentSessionId: sessionId, redirectTarget: '_self' });
    if (result && typeof result === 'object' && 'error' in result && result.error) throw new CheckoutError('We couldn’t open Cashfree. Please try again.');
}

function gatewayDescription(gateway: Gateway, billingMode: 'one_time' | 'subscription') {
    if (billingMode === 'one_time') {
        if (gateway === 'razorpay') return 'One-time card, UPI or netbanking payment. Supports international currencies when enabled.';
        if (gateway === 'cashfree') return 'One-time UPI (BHIM, Google Pay, PhonePe), card or netbanking payment settled in INR.';
        return 'Pay once via PayPal in your selected currency with no recurring agreement.';
    }
    if (gateway === 'razorpay') return 'Recurring monthly payments using UPI AutoPay, cards or other methods supported for your account.';
    if (gateway === 'cashfree') return 'Cashfree UPI AutoPay, including BHIM where supported, and cards.';
    return 'Review and approve monthly payments on PayPal.';
}

export function PaymentProviderChoices({ selected, available, providers, loading, disabled, onSelect, billingMode = 'subscription', selectedCurrency = 'INR' }: {
    selected: Gateway;
    available: Gateway[];
    providers: Options['providers'];
    loading: boolean;
    disabled: boolean;
    onSelect: (gateway: Gateway) => void;
    billingMode?: 'one_time' | 'subscription';
    selectedCurrency?: string;
}) {
    return <fieldset className="payment-provider-list" disabled={disabled}>
        <legend className="sr-only">{billingMode === 'one_time' ? 'One-time payment provider' : 'Recurring payment provider'}</legend>
        {GATEWAYS.map(item => {
            const ready = available.includes(item);
            const selectedReady = ready && selected === item;
            const unavailable = !loading && !ready;
            const option = providers[item];
            const mode = option?.mode;
            const status = loading ? 'Checking…' : !ready
                ? item === 'razorpay' && mode === 'test' ? 'Test mode · Unavailable' : 'Unavailable'
                : mode === 'test' ? 'Test mode' : mode === 'live' ? 'Live' : 'Available';
            const settlementNote = ready && option?.currency
                ? option.currency === selectedCurrency
                    ? `Charges in ${option.currency}`
                    : `Settles in ${option.currency}`
                : null;
            return <label key={item} className={`payment-gateway${selectedReady ? ' is-selected' : ''}${unavailable ? ' is-unavailable' : ''}`}>
                <SelectionInput type="radio" name="gateway" value={item} checked={selectedReady} disabled={!ready}
                    aria-describedby={`payment-provider-status-${item}`} onChange={() => onSelect(item)} />
                <span className="payment-gateway-copy">
                    <span className="payment-gateway-heading">
                        <strong>{gatewayName(item, billingMode)}</strong>
                        <span id={`payment-provider-status-${item}`} className={`payment-mode-badge${ready && mode === 'test' ? ' payment-mode-badge--test' : ''}`}>{status}</span>
                        {settlementNote && <span className={`payment-currency-pill${option.currency === selectedCurrency ? ' is-direct' : ''}`}>{settlementNote}</span>}
                    </span>
                    <small>{gatewayDescription(item, billingMode)}</small>
                </span>
                <span className="mi payment-provider-check" aria-hidden="true">{unavailable ? 'lock' : loading ? 'schedule' : selectedReady ? 'check_circle' : 'radio_button_unchecked'}</span>
            </label>;
        })}
    </fieldset>;
}

function normalizeProvider(option?: GatewayOption): GatewayOption {
    if (!option || typeof option.currency !== 'string' || !/^[A-Z]{3}$/.test(option.currency)
        || ![option.baseAmount, option.taxAmount, option.totalAmount].every(amount =>
            typeof amount === 'string' && /^\d+(?:\.\d+)?$/.test(amount) && Number.isFinite(Number(amount)))
        || Number(option.totalAmount) <= 0) return DEFAULT_PROVIDER;
    if (option.promotion && (!Number.isInteger(option.promotion.cycles) || option.promotion.cycles < 1 || option.promotion.cycles > 12
        || !Number.isInteger(option.promotion.percent) || option.promotion.percent <= 0 || option.promotion.percent >= 100
        || ![option.promotion.regularBaseAmount, option.promotion.regularTotalAmount].every(value => typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))
        || Number(option.promotion.regularTotalAmount) < Number(option.totalAmount))) return DEFAULT_PROVIDER;
    return { ...option, enabled: option.enabled === true, trialEnabled: option.trialEnabled === true,
        mode: option.mode === 'live' || option.mode === 'test' ? option.mode : 'unknown' };
}

async function responseJson(response: Response) {
    const body: unknown = await response.json().catch(() => null);
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

function checkoutError(status: number, body: Record<string, unknown> | null) {
    if (status === 401) return 'Your session has expired. Sign in again to continue.';
    if (status === 409) {
        if (body?.code === 'CHECKOUT_RECONCILING') return 'Your previous checkout is still being checked. Do not pay again. Check payment status before retrying.';
        if (body?.code === 'PHONE_REQUIRED') return 'Add a valid Indian mobile number to continue.';
        if (body?.code === 'TRIAL_ALREADY_USED') return 'This account has already used its free trial. You can choose a paid plan.';
        if (body?.error === 'The payment price changed. Refresh checkout and confirm the new total.') {
            return 'The price changed. Refresh checkout and review the new total.';
        }
        return 'Check your current plan or pending subscription before trying again.';
    }
    return 'We couldn’t open checkout. Please try again.';
}

export default function PaymentPage() {
    const [params, setParams] = useSearchParams();
    const navigate = useNavigate();
    const currencyRates = useCurrencyRates();
    const requestedPlan = params.get('plan');
    const requestedBilling = params.get('billing');
    const requestedCurrencyParam = params.get('currency')?.toUpperCase();
    const billing: BillingPeriod = requestedBilling && BILLING_PERIODS.includes(requestedBilling as BillingPeriod)
        ? requestedBilling as BillingPeriod
        : 'monthly';
    const oneTime = isOneTimeBilling(billing);
    const billingMode: 'one_time' | 'subscription' = oneTime ? 'one_time' : 'subscription';
    const termMeta = BILLING_TERM_INFO[billing];
    const billingQuery = billing === 'monthly' ? '' : `&billing=${billing}`;
    const pricingHref = billing === 'monthly' ? '/pricing' : `/pricing?billing=${billing}`;
    const isTrialIntent = !oneTime && params.get('trial') === '1';
    const isProviderReturn = params.get('result') === 'return';
    const isProviderCancel = params.get('result') === 'cancel';
    const returnProvider = params.get('provider');
    const returnCheckoutId = params.get('checkoutId');
    const paypalReturnToken = params.get('token');
    const plan = !requestedBilling || BILLING_PERIODS.includes(requestedBilling as BillingPeriod)
        ? plans.find(item => item.name === requestedPlan)
        : undefined;
    const planKey = plan?.key;
    const justification = planKey ? PLAN_JUSTIFICATIONS[planKey] : null;
    const [gateway, setGateway] = useState<Gateway>('cashfree');
    const [options, setOptions] = useState<Options>({
        paymentsEnabled: false,
        taxPercent: 18,
        trialDays: TRIAL_DAYS,
        providers: { razorpay: { ...DEFAULT_PROVIDER, currency: 'INR' }, paypal: { ...DEFAULT_PROVIDER }, cashfree: { ...DEFAULT_PROVIDER, currency: 'INR' } },
    });
    const [optionsLoaded, setOptionsLoaded] = useState(false);
    const [optionsError, setOptionsError] = useState(false);
    const [optionsAttempt, setOptionsAttempt] = useState(0);
    const [optionsRetryAt, setOptionsRetryAt] = useState(0);
    const [paymentStatus, setPaymentStatus] = useState<PaymentStatus>(null);
    const [paymentStatusReady, setPaymentStatusReady] = useState(false);
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [consent, setConsent] = useState(false);
    const [trialRedirectNotice, setTrialRedirectNotice] = useState('');
    const [phoneNumber, setPhoneNumber] = useState('');
    const [checkoutClock, setCheckoutClock] = useState<CheckoutClock | null>(null);
    const [checkoutPhase, setCheckoutPhase] = useState<CheckoutPhase>('awaiting');
    const [checkingPayment, setCheckingPayment] = useState(false);
    const [statusAttempt, setStatusAttempt] = useState(0);
    const razorpayRef = useRef<{ close: () => void } | null>(null);
    const modalExpiryTimer = useRef<number>();
    const verificationStarted = useRef(false);
    const orderReturnHandled = useRef(false);

    const session = useSession();
    const entitlements = useEntitlements();
    const token = getToken();
    const isAdmin = entitlements.isPlatformAdmin;
    const selectedCurrency = currencyRates.displayCurrency;

    // Apply ?currency= from pricing links once rates allow it.
    useEffect(() => {
        if (!requestedCurrencyParam || requestedCurrencyParam === currencyRates.displayCurrency) return;
        if (currencyRates.rates[requestedCurrencyParam as DisplayCurrency]) {
            currencyRates.setCurrency(requestedCurrencyParam as DisplayCurrency);
        }
    }, [requestedCurrencyParam, currencyRates.rates]);

    const switchBilling = (nextBilling: BillingPeriod) => {
        if (!plan || nextBilling === billing) return;
        const next = new URLSearchParams(params);
        next.set('plan', plan.name);
        next.set('billing', nextBilling);
        if (isOneTimeBilling(nextBilling)) next.delete('trial');
        next.delete('result');
        next.delete('checkoutId');
        setConsent(false);
        setError('');
        setMessage('');
        setParams(next, { replace: true });
    };

    const trialConsumed = entitlements.trialUsed
        || entitlements.status === 'trial_active'
        || entitlements.status === 'trial_expired'
        || entitlements.status === 'paid_expired'
        || (entitlements.status === 'paid_active' && entitlements.plan !== 'guest');
    const trialEligible = !oneTime && !isAdmin && entitlements.verified && entitlements.plan === 'guest' && !trialConsumed;
    const showTrialFlow = isTrialIntent && !trialRedirectNotice;
    const isTrialCheckout = showTrialFlow && trialEligible && session.status === 'authenticated' && !entitlements.loading;
    const isAuthReady = Boolean(token) && session.status === 'authenticated';
    const storedIndianMobile = /^\+91[6-9]\d{9}$/.test(session.profile?.phoneNumber || '');
    const needsIndianMobile = gateway === 'cashfree' && !storedIndianMobile;

    const enabledGateways = useMemo(() => optionsLoaded && options.paymentsEnabled
        ? GATEWAYS.filter(item => options.providers[item]?.enabled)
        : [], [options, optionsLoaded]);
    const checkoutGateways = showTrialFlow
        ? GATEWAYS.filter(item => optionsLoaded && options.paymentsEnabled && options.providers[item]?.trialEnabled)
        : enabledGateways;
    const providerPrice = options.providers[gateway];
    const gatewayReady = showTrialFlow ? providerPrice?.trialEnabled : providerPrice?.enabled;
    const priceReady = Boolean(optionsLoaded && providerPrice?.baseAmount && providerPrice?.taxAmount && providerPrice?.totalAmount && providerPrice?.currency);
    const pendingPriceChanged = Boolean(!oneTime && priceReady && paymentStatus?.status === 'pending' && paymentStatus.plan === planKey
        && paymentStatus.provider === gateway && paymentStatus.currency === providerPrice.currency && paymentStatus.totalAmount
        && Number(paymentStatus.totalAmount) !== Number(providerPrice.totalAmount));
    const displayCurrency = providerPrice.displayCurrency || selectedCurrency;
    const hasServerDisplayQuote = Boolean(providerPrice.displayBaseAmount && providerPrice.displayTaxAmount && providerPrice.displayTotalAmount && providerPrice.displayCurrency);
    const primaryBaseText = priceReady
        ? hasServerDisplayQuote ? formatMoney(providerPrice.displayBaseAmount!, displayCurrency) : formatMoney(providerPrice.baseAmount, providerPrice.currency)
        : '';
    const primaryTaxText = priceReady
        ? hasServerDisplayQuote ? formatMoney(providerPrice.displayTaxAmount!, displayCurrency) : formatMoney(providerPrice.taxAmount, providerPrice.currency)
        : '';
    const primaryTotalText = priceReady
        ? hasServerDisplayQuote ? formatMoney(providerPrice.displayTotalAmount!, displayCurrency) : formatMoney(providerPrice.totalAmount, providerPrice.currency)
        : '';
    const totalAmountDisplay = priceReady && !hasServerDisplayQuote
        ? convertDisplayAmount(providerPrice.totalAmount, providerPrice.currency, selectedCurrency, currencyRates.rates)
        : '';
    const settlesDirectlyInSelected = Boolean(priceReady && providerPrice.currency === selectedCurrency);
    const planEntitled = planKey && entitlements.status === 'paid_active' && PLAN_LEVEL[entitlements.plan] >= PLAN_LEVEL[planKey];
    const statusCoversPlan = planKey && paymentStatus?.status === 'active' && PLAN_LEVEL[paymentStatus.plan] >= PLAN_LEVEL[planKey];
    const isCurrentPlan = planEntitled || statusCoversPlan;
    const subscriptionOpen = paymentStatus
        && (['creating', 'active', 'pending', 'past_due'].includes(paymentStatus.status)
            || (paymentStatus.status === 'cancelled' && Boolean(paymentStatus.currentPeriodEnd)
                && new Date(paymentStatus.currentPeriodEnd!).getTime() > Date.now()));
    const upgradesCurrentPlan = Boolean(planKey && subscriptionOpen && PLAN_LEVEL[paymentStatus.plan] < PLAN_LEVEL[planKey]
        && ['active', 'past_due', 'cancelled'].includes(paymentStatus.status));
    const upgradeFrom = upgradesCurrentPlan ? paymentStatus?.id
        : paymentStatus?.plan === planKey ? paymentStatus?.replacesSubscriptionId : undefined;
    const isUpgrade = Boolean(upgradeFrom);
    const blockPlanChange = Boolean(pendingPriceChanged || planKey && subscriptionOpen && !isUpgrade && !isCurrentPlan
        && (paymentStatus.plan !== planKey || paymentStatus.status !== 'pending'));
    const renewalTermCopy = oneTime
        ? `One-time payment for ${billing === 'annual_prepaid' ? '365 days' : '30 days'} of access. Does not renew automatically.`
        : billing === 'annual' && providerPrice?.maxBillingCycles === 12
            ? 'Up to 12 monthly payments. You can cancel future renewals anytime.'
            : billing === 'monthly' ? renewalTerms(providerPrice?.maxBillingCycles) : '';
    const renewalTermsReady = Boolean(renewalTermCopy);
    const signInNext = `/payment?plan=${encodeURIComponent(plan?.name || '')}${billingQuery}${selectedCurrency !== 'INR' ? `&currency=${encodeURIComponent(selectedCurrency)}` : ''}${isTrialIntent ? '&trial=1' : ''}`;
    const formattedEntitlementEnd = formatDate(entitlements.trialEndsAt);
    const trackedPaymentStatus = !checkoutClock || paymentStatus?.id === checkoutClock.id ? paymentStatus : null;
    const annualSavingsInr = planKey ? getAnnualSavingsMinor(planKey) / 100 : 0;

    const refreshPaymentStatus = useCallback(async () => {
        if (!token) return null;
        const response = await fetch(`${AUTH_API}/api/auth/billing/status`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: AbortSignal.timeout(8000) });
        if (response.status === 429) {
            const seconds = Number(response.headers.get('Retry-After'));
            throw new PaymentStatusRateLimit(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 30_000);
        }
        if (!response.ok) throw new Error('Payment status is temporarily unavailable.');
        const result = await response.json().catch(() => {
            throw new CheckoutError('Payment status is temporarily unavailable.');
        }) as PaymentStatus;
        if (getToken() !== token) return null;
        setPaymentStatus(result);
        setPaymentStatusReady(true);
        if (result?.expiresAt && result.serverNow) setCheckoutClock(previous => calibrateCheckoutClock(previous, result));
        setCheckoutPhase(previous => checkoutPhaseAfterStatus(previous, result));
        if (result?.status === 'cancelled' && result.currentPeriodEnd === null) {
            window.clearTimeout(modalExpiryTimer.current);
            razorpayRef.current?.close(); razorpayRef.current = null;
            verificationStarted.current = false;
            setMessage('Checkout cancelled. Review your plan before starting another attempt.');
        }
        return result;
    }, [token]);

    useEffect(() => {
        if (!optionsRetryAt) return;
        const timer = window.setTimeout(() => setOptionsRetryAt(0), Math.max(0, optionsRetryAt - Date.now()));
        return () => window.clearTimeout(timer);
    }, [optionsRetryAt]);

    useEffect(() => {
        if (!plan || optionsRetryAt) return;
        const controller = new AbortController();
        const headers: HeadersInit = token ? { Authorization: `Bearer ${token}` } : {};
        setOptionsLoaded(false);
        setConsent(false);
        setOptionsError(false);
        const currencyQuery = `&currency=${encodeURIComponent(selectedCurrency)}`;
        fetch(`${AUTH_API}/api/auth/billing/options?plan=${encodeURIComponent(plan.name)}${billingQuery}${currencyQuery}${isUpgrade ? '&upgrade=1' : ''}`, {
            headers, signal: controller.signal, cache: 'no-store',
        }).then(async response => {
            if (response.status === 429) {
                const seconds = Number(response.headers.get('Retry-After'));
                if (!controller.signal.aborted) {
                    setOptionsError(true);
                    setOptionsRetryAt(Date.now() + (Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) : 60) * 1000);
                }
                throw new Error(OPTIONS_UNAVAILABLE);
            }
            if (!response.ok) throw new Error(OPTIONS_UNAVAILABLE);
            const result = await responseJson(response) as Options | null;
            if (!result?.providers || typeof result.providers !== 'object' || Array.isArray(result.providers)
                || typeof result.paymentsEnabled !== 'boolean' || result.billing !== billing || result.trialDays !== TRIAL_DAYS) {
                throw new Error(OPTIONS_UNAVAILABLE);
            }
            const normalized: Options = {
                billing: result.billing,
                billingMode: result.billingMode,
                durationDays: result.durationDays,
                savingsAnnualBaseAmount: result.savingsAnnualBaseAmount,
                requestedCurrency: result.requestedCurrency,
                isFirstTimeEligible: result.isFirstTimeEligible,
                launchOffer: result.launchOffer,
                fx: result.fx,
                paymentsEnabled: result.paymentsEnabled,
                taxPercent: Number.isFinite(result.taxPercent) ? result.taxPercent : 18,
                trialDays: Number.isFinite(result.trialDays) ? result.trialDays : TRIAL_DAYS,
                providers: {
                    razorpay: normalizeProvider(result.providers.razorpay),
                    paypal: normalizeProvider(result.providers.paypal),
                    cashfree: normalizeProvider(result.providers.cashfree),
                },
            };
            if (controller.signal.aborted) return;
            setConsent(false);
            setOptions(normalized);
            setOptionsLoaded(true);
            const firstConfigured = GATEWAYS.find(item => normalized.paymentsEnabled
                && (showTrialFlow ? normalized.providers[item].trialEnabled : normalized.providers[item].enabled));
            setGateway(prev => {
                if (firstConfigured && !(normalized.paymentsEnabled && (showTrialFlow ? normalized.providers[prev].trialEnabled : normalized.providers[prev].enabled))) {
                    return firstConfigured;
                }
                return firstConfigured ? prev : 'cashfree';
            });
        }).catch(() => {
            if (controller.signal.aborted) return;
            setOptionsError(true);
        });
        return () => controller.abort();
    }, [plan?.name, billing, selectedCurrency, token, showTrialFlow, billingQuery, optionsAttempt, isUpgrade, optionsRetryAt]);

    useEffect(() => {
        setPaymentStatus(null);
        setPaymentStatusReady(false);
        if (!token || session.status !== 'authenticated') return;
        void refreshPaymentStatus().catch(() => setError('We couldn’t check your current plan. Refresh this page to try again.'));
    }, [token, session.status, refreshPaymentStatus]);

    // Verify one-time Cashfree or PayPal order return automatically via server.
    useEffect(() => {
        if (!isProviderReturn || !oneTime || !isAuthReady || orderReturnHandled.current) return;
        const orderId = returnProvider === 'cashfree' ? returnCheckoutId : returnProvider === 'paypal' ? paypalReturnToken : null;
        if (!orderId) return;
        orderReturnHandled.current = true;
        setCheckoutPhase('verifying');
        setCheckingPayment(true);
        const endpoint = returnProvider === 'cashfree'
            ? `${AUTH_API}/api/auth/billing/cashfree/verify-order`
            : `${AUTH_API}/api/auth/billing/paypal/capture-order`;
        void fetch(endpoint, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ orderId }),
        }).then(async response => {
            const body = await responseJson(response);
            if (!response.ok) {
                setMessage(typeof body?.error === 'string' ? body.error : 'Waiting for payment confirmation. Check status in a moment.');
                return;
            }
            const status = await refreshPaymentStatus();
            if (status) await confirmEntitlement(status);
        }).catch(() => {
            setMessage('We couldn’t verify your payment yet. Do not pay again until status is confirmed.');
        }).finally(() => {
            setCheckingPayment(false);
        });
    }, [isProviderReturn, oneTime, isAuthReady, returnProvider, returnCheckoutId, paypalReturnToken, token]);

    useEffect(() => {
        if (!isTrialIntent || !plan || isProviderReturn || session.status !== 'authenticated' || entitlements.loading || !entitlements.verified) return;
        if (isAdmin) return;
        if (trialEligible) return;
        const reason = entitlements.status === 'trial_active'
            ? `Your ${planLabel(entitlements.plan)} trial is already active${formattedEntitlementEnd ? ` through ${formattedEntitlementEnd}` : ''}. Choose a paid plan if you want to continue.`
            : trialConsumed
                ? 'This account has used its one free trial. Continuing to the selected paid plan.'
                : 'This account is not eligible for a free trial. Continuing to the selected paid plan.';
        setTrialRedirectNotice(reason);
        setConsent(false);
        navigate(`/payment?plan=${encodeURIComponent(plan.name)}${billingQuery}`, { replace: true });
    }, [isTrialIntent, plan?.name, isProviderReturn, session.status, entitlements.loading, entitlements.status, entitlements.plan, entitlements.verified, trialEligible, trialConsumed, isAdmin, formattedEntitlementEnd, navigate, billingQuery]);

    useEffect(() => {
        const pending = paymentStatus && (['creating', 'pending', 'expired'].includes(paymentStatus.status) || paymentStatus.authorizationPending);
        if (!token || !plan || checkoutPhase === 'confirmed' || (!checkoutClock && !isProviderReturn && !pending)) return;
        let cancelled = false;
        let timer = 0;
        let checksAfterWindow = 0;
        let checking = false;
        let nextCheckAt = 0;
        const check = async () => {
            if (cancelled || checking) return;
            if (Date.now() < nextCheckAt) { timer = window.setTimeout(() => void check(), nextCheckAt - Date.now()); return; }
            if (document.hidden) { timer = window.setTimeout(() => void check(), 3000); return; }
            checking = true;
            setCheckingPayment(true);
            try {
                const result = await refreshPaymentStatus();
                if (cancelled) return;
                if (result?.status === 'active' || result?.authorizationPending) {
                    setCheckoutPhase('verifying');
                    const confirmed = await confirmEntitlement(result);
                    if (cancelled || confirmed) return;
                }
                if (result?.canRetry && ['expired', 'failed'].includes(result.status)) return;
            } catch (error) {
                if (error instanceof PaymentStatusRateLimit) nextCheckAt = Date.now() + error.retryAfterMs;
                if (!cancelled) setMessage('Payment status is temporarily unavailable. Do not pay again until it is confirmed.');
            } finally {
                checking = false;
                if (!cancelled) setCheckingPayment(false);
            }
            if (cancelled) return;
            const windowEnded = checkoutClock ? Date.now() >= checkoutClock.deadline : true;
            if (windowEnded) checksAfterWindow += 1;
            if (!windowEnded || checksAfterWindow < 8) timer = window.setTimeout(() => void check(), 3000);
        };
        const wake = () => { if (!document.hidden && !checking) { window.clearTimeout(timer); void check(); } };
        void check();
        document.addEventListener('visibilitychange', wake);
        return () => { cancelled = true; window.clearTimeout(timer); document.removeEventListener('visibilitychange', wake); };
    }, [token, plan?.name, planKey, isTrialIntent, isProviderReturn, checkoutClock?.id, checkoutClock?.deadline, paymentStatus?.status, paymentStatus?.authorizationPending, checkoutPhase === 'confirmed', statusAttempt, refreshPaymentStatus]);

    useEffect(() => () => { window.clearTimeout(modalExpiryTimer.current); razorpayRef.current?.close(); }, [token]);

    useEffect(() => {
        if (isProviderCancel) setMessage('The provider checkout was closed. Check payment status before starting another attempt.');
    }, [isProviderCancel]);

    useEffect(() => { setConsent(false); }, [gateway, planKey, billing, selectedCurrency, isTrialCheckout]);
    useEffect(() => { setPhoneNumber(session.profile?.phoneNumber || ''); }, [session.profile?.id, session.profile?.phoneNumber]);

    async function readEntitlementStatus(): Promise<EntitlementSnapshot | null> {
        if (!token) return null;
        const response = await fetch(`${AUTH_API}/api/auth/me/entitlements`, {
            headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) return null;
        const current = await response.json() as EntitlementSnapshot;
        if (getToken() !== token) return null;
        window.dispatchEvent(new Event('qsvc:entitlements-refresh'));
        return current;
    }

    async function confirmEntitlement(billingStatus: NonNullable<PaymentStatus>) {
        const current = await readEntitlementStatus();
        if (getToken() !== token) return false;
        const trial = isTrialIntent || isTrialCheckout;
        if (!hasConfirmedCheckoutAccess(billingStatus, current, planKey, trial)) return false;
        const end = formatDate(trial ? current?.trialEndsAt : billingStatus.currentPeriodEnd);
        setError(''); setCheckoutPhase('confirmed');
        window.clearTimeout(modalExpiryTimer.current); razorpayRef.current?.close(); razorpayRef.current = null;
        setMessage(`Your ${plan?.name} ${trial ? 'trial' : 'plan'} is active${end ? ` through ${end}` : ''}.`);
        return true;
    }

    function checkoutWindowEnded() {
        window.clearTimeout(modalExpiryTimer.current);
        razorpayRef.current?.close(); razorpayRef.current = null;
        setCheckoutPhase('expired');
        setMessage('Approval window ended. Checking provider status. If you paid, do not pay again.');
        setStatusAttempt(value => value + 1);
    }

    async function beginCheckout() {
        if (paymentStatus?.authorizationPending || (!oneTime && checkoutClock && Date.now() >= checkoutClock.deadline && paymentStatus?.canRetry !== true)) return;
        if (!plan || !planKey || !isAuthReady || !paymentStatusReady || !priceReady || !checkoutGateways.includes(gateway) || !consent || busy || isCurrentPlan || blockPlanChange || isProviderReturn || !renewalTermsReady || (!oneTime && paymentStatus?.status === 'expired' && paymentStatus.canRetry !== true)) return;
        setBusy(true);
        setError('');
        setMessage('');
        try {
            if (gateway === 'cashfree' && !storedIndianMobile) {
                const normalizedPhone = phoneNumber.trim().replace(/[\s()-]/g, '');
                if (!/^\+91[6-9]\d{9}$/.test(normalizedPhone)) {
                    throw new CheckoutError('Enter a valid Indian mobile number with +91 to continue with Cashfree.');
                }
                const profileUpdate = await fetch(`${AUTH_API}/api/auth/me`, {
                    method: 'PATCH',
                    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ phoneNumber: normalizedPhone }),
                });
                if (!profileUpdate.ok) throw new CheckoutError('Your mobile number could not be saved. Please try again.');
                await refreshSession();
            }
            const cashfreeMode = providerPrice.mode === 'live' ? 'production' : providerPrice.mode === 'test' ? 'sandbox' : undefined;
            const cashfree = gateway === 'cashfree' && !oneTime ? await prepareCashfreeSubscription(cashfreeMode) : undefined;
            if (gateway === 'razorpay' && !await loadProviderScript(gateway)) {
                throw new CheckoutError(`We couldn’t load ${gatewayName(gateway, billingMode)}. Check your connection and try again.`);
            }
            const response = await fetch(`${AUTH_API}/api/auth/billing/checkout`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    provider: gateway,
                    plan: plan.name,
                    billing,
                    currency: selectedCurrency,
                    trial: isTrialCheckout,
                    ...(oneTime ? { purchaseConsent: true } : { mandateConsent: true }),
                    ...(upgradeFrom ? { upgradeFrom } : {}),
                    quote: {
                        currency: providerPrice.currency,
                        totalAmount: providerPrice.totalAmount,
                        displayCurrency: selectedCurrency,
                        ...(providerPrice.promotion ? { promotion: { cycles: providerPrice.promotion.cycles, regularTotalAmount: providerPrice.promotion.regularTotalAmount } } : {}),
                    },
                }),
            });
            const body = await responseJson(response);
            if (!response.ok) throw new CheckoutError(checkoutError(response.status, body));
            const result = body as CheckoutResult | null;
            if (!result || result.provider !== gateway || (!oneTime && result.recurring !== true) || (oneTime && result.recurring !== false)) {
                throw new CheckoutError('We couldn’t open checkout. Please try again.');
            }
            const clock = calibrateCheckoutClock(checkoutClock, { id: result.checkoutId, expiresAt: result.expiresAt, serverNow: result.serverNow });
            if (!clock && result.expiresAt !== null) throw new CheckoutError('Checkout timing could not be verified. Check payment status before trying again.');
            verificationStarted.current = false;
            setCheckoutClock(clock); setCheckoutPhase('awaiting');
            if (clock && clock.deadline <= Date.now()) { checkoutWindowEnded(); return; }
            setMessage(oneTime
                ? `Complete your one-time payment with ${gatewayName(gateway, billingMode)}. No auto-renewal will be created.`
                : !clock ? 'Resuming your existing checkout. This earlier attempt uses the provider’s timing.'
                : gateway === 'razorpay' ? 'Approve recurring payments within the remaining checkout time.'
                : 'Your approval window lasts three minutes from checkout creation. The provider page uses its own timing; return here to check confirmation.');
            void refreshPaymentStatus().catch(() => undefined);

            if (gateway === 'paypal') {
                if (typeof result.approvalUrl !== 'string') throw new CheckoutError('We couldn’t open PayPal. Try again or choose another payment option.');
                const approval = new URL(result.approvalUrl);
                if (approval.protocol !== 'https:' || !['www.paypal.com', 'www.sandbox.paypal.com'].includes(approval.hostname)) {
                    throw new CheckoutError('We couldn’t open PayPal. Try again or choose another payment option.');
                }
                window.location.assign(approval.toString());
                return;
            }

            if (gateway === 'razorpay') {
                const loaded = await loadProviderScript('razorpay');
                if (!loaded || !window.Razorpay || typeof result.keyId !== 'string' || !result.keyId) {
                    throw new CheckoutError('We couldn’t open Razorpay. Check your connection and try again.');
                }
                if (oneTime) {
                    if (typeof result.order_id !== 'string' || !result.order_id) throw new CheckoutError('We couldn’t open Razorpay order checkout.');
                    const checkout = new window.Razorpay({
                        key: result.keyId,
                        order_id: result.order_id,
                        amount: result.amount,
                        currency: result.currency || providerPrice.currency,
                        name: 'QS-VC',
                        description: `QS-VC ${plan.name} · ${billing === 'annual_prepaid' ? '1-year prepaid' : '1-month pass'}`,
                        prefill: { email: result.email || session.profile?.email || '' },
                        theme: { color: '#087d83' },
                        ...(clock ? { timeout: Math.max(1, Math.ceil((clock.deadline - Date.now()) / 1000)) } : {}),
                        handler: async (confirmation: Record<string, unknown>) => {
                            verificationStarted.current = true;
                            window.clearTimeout(modalExpiryTimer.current);
                            setCheckoutPhase('verifying');
                            setBusy(true);
                            try {
                                const verified = await fetch(`${AUTH_API}/api/auth/billing/razorpay/verify-payment`, {
                                    method: 'POST',
                                    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                                    body: JSON.stringify({
                                        paymentId: confirmation.razorpay_payment_id,
                                        orderId: confirmation.razorpay_order_id || result.order_id,
                                        signature: confirmation.razorpay_signature,
                                    }),
                                });
                                if (!verified.ok) throw new Error();
                                const current = await refreshPaymentStatus();
                                if (current) await confirmEntitlement(current);
                                setStatusAttempt(value => value + 1);
                            } catch {
                                setError('We couldn’t confirm your payment yet. Do not pay again until status is checked.');
                            } finally {
                                setBusy(false);
                            }
                        },
                        modal: { ondismiss: () => {
                            window.clearTimeout(modalExpiryTimer.current); razorpayRef.current = null;
                            if (verificationStarted.current) return;
                            setCheckoutPhase(previous => previous === 'confirmed' || previous === 'verifying' || previous === 'expired' ? previous : 'dismissed');
                            setMessage('Checkout closed. Check your plan status if you already paid.');
                            setStatusAttempt(value => value + 1);
                        } },
                    });
                    checkout.on('payment.failed', () => setError('Razorpay couldn’t complete your payment. Try again or choose another option.'));
                    razorpayRef.current = checkout;
                    window.clearTimeout(modalExpiryTimer.current);
                    if (clock) modalExpiryTimer.current = armRazorpayExpiry(checkout, clock.deadline, () => { razorpayRef.current = null; checkoutWindowEnded(); });
                    checkout.open();
                    return;
                }

                if (typeof result.subscription_id !== 'string' || !result.subscription_id) throw new CheckoutError('We couldn’t open Razorpay. Try again or choose another payment option.');
                const checkout = new window.Razorpay({
                    key: result.keyId,
                    subscription_id: result.subscription_id,
                    name: 'QS-VC',
                    description: `QS-VC ${plan.name} ${billing} plan${isTrialCheckout ? ` · ${options.trialDays}-day free trial` : ''}`,
                    prefill: { email: result.email || session.profile?.email || '' },
                    theme: { color: '#087d83' },
                    ...(clock ? { timeout: Math.max(1, Math.ceil((clock.deadline - Date.now()) / 1000)) } : {}),
                    handler: async (confirmation: Record<string, unknown>) => {
                        verificationStarted.current = true;
                        window.clearTimeout(modalExpiryTimer.current);
                        setCheckoutPhase('verifying');
                        setBusy(true);
                        try {
                            const verified = await fetch(`${AUTH_API}/api/auth/billing/razorpay/verify`, {
                                method: 'POST',
                                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                    paymentId: confirmation.razorpay_payment_id,
                                    subscriptionId: confirmation.razorpay_subscription_id || result.subscription_id,
                                    signature: confirmation.razorpay_signature,
                                }),
                            });
                            if (!verified.ok) throw new Error();
                            setMessage('We’re confirming your payment setup.');
                            const current = await refreshPaymentStatus();
                            if (current) await confirmEntitlement(current);
                            setStatusAttempt(value => value + 1);
                        } catch {
                            setError('We couldn’t confirm your payment setup yet. Check your plan status before trying again.');
                        } finally {
                            setBusy(false);
                        }
                    },
                    modal: { ondismiss: () => {
                        window.clearTimeout(modalExpiryTimer.current); razorpayRef.current = null;
                        if (verificationStarted.current) return;
                        setCheckoutPhase(previous => previous === 'confirmed' || previous === 'verifying' || previous === 'expired' ? previous : 'dismissed');
                        setMessage('Checkout closed. Check your plan status if you already approved payment.');
                        setStatusAttempt(value => value + 1);
                    } },
                });
                checkout.on('payment.failed', () => setError('Razorpay couldn’t approve your payment method. Try again or choose another payment option.'));
                razorpayRef.current = checkout;
                window.clearTimeout(modalExpiryTimer.current);
                if (clock) modalExpiryTimer.current = armRazorpayExpiry(checkout, clock.deadline, () => { razorpayRef.current = null; checkoutWindowEnded(); });
                checkout.open();
                return;
            }

            if (result.mode !== cashfreeMode) throw new CheckoutError('Payment configuration changed. Refresh this page and try again.');
            if (oneTime) {
                await openCashfreeOrder(result.sessionId, result.mode);
                setMessage('We’re waiting for Cashfree to confirm your payment.');
            } else {
                await openCashfreeSubscription(result.sessionId, result.mode, cashfree);
                setMessage('We’re waiting for Cashfree to confirm your payment setup.');
            }
        } catch (cause) {
            setError(cause instanceof CheckoutError ? cause.message : 'We couldn’t open checkout. Please try again.');
        } finally {
            setBusy(false);
        }
    }

    async function cancelSubscription() {
        if (!paymentStatus?.id || !token || paymentStatus.billingMode !== 'subscription') return;
        setBusy(true);
        setError('');
        try {
            const response = await fetch(`${AUTH_API}/api/auth/billing/cancel`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ subscriptionId: paymentStatus.id }),
            });
            const result = await responseJson(response);
            if (!response.ok) {
                const messages: Record<string, string> = {
                    CANCELLATION_NOT_CONFIGURED: 'Cancellation is unavailable. Contact support to cancel your renewal.',
                    CANCELLATION_PROVIDER_UNAVAILABLE: 'The payment provider could not confirm cancellation. Check your subscription before trying again.',
                    CANCELLATION_STORAGE_UNAVAILABLE: 'We could not save your cancellation status. Check your subscription before trying again.',
                };
                setError(messages[typeof result?.code === 'string' ? result.code : ''] || 'We couldn’t confirm your cancellation. Check your subscription before trying again.');
                return;
            }
            await refreshPaymentStatus().catch(() => undefined);
            const currentPeriodEnd = typeof result?.currentPeriodEnd === 'string' ? result.currentPeriodEnd : '';
            setMessage(paymentStatus.status === 'pending' ? 'Pending checkout cancelled.' : currentPeriodEnd
                ? `Renewal is cancelled. Your paid access remains until ${new Date(currentPeriodEnd).toLocaleDateString()}.`
                : 'Renewal is cancelled.');
        } catch {
            setError('We couldn’t confirm your cancellation. Check your subscription before trying again.');
        } finally {
            setBusy(false);
        }
    }

    const pageTitle = showTrialFlow ? `Set up your ${plan?.name || ''} trial.` : 'Review and check out';
    const introCopy = showTrialFlow
        ? `One free ${options.trialDays}-day trial per account. Your trial starts when recurring payments are approved and lasts at least ${options.trialDays} days. You’ll see the first charge date before you approve.`
        : oneTime
            ? `Pay once for ${billing === 'annual_prepaid' ? '1 full year (365 days)' : '1 month (30 days)'} with zero auto-renewal.`
            : 'Review the monthly price, GST and renewal terms before continuing.';
    const displayedSettlementTotal = priceReady ? formatMoney(providerPrice.totalAmount, providerPrice.currency) : '';
    const promotion = providerPrice.promotion;
    const promotionTerms = promotion
        ? `${promotion.percent}% off for the first ${promotion.cycles} paid month${promotion.cycles === 1 ? '' : 's'}, then ${formatMoney(promotion.regularTotalAmount, providerPrice.currency)}/month including GST.` : '';
    const trialFirstChargeCopy = priceReady
        ? `First monthly charge is ${displayedSettlementTotal} ${providerPrice.currency}, including GST. You won’t be charged a plan fee until at least ${options.trialDays} days after approval.`
        : `You won’t be charged a plan fee until at least ${options.trialDays} days after approval.`;
    const activeStep = checkoutPhase === 'confirmed' ? 4 : checkoutClock || isProviderReturn ? 4 : isAuthReady ? (gatewayReady && consent ? 3 : 2) : 1;
    const fxDateLabel = options.fx?.date ? formatRateDate(options.fx.date) : currencyRates.rateDate ? formatRateDate(currencyRates.rateDate) : '';
    const periodUnitLabel = billing === 'annual_prepaid' ? '/ year' : billing === 'one_month' ? '/ 30 days' : '/ month';
    const ctaLabel = busy
        ? 'Opening secure checkout…'
        : isTrialCheckout
            ? 'Approve recurring payments'
            : oneTime
                ? `Pay ${hasServerDisplayQuote && settlesDirectlyInSelected ? primaryTotalText : displayedSettlementTotal} once`
                : 'Continue to monthly checkout';

    return <div className="public-site qs-product payment-experience"><SiteNav /><main id="main-content" className="public-container payment-page">
        <Link className="payment-back-link" to={pricingHref}>← Back to plans</Link>
        <header className="public-page-intro"><h1>{pageTitle}</h1><p>{introCopy}</p></header>
        {!plan ? <section className="payment-summary"><h2>Choose a plan first.</h2><p>Select Basic, Starter, Pro or Business to review payment options.</p><Link to={pricingHref}>View plans</Link></section>
            : isAdmin ? <section className="payment-admin-access" role="status"><h2>You already have every feature.</h2><p>There is no need to start a trial or set up a monthly plan.</p><Link className="btn-primary" to="/app">Go to meetings</Link></section>
            : <>
                <ol className="payment-stepper" aria-label="Checkout steps">
                    {['Plan & term', 'Account & currency', 'Payment method', 'Confirmation'].map((label, index) => {
                        const step = index + 1;
                        return <li key={label} className={step < activeStep ? 'is-complete' : step === activeStep ? 'is-current' : ''}>
                            <span className="payment-stepper-num" aria-hidden="true">{step < activeStep ? '✓' : step}</span>
                            <span>{label}</span>
                        </li>;
                    })}
                </ol>
                <div className="payment-layout">
                    <section className="payment-plan-review" aria-labelledby="selected-plan-title">
                        <div className="payment-plan-heading">
                            <span className="mi" aria-hidden="true">{plan.icon}</span>
                            <div>
                                <h2 id="selected-plan-title">QS-VC {plan.name}</h2>
                                <p className="payment-plan-tagline">{justification?.headline || plan.desc}</p>
                            </div>
                        </div>
                        <p className="payment-best-for"><strong>Best for:</strong> {justification?.bestFor}</p>
                        <p className="payment-why-choose">{justification?.whyChoose}</p>
                        {justification && <ul className="payment-feature-list" aria-label={`Features included in ${plan.name}`}>
                            {justification.features.map(feature => (
                                <li key={feature}><span className="mi" aria-hidden="true">check_circle</span><span>{feature}</span></li>
                            ))}
                        </ul>}

                        <div className="payment-term-picker" role="group" aria-label="Choose billing term">
                            <div className="payment-term-picker-head">
                                <strong>Choose how you want to pay</strong>
                                <Link to={pricingHref}>Compare all plans</Link>
                            </div>
                            <div className="payment-term-grid">
                                {PRIMARY_BILLING_PERIODS.map(term => {
                                    const meta = BILLING_TERM_INFO[term];
                                    const selected = billing === term;
                                    return <button key={term} type="button" className={`payment-term-card${selected ? ' is-selected' : ''}`}
                                        aria-pressed={selected} onClick={() => switchBilling(term)}>
                                        <span className="payment-term-top">
                                            <strong>{meta.shortLabel}</strong>
                                            <span className="payment-term-badge">{meta.badge}</span>
                                        </span>
                                        <small>{meta.durationLabel}</small>
                                        <span className="payment-term-desc">{meta.bestFor}</span>
                                    </button>;
                                })}
                            </div>
                            {billing === 'annual' && <p className="payment-annual-note" role="status">
                                You selected <strong>Annual rate · billed monthly</strong> (12 monthly payments at ~17% off).
                                {' '}<button type="button" className="payment-inline-btn" onClick={() => switchBilling('annual_prepaid')}>Switch to 1-year prepaid instead</button>.
                            </p>}
                            <p className="payment-term-rationale">{termMeta.summary}</p>
                        </div>
                    </section>

                    <section className="payment-summary" aria-labelledby="order-title">
                        <h2 id="order-title">Order summary</h2>
                        <p className="payment-order-plan">QS-VC {plan.name}</p>
                        <p>{termMeta.label} · {termMeta.durationLabel}</p>
                        <CurrencyRateSelector id="payment-currency" label="Checkout currency" value={currencyRates} />
                        {priceReady ? <div className="payment-breakdown" aria-label={`${gatewayName(gateway, billingMode)} price breakdown`}>
                            <p><span>Plan price ({billing === 'annual_prepaid' ? '12 months' : 'per user'})</span><strong>{(promotion || providerPrice.launchOffer) && displayCurrency === providerPrice.currency && <s className="payment-regular-price">{formatMoney(promotion?.regularBaseAmount || providerPrice.launchOffer?.regularBaseAmount || '', providerPrice.currency)} </s>}{primaryBaseText}</strong></p>
                            {providerPrice.launchOffer && oneTime && <p className="payment-offer-note">
                                <strong>{providerPrice.launchOffer.label}</strong> applied ({providerPrice.launchOffer.percent}% off).
                                {' '}Auto-expires {formatDate(providerPrice.launchOffer.endsAt)}.
                            </p>}
                            {promotion && <p className="payment-offer-note">{promotionTerms}</p>}
                            {!oneTime && !promotion && options.launchOffer && <p className="payment-offer-note">
                                <strong>Launch tip:</strong> Switch to <em>1 Month Pass</em> or <em>1 Year</em> prepaid (or choose Cashfree recurring) to apply your {options.launchOffer.percent}% launch discount automatically.
                            </p>}
                            <p><span>GST / tax ({options.taxPercent}%)</span><strong>{primaryTaxText}</strong></p>
                            {annualSavingsInr > 0 && (billing === 'annual_prepaid' || billing === 'annual') && <p className="payment-savings-row"><span>Annual savings vs. monthly</span><strong>Save {formatMoney(annualSavingsInr, 'INR')}</strong></p>}
                            <p className="payment-total"><span>{options.paymentsEnabled && gatewayReady ? (oneTime ? 'One-time total' : 'Monthly total per user') : (oneTime ? 'Estimated total' : 'Proposed monthly total per user')}</span><strong>{primaryTotalText}<small> {periodUnitLabel}</small></strong></p>
                            {!settlesDirectlyInSelected && <p className="payment-conversion">
                                <span>Actual charge ({providerPrice.currency} settlement)</span>
                                <strong>{displayedSettlementTotal}</strong>
                            </p>}
                            {totalAmountDisplay && selectedCurrency !== providerPrice.currency && <p className="payment-conversion"><span>Approx. in {selectedCurrency}</span><strong>{totalAmountDisplay}</strong></p>}
                        </div> : <div className="payment-status" role="status"><span className="mi" aria-hidden="true">info</span><p>{optionsLoaded || optionsError ? 'We couldn’t load the price for this plan.' : 'Loading current price…'}</p></div>}
                        {priceReady && !isCurrentPlan && !blockPlanChange && (!showTrialFlow || isTrialCheckout) && <div className="payment-due-today">
                            <span>{isTrialCheckout ? 'Plan fee today' : gatewayReady && options.paymentsEnabled ? 'Due at checkout' : 'Proposed charge'}</span>
                            <strong>{isTrialCheckout ? formatMoney(0, providerPrice.currency) : settlesDirectlyInSelected ? primaryTotalText : displayedSettlementTotal}</strong>
                            <small>{isTrialCheckout
                                ? `First plan charge at least ${options.trialDays} days after approval. Any payment-method verification is shown by the provider.`
                                : settlesDirectlyInSelected
                                    ? `Includes ${options.taxPercent}% GST. Charged directly in ${providerPrice.currency}${oneTime ? ' — one-time payment only.' : '.'}`
                                    : `Includes ${options.taxPercent}% GST. Your card/bank converts ${providerPrice.currency} to ${selectedCurrency}.${fxDateLabel ? ` FX ref. ${fxDateLabel}.` : ''}`}</small>
                        </div>}
                        <p className="payment-note">
                            {renewalTermCopy && `${renewalTermCopy} `}
                            {settlesDirectlyInSelected
                                ? `Checkout is charged directly in ${selectedCurrency}.`
                                : options.fx?.source === 'unavailable'
                                    ? 'Live FX rates are currently unavailable, so totals are quoted in INR.'
                                    : `Converted amounts use ${options.fx?.source === 'configured' ? 'configured' : 'ECB reference'} rates${fxDateLabel ? ` (${fxDateLabel})` : ''}.`}
                        </p>
                        {showTrialFlow && <div className="payment-trial-summary-note">
                            <strong>No plan fee during the trial.</strong>
                            <span>{trialFirstChargeCopy}</span>
                            <span>Your account gets one trial across all paid plans.</span>
                        </div>}
                        {trialRedirectNotice && <div className="payment-status" role="status"><span className="mi" aria-hidden="true">info</span><p>{trialRedirectNotice}</p></div>}
                        <Link className="payment-change-plan" to={pricingHref}>Choose a different plan</Link>
                    </section>

                    <section className="payment-options" aria-labelledby="gateway-title">
                        <h2>Contact information</h2>
                        <p className="payment-details-intro">Your {oneTime ? 'pass' : 'subscription'} belongs to your signed-in QS-VC account.</p>
                        {session.status === 'checking' && <div className="payment-status" role="status"><span className="mi" aria-hidden="true">schedule</span><p>Checking your account…</p></div>}
                        {session.status !== 'checking' && !isAuthReady && !(showTrialFlow && optionsLoaded && enabledGateways.length > 0 && checkoutGateways.length === 0) && <div className="payment-status" role="status">
                            <span className="mi" aria-hidden="true">info</span>
                            <p>{showTrialFlow ? 'Sign in or create an account to continue setting up your selected trial.' : 'Sign in or create an account to continue to checkout.'} Your plan choice will be kept when you return.</p>
                            <div className="payment-auth-actions">
                                <Link className="btn-primary" to={`/login?next=${encodeURIComponent(signInNext)}`}>Sign in</Link>
                                <Link className="btn-secondary" to={`/signup?next=${encodeURIComponent(signInNext)}`}>Create account</Link>
                            </div>
                        </div>}
                        {isAuthReady && session.profile?.email && <label className="payment-account-email">
                            <span>Billing account</span>
                            <input type="email" value={session.profile.email} readOnly aria-readonly="true" />
                            <small>Receipt and plan activation are tied to this account email.</small>
                        </label>}
                        {isAuthReady && needsIndianMobile && <label className="payment-account-email">
                            <span>Indian mobile number</span>
                            <input type="tel" autoComplete="tel" inputMode="tel" value={phoneNumber}
                                onChange={event => setPhoneNumber(event.target.value)} placeholder="+91 98765 43210"
                                aria-describedby="payment-phone-help" />
                            <small id="payment-phone-help">Cashfree requires an Indian mobile number. We’ll save it to your account.</small>
                        </label>}
                        {isTrialIntent && isAuthReady && entitlements.loading && <div className="payment-status" role="status"><span className="mi" aria-hidden="true">schedule</span><p>Checking trial eligibility…</p></div>}
                        {optionsError && <div className="payment-status payment-status--error"><span className="mi" aria-hidden="true">error</span><p role="alert">{optionsRetryAt ? 'Too many requests. Payment options will retry shortly.' : OPTIONS_UNAVAILABLE}</p><button className="payment-cancel payment-retry" type="button" disabled={Boolean(optionsRetryAt)} onClick={() => { setOptionsError(false); setOptionsAttempt(value => value + 1); }}>Try again</button></div>}
                        <h2 id="gateway-title" className="payment-method-title">Choose a payment provider</h2>
                        <p className="payment-details-intro">{oneTime
                            ? 'Select a provider for your one-time prepaid payment. Choose Razorpay or PayPal for direct non-INR checkout when enabled.'
                            : 'Choose a provider here. Add or change your card or UPI details in its checkout. Each new approval window lasts three minutes. Cashfree and PayPal open their own pages; return here to check status.'}</p>
                        <PaymentProviderChoices selected={gateway} available={checkoutGateways} providers={options.providers}
                            loading={!optionsLoaded && !optionsError} disabled={!isAuthReady || busy || isProviderReturn}
                            billingMode={billingMode} selectedCurrency={selectedCurrency}
                            onSelect={item => { setGateway(item); setConsent(false); }} />
                        {gatewayReady && providerPrice.mode === 'test' && <p className="payment-note" role="status">Test mode — payments are simulated.</p>}
                        {!optionsLoaded && !optionsError && <div className="payment-status" role="status"><span className="mi" aria-hidden="true">schedule</span><p>Loading payment providers…</p></div>}
                        {optionsLoaded && !options.paymentsEnabled && <div className="payment-status" role="status"><span className="mi" aria-hidden="true">info</span><p>Payment methods are temporarily unavailable. Please try again later.</p></div>}
                        {optionsLoaded && options.paymentsEnabled && enabledGateways.length === 0 && checkoutGateways.length === 0 && <div className="payment-status" role="status"><span className="mi" aria-hidden="true">info</span><p>{oneTime ? 'One-time payments are currently unavailable for this plan.' : 'Recurring payments are currently unavailable for this plan.'}</p></div>}
                        {optionsLoaded && options.paymentsEnabled && showTrialFlow && enabledGateways.length > 0 && checkoutGateways.length === 0 && <div className="payment-status" role="status"><span className="mi" aria-hidden="true">info</span><p>A free trial is currently unavailable for this plan. You can still choose a paid plan.</p><Link className="payment-trial-paid-link" to={`/payment?plan=${encodeURIComponent(plan.name)}${billingQuery}`}>Continue without a trial</Link></div>}
                        {isCurrentPlan && !paymentStatus && <div className="payment-status" role="status">
                            <span className="mi" aria-hidden="true">subscriptions</span>
                            <p>Your account already has access to {plan.name}.</p>
                        </div>}
                        {paymentStatus && !isProviderReturn && ['active', 'pending', 'past_due', 'cancelled'].includes(paymentStatus.status) && <div className="payment-status" role="status">
                            <span className="mi" aria-hidden="true">subscriptions</span>
                            <p>{paymentStatus.status === 'cancelled'
                                ? `Your ${planLabel(paymentStatus.plan)} renewal is cancelled${paymentStatus.currentPeriodEnd ? `; access continues through ${new Date(paymentStatus.currentPeriodEnd).toLocaleDateString()}` : ''}.`
                                : paymentStatus.billingMode === 'one_time'
                                    ? `Your ${planLabel(paymentStatus.plan)} prepaid pass is ${paymentStatus.status.replace('_', ' ')}${paymentStatus.currentPeriodEnd ? ` through ${new Date(paymentStatus.currentPeriodEnd).toLocaleDateString()}` : ''}. It will not auto-renew.`
                                    : `Your ${planLabel(paymentStatus.plan)} monthly subscription is ${paymentStatus.status.replace('_', ' ')}${paymentStatus.currentPeriodEnd ? ` through ${new Date(paymentStatus.currentPeriodEnd).toLocaleDateString()}` : ''}.`}</p>
                        </div>}
                        {pendingPriceChanged && <p className="payment-note" role="status">Your pending checkout has an earlier price. Cancel it below, then start again to use this offer. We won’t change an existing payment agreement without your approval.</p>}
                        {blockPlanChange && <div className="payment-status" role="status">
                            <span className="mi" aria-hidden="true">info</span>
                            <p>Finish or cancel your pending checkout before choosing another plan.</p>
                        </div>}
                        {isUpgrade && <p className="payment-note" role="status">Your upgrade starts a new billing period at the displayed price after payment is confirmed. Your current plan stays available until then. We’ll cancel its future renewals after the upgrade succeeds. Unused time is not credited, and a second free trial is not included.</p>}
                        {(checkoutClock || isProviderReturn || paymentStatus?.authorizationPending || (!oneTime && paymentStatus?.status === 'expired')) && <CheckoutProgress
                            clock={checkoutClock} phase={paymentStatus?.authorizationPending && checkoutPhase !== 'confirmed' ? 'verifying' : checkoutPhase}
                            summary={`QS-VC ${plan.name} · ${gatewayName(trackedPaymentStatus?.provider || gateway, billingMode)}${isTrialIntent || isTrialCheckout ? ` · Plan fee today ${formatMoney(0, trackedPaymentStatus?.currency || providerPrice.currency || 'INR')}. Provider payment-method verification may apply.` : trackedPaymentStatus?.totalAmount && trackedPaymentStatus.currency ? ` · Checkout total ${formatMoney(trackedPaymentStatus.totalAmount, trackedPaymentStatus.currency)}` : priceReady ? ` · Checkout total ${displayedSettlementTotal}` : ''}`}
                            hosted={(trackedPaymentStatus?.provider || gateway) !== 'razorpay'} canRetry={paymentStatus?.canRetry === true}
                            checking={checkingPayment} onExpired={checkoutWindowEnded}
                            onRefresh={() => setStatusAttempt(value => value + 1)}
                            onRetry={() => { if (paymentStatus?.canRetry !== true) return; setConsent(false); setCheckoutClock(null); setPaymentStatus(null); setCheckoutPhase('awaiting'); setMessage('Review the total and approve a new checkout.'); navigate(signInNext, { replace: true }); }} />}
                        {message && <div className={`payment-status${checkoutPhase === 'confirmed' ? ' payment-status--success' : ''}`} role="status"><span className="mi" aria-hidden="true">info</span><p>{message}</p></div>}
                        {(checkoutPhase === 'confirmed' || isCurrentPlan) && (
                            <div className="payment-actions-banner" style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '10px' }}>
                                {plan.name === 'Business' && (
                                    <Link className="btn-primary" to="/business">Open Business Team Dashboard</Link>
                                )}
                                <Link className="btn-secondary" to="/workspace">Open Plan & Workspaces</Link>
                            </div>
                        )}
                        {error && <div className="payment-status payment-status--error" role="alert"><span className="mi" aria-hidden="true">error</span><p>{error}</p></div>}
                        {isAuthReady && checkoutGateways.length > 0 && !isCurrentPlan && !blockPlanChange && !isProviderReturn && (!showTrialFlow || isTrialCheckout) && <>
                            <label className="payment-consent">
                                <SelectionInput type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} />
                                <span>{oneTime
                                    ? `I confirm a one-time payment of ${displayedSettlementTotal} (${providerPrice.currency}) via ${gatewayName(gateway, 'one_time')} for ${billing === 'annual_prepaid' ? '365 days' : '30 days'} of QS-VC ${plan.name} access, including ${options.taxPercent}% GST. No recurring charge or auto-renewal will be created.`
                                    : promotion
                                        ? `I authorize ${gatewayName(gateway)} to charge ${displayedSettlementTotal} per month for the first ${promotion.cycles} paid month${promotion.cycles === 1 ? '' : 's'}${isTrialCheckout ? ' after my free trial' : ''}, then ${formatMoney(promotion.regularTotalAmount, providerPrice.currency)} per month, including ${options.taxPercent}% GST. ${isTrialCheckout ? 'No plan fee is charged during the trial. ' : ''}${renewalTermCopy}`
                                        : isTrialCheckout
                                            ? `I authorize ${gatewayName(gateway)} to charge ${displayedSettlementTotal || 'the displayed monthly total'} each month after my trial, including ${options.taxPercent}% GST. No plan fee is charged during the trial. ${renewalTermCopy}`
                                            : `I authorize ${gatewayName(gateway)} to charge ${displayedSettlementTotal || 'the recurring monthly total shown above'} each month, including ${options.taxPercent}% GST. ${renewalTermCopy}`}</span>
                            </label>
                            {isTrialCheckout && <p className="payment-trial-first-charge">{trialFirstChargeCopy}</p>}
                            <button className="btn-primary payment-checkout-button" type="button" onClick={() => void beginCheckout()} disabled={!consent || busy || Boolean(paymentStatus?.authorizationPending) || Boolean(!oneTime && checkoutClock && Date.now() >= checkoutClock.deadline && paymentStatus?.canRetry !== true) || (!oneTime && paymentStatus?.status === 'expired' && paymentStatus.canRetry !== true) || !paymentStatusReady || !options.paymentsEnabled || !gatewayReady || !priceReady || !renewalTermsReady} aria-busy={busy}>
                                {ctaLabel}
                            </button>
                        </>}
                        {isAuthReady && paymentStatus?.id && paymentStatus.billingMode === 'subscription' && ['active', 'pending', 'past_due'].includes(paymentStatus.status) && <button className="payment-cancel" type="button" onClick={() => void cancelSubscription()} disabled={busy}>{busy ? 'Cancelling…' : paymentStatus.status === 'pending' ? 'Cancel checkout' : 'Cancel renewal'}</button>}
                        {(!providerPrice?.enabled || !renewalTermsReady) && optionsLoaded && options.paymentsEnabled && providerPrice?.enabled && <p className="payment-note" role="status">Payment terms are unavailable right now. Please try again later.</p>}
                        <p className="payment-cancel-note">{oneTime ? 'One-time passes never auto-renew.' : 'Return here anytime to cancel future renewals.'}</p>
                        <Link className="payment-contact" to={`/contact?interest=${plan.name}`}>Contact us about this plan</Link>
                    </section>
                </div>

                <details className="payment-compare-drawer">
                    <summary>
                        <span className="mi" aria-hidden="true">compare</span>
                        <span>Compare QS-VC with Google Meet, Zoho, Zoom &amp; Teams</span>
                        <span className="mi payment-compare-chevron" aria-hidden="true">expand_more</span>
                    </summary>
                    <PlatformComparisonTable compact />
                </details>
            </>}
    </main><SiteFooter /></div>;
}
