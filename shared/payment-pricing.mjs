export const GST_PERCENT = 18;
export const TRIAL_DAYS = 14;
export const PAID_PLAN_NAMES = Object.freeze(['Basic', 'Starter', 'Pro', 'Business']);
export const BILLING_PERIODS = Object.freeze(['one_month', 'monthly', 'annual', 'annual_prepaid']);
export const SUPPORTED_CURRENCIES = Object.freeze(['INR', 'USD', 'EUR', 'GBP', 'SGD', 'CAD', 'AUD', 'JPY', 'CHF']);

/** Base per-user monthly price in minor INR units (paise). */
export const PLAN_PRICES = Object.freeze({
    basic: Object.freeze({ monthly: 11400, annual: 9500 }),
    starter: Object.freeze({ monthly: 30900, annual: 25700 }),
    pro: Object.freeze({ monthly: 119900, annual: 99900 }),
    business: Object.freeze({ monthly: 193800, annual: 161500 }),
});

export const PLAN_OFFERS = Object.freeze({
    basic: Object.freeze({ percent: 50, cycles: 3, label: '50% off for 3 months' }),
    pro: Object.freeze({ percent: 20, cycles: 1, label: '20% off first month' }),
});

export function isOneTimeBilling(billing) {
    return billing === 'one_month' || billing === 'annual_prepaid';
}

export function getBillingDurationDays(billing) {
    if (billing === 'one_month') return 30;
    if (billing === 'annual_prepaid') return 365;
    return null;
}

export function getIntroPrice(plan, billing = 'monthly') {
    if (isOneTimeBilling(billing)) return null;
    const regular = getPlanPrice(plan, billing);
    const offer = PLAN_OFFERS[plan];
    if (!regular || !offer) return null;
    const baseAmountMinor = Math.round(regular.baseAmountMinor * (100 - offer.percent) / 100);
    const taxAmountMinor = Math.round(baseAmountMinor * GST_PERCENT / 100);
    return Object.freeze({
        ...regular,
        baseAmountMinor,
        taxAmountMinor,
        totalAmountMinor: baseAmountMinor + taxAmountMinor,
        ...offer,
    });
}

export function getPlanPrice(plan, billing = 'monthly') {
    if (!Object.hasOwn(PLAN_PRICES, plan) || !BILLING_PERIODS.includes(billing)) return null;
    const baseAmountMinor = billing === 'one_month'
        ? PLAN_PRICES[plan].monthly
        : billing === 'annual_prepaid'
            ? PLAN_PRICES[plan].annual * 12
            : PLAN_PRICES[plan][billing];
    const taxAmountMinor = Math.round((baseAmountMinor * GST_PERCENT) / 100);
    return Object.freeze({
        baseAmountMinor,
        currency: 'INR',
        taxPercent: GST_PERCENT,
        taxAmountMinor,
        totalAmountMinor: baseAmountMinor + taxAmountMinor,
    });
}

export function getAnnualSavingsMinor(plan) {
    if (!Object.hasOwn(PLAN_PRICES, plan)) return 0;
    return (PLAN_PRICES[plan].monthly - PLAN_PRICES[plan].annual) * 12;
}

export function getAnnualSavingsPercent(plan) {
    if (!Object.hasOwn(PLAN_PRICES, plan)) return 0;
    const yearlyMonthly = PLAN_PRICES[plan].monthly * 12;
    return Math.round(((yearlyMonthly - PLAN_PRICES[plan].annual * 12) / yearlyMonthly) * 100);
}
