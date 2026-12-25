export type PaidPlanKey = 'basic' | 'starter' | 'pro' | 'business';
export type BillingPeriod = 'one_month' | 'monthly' | 'annual' | 'annual_prepaid';
export type SupportedCurrency = 'INR' | 'USD' | 'EUR' | 'GBP' | 'SGD' | 'CAD' | 'AUD' | 'JPY' | 'CHF';
export interface PlanPrice {
    baseAmountMinor: number;
    currency: 'INR';
    taxPercent: 18;
    taxAmountMinor: number;
    totalAmountMinor: number;
}
export const GST_PERCENT: 18;
export const TRIAL_DAYS: 14;
export const PAID_PLAN_NAMES: readonly ['Basic', 'Starter', 'Pro', 'Business'];
export const BILLING_PERIODS: readonly ['one_month', 'monthly', 'annual', 'annual_prepaid'];
export const SUPPORTED_CURRENCIES: readonly SupportedCurrency[];
export const PLAN_PRICES: Readonly<Record<PaidPlanKey, Readonly<{ monthly: number; annual: number }>>>;
export function isOneTimeBilling(billing: BillingPeriod): billing is 'one_month' | 'annual_prepaid';
export function getBillingDurationDays(billing: BillingPeriod): 30 | 365 | null;
export function getPlanPrice(plan: PaidPlanKey, billing?: BillingPeriod): PlanPrice | null;
export function getAnnualSavingsMinor(plan: PaidPlanKey): number;
export function getAnnualSavingsPercent(plan: PaidPlanKey): number;
export const PLAN_OFFERS: Readonly<Partial<Record<PaidPlanKey, Readonly<{ percent: number; cycles: number; label: string }>>>>;
export function getIntroPrice(plan: PaidPlanKey, billing?: BillingPeriod): (PlanPrice & { percent: number; cycles: number; label: string }) | null;
