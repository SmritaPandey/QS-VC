import { expect, it } from 'vitest';
import {
    applyDiscountMinor,
    getAnnualSavingsMinor,
    getAnnualSavingsPercent,
    getBillingDurationDays,
    getIntroPrice,
    getLaunchOffer,
    getPlanPrice,
    isLaunchOfferActive,
    isOneTimeBilling,
} from './payment-pricing.mjs';

it.each([
    ['basic', 'monthly', 5700, 1026, 6726, 3],
    ['basic', 'annual', 4750, 855, 5605, 3],
    ['pro', 'monthly', 95920, 17266, 113186, 1],
    ['pro', 'annual', 79920, 14386, 94306, 1],
] as const)('computes %s %s promotional charges with GST on the discounted amount', (plan, billing, baseAmountMinor, taxAmountMinor, totalAmountMinor, cycles) => {
    expect(getIntroPrice(plan, billing)).toMatchObject({ baseAmountMinor, taxAmountMinor, totalAmountMinor, cycles });
    expect(getPlanPrice(plan, billing)!.totalAmountMinor).toBeGreaterThan(totalAmountMinor);
});

it('leaves non-promotional plans and regular prices unchanged', () => {
    expect(getIntroPrice('starter')).toBeNull();
    expect(getIntroPrice('business')).toBeNull();
    expect(getPlanPrice('basic')).toMatchObject({ baseAmountMinor: 11400, totalAmountMinor: 13452 });
});

it('computes one-month and one-year prepaid prices with zero intro discount and exact savings', () => {
    expect(isOneTimeBilling('one_month')).toBe(true);
    expect(isOneTimeBilling('annual_prepaid')).toBe(true);
    expect(isOneTimeBilling('monthly')).toBe(false);
    expect(isOneTimeBilling('annual')).toBe(false);
    expect(getBillingDurationDays('one_month')).toBe(30);
    expect(getBillingDurationDays('annual_prepaid')).toBe(365);
    expect(getBillingDurationDays('monthly')).toBeNull();
    expect(getIntroPrice('basic', 'one_month')).toBeNull();
    expect(getIntroPrice('pro', 'annual_prepaid')).toBeNull();

    expect(getPlanPrice('basic', 'one_month')).toMatchObject({ baseAmountMinor: 11400, taxAmountMinor: 2052, totalAmountMinor: 13452 });
    expect(getPlanPrice('basic', 'annual_prepaid')).toMatchObject({ baseAmountMinor: 114000, taxAmountMinor: 20520, totalAmountMinor: 134520 });
    expect(getPlanPrice('pro', 'annual_prepaid')).toMatchObject({ baseAmountMinor: 1198800, taxAmountMinor: 215784, totalAmountMinor: 1414584 });
    expect(getAnnualSavingsMinor('basic')).toBe(22800);
    expect(getAnnualSavingsPercent('basic')).toBe(17);
    expect(getAnnualSavingsPercent('business')).toBe(17);
});

it('applies 20% first-time 1-month launch offer and 10% across all other categories, expiring on Apr 1 2027 IST', () => {
    const duringLaunch = new Date('2026-12-25T12:00:00+05:30');
    const afterExpiry = new Date('2027-04-01T00:00:00+05:30');
    const beforeLaunch = new Date('2026-11-30T23:59:59+05:30');

    expect(isLaunchOfferActive(beforeLaunch)).toBe(false);
    expect(isLaunchOfferActive(duringLaunch)).toBe(true);
    expect(isLaunchOfferActive(afterExpiry)).toBe(false);

    expect(getLaunchOffer('basic', 'one_month', { isFirstTimeUser: true, now: duringLaunch })).toMatchObject({ percent: 20, firstTimeOnly: true });
    expect(getLaunchOffer('basic', 'one_month', { isFirstTimeUser: false, now: duringLaunch })).toMatchObject({ percent: 10, firstTimeOnly: false });
    expect(getLaunchOffer('starter', 'monthly', { isFirstTimeUser: true, now: duringLaunch })).toMatchObject({ percent: 10, cycles: 3 });
    expect(getLaunchOffer('pro', 'annual_prepaid', { isFirstTimeUser: true, now: duringLaunch })).toMatchObject({ percent: 10, cycles: 1 });
    expect(getLaunchOffer('business', 'annual', { isFirstTimeUser: false, now: duringLaunch })).toMatchObject({ percent: 10, cycles: 3 });

    expect(getLaunchOffer('basic', 'one_month', { isFirstTimeUser: true, now: afterExpiry })).toBeNull();
    expect(getLaunchOffer('pro', 'annual_prepaid', { isFirstTimeUser: true, now: afterExpiry })).toBeNull();

    // Verify exact discounted totals (with 18% GST) for Starter 1-month first-time (20%) & Pro 1-year prepaid (10%)
    expect(applyDiscountMinor(getPlanPrice('starter', 'one_month')!.baseAmountMinor, 20)).toEqual({
        baseAmountMinor: 24720,
        taxAmountMinor: 4450,
        totalAmountMinor: 29170,
    });
    expect(applyDiscountMinor(getPlanPrice('pro', 'annual_prepaid')!.baseAmountMinor, 10)).toEqual({
        baseAmountMinor: 1078920,
        taxAmountMinor: 194206,
        totalAmountMinor: 1273126,
    });
});
