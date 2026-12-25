import '../styles/product-shell.css';
import '../styles/pricing-comparison.css';
import { Link, useSearchParams } from 'react-router-dom';
import SiteNav from '../components/SiteNav';
import SiteFooter from '../components/SiteFooter';
import CurrencyRateSelector from '../components/CurrencyRateSelector';
import PlatformComparisonTable from '../components/PlatformComparisonTable';
import {
    BILLING_PERIODS,
    FIRST_MONTH_OFFER_PERCENT,
    LAUNCH_OFFER_PERCENT,
    PAID_PLAN_NAMES,
    PLAN_OFFERS,
    TRIAL_DAYS,
    applyDiscountMinor,
    getAnnualSavingsMinor,
    getLaunchOffer,
    getPlanPrice,
    isLaunchOfferActive,
    isOneTimeBilling,
    type BillingPeriod,
    type PaidPlanKey,
} from '../../../../shared/payment-pricing.mjs';
import { BILLING_TERM_INFO, PLAN_JUSTIFICATIONS, PRIMARY_BILLING_PERIODS } from '../lib/plan-catalog';
import { formatConvertedAmount, useCurrencyRates } from '../lib/currency-rates';
import { useSession } from '../lib/use-session';
import { useEntitlements } from '../lib/entitlements';
import RECORDING_STORAGE_GIB from '../../../../shared/recording-storage-gib.json';
import PLAN_LEVEL from '../../../../shared/plan-levels.json';

export const plans = PAID_PLAN_NAMES.map(name => ({
    name,
    key: name.toLowerCase() as PaidPlanKey,
    desc: {
        Basic: 'Everyday meetings for individuals and small teams.',
        Starter: 'Scheduling and captions for growing teams.',
        Pro: 'Multilingual meetings and cloud recording.',
        Business: 'Pro meeting tools for organisations.',
    }[name],
    icon: {
        Basic: 'person',
        Starter: 'calendar_month',
        Pro: 'workspace_premium',
        Business: 'groups',
    }[name],
    offer: PLAN_OFFERS[name.toLowerCase() as PaidPlanKey] || null,
    features: [...{
        Basic: ['Browser meetings', 'HD video, screen sharing and chat', 'Host controls', 'Background effects', 'AI noise suppression'],
        Starter: ['Everything in Basic', 'Webinar registration tools', 'AI captions where available', 'Private conversations up to 30 minutes'],
        Pro: ['Everything in Starter', 'Live translation where available', 'Private conversations without a plan time cap'],
        Business: ['Pro meeting features', 'Shared screen and chat', 'Webinar registration tools'],
    }[name], `${RECORDING_STORAGE_GIB[name.toLowerCase() as PaidPlanKey]} GiB cloud recording storage`],
}));

const enterpriseFeatures = [
    `${RECORDING_STORAGE_GIB.enterprise} GiB cloud recording storage per user on Enterprise Online`,
    'Deployment sized for your organisation', 'On-premises or air-gapped installation options',
    'SIP / H.323 room device options', 'White-label branding options', 'Support and SLA by agreement',
];

const capabilities = [
    ['Browser meetings', 'Available in the demo'],
    ['Screen sharing and chat', 'Available in the demo'],
    ['Captions and speech options', 'Check the Language menu in your meeting'],
    ['Meeting recording', 'Available to eligible signed-in hosts where recording is offered'],
    ['Organisation hosting and identity', 'Contact sales for options'],
];
const questions = [
    { question: 'Can I buy a plan now?', answer: 'Open checkout to see available payment methods. You’ll see the total and renewal terms before you approve payment.' },
    { question: 'Can I record a meeting?', answer: 'Signed-in hosts can record with Pro or an approved enterprise plan where recording is available. Hosts can download, share or delete their recordings.' },
    { question: 'Which languages can I use?', answer: 'Open Language in your meeting to see available captions and audio. Some languages offer captions only.' },
    { question: 'Can my organisation run QS-VC internally?', answer: 'Talk to us about a private workspace. We can discuss which devices and features your team needs, including offline access.' },
];

export default function PricingPage() {
    const [params, setParams] = useSearchParams();
    const rawBilling = params.get('billing');
    const billing: BillingPeriod = rawBilling && BILLING_PERIODS.includes(rawBilling as BillingPeriod)
        ? rawBilling as BillingPeriod
        : 'monthly';
    const setBilling = (period: BillingPeriod) => setParams({ billing: period }, { replace: true });
    const currencyRates = useCurrencyRates();
    const annual = billing === 'annual' || billing === 'annual_prepaid';
    const oneTime = isOneTimeBilling(billing);
    const termMeta = BILLING_TERM_INFO[billing];
    const formatPrice = (amount: number) => currencyRates.displayCurrency === 'INR'
        ? new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: Number.isInteger(amount) ? 0 : 2 }).format(amount)
        : formatConvertedAmount(amount, currencyRates.displayCurrency, currencyRates.rates);
    const session = useSession();
    const entitlements = useEntitlements();
    const isAdmin = entitlements.isPlatformAdmin;
    const upgradeTargets = { basic: 'Starter', starter: 'Pro', pro: 'Business', business: 'Enterprise' } as const;
    const currentTier = entitlements.plan.replace(/_trial$/, '');
    const upgradeTarget = session.status === 'authenticated' && entitlements.verified && !isAdmin
        ? upgradeTargets[currentTier as keyof typeof upgradeTargets] : undefined;
    const eligibleForTrial = !oneTime && !isAdmin && entitlements.plan === 'guest' && !entitlements.trialUsed
        && entitlements.status === 'paid_active' && !entitlements.loading
        && (session.status === 'anonymous' || entitlements.verified);
    const launchActive = isLaunchOfferActive();
    const isFirstTimeUser = session.status === 'anonymous'
        || (!entitlements.loading && entitlements.plan === 'guest' && !entitlements.trialUsed);

    return <div className="public-site public-plans qs-product pricing-page">
        <SiteNav />
        <main id="main-content" className="plan-wrap">
            <section className="pricing-comparison" aria-labelledby="pricing-title">
                {launchActive && <div className="pricing-launch-banner" role="status">
                    <span className="mi" aria-hidden="true">celebration</span>
                    <p>
                        <strong>QS-VC Launch Offer:</strong> {LAUNCH_OFFER_PERCENT}% off across all plans &amp; <strong>{FIRST_MONTH_OFFER_PERCENT}% off</strong> your first 1-month pass.
                        {' '}<span>Valid Dec 2026 – Mar 31, 2027 · Automatically ends Apr 1, 2027.</span>
                    </p>
                </div>}
                <div className="pricing-heading">
                <header className="pricing-comparison-intro">
                    <h1 id="pricing-title">Find your <span>QS-VC</span> plan</h1>
                    <p>Compare plans by price, meeting tools, storage, and flexible one-month, monthly, or annual billing.</p>
                    {upgradeTarget && <a className="account-workspace-link" href={`#plan-${upgradeTarget.toLowerCase()}`}>Compare {upgradeTarget}<span className="mi" aria-hidden="true">arrow_forward</span></a>}
                </header>
                <div className="pricing-comparison-controls">
                    <div className="pricing-billing-switch" role="group" aria-label="Billing period">
                        {PRIMARY_BILLING_PERIODS.map(period => {
                            const info = BILLING_TERM_INFO[period];
                            const pressed = billing === period || (period === 'annual_prepaid' && billing === 'annual');
                            return <button key={period} type="button" aria-pressed={pressed} onClick={() => setBilling(period)}>
                                {info.shortLabel}
                                {period === 'annual_prepaid' && <span className="pricing-switch-savings">Save ~17%</span>}
                            </button>;
                        })}
                    </div>
                    <CurrencyRateSelector id="pricing-currency" label="Checkout currency" value={currencyRates} />
                    <p className="pricing-billing-terms" role="status">
                        {termMeta.summary}
                        {billing === 'annual_prepaid' && <> Prefer monthly instalments? <button type="button" className="pricing-inline-link" onClick={() => setBilling('annual')}>Switch to annual rate billed monthly</button>.</>}
                        {billing === 'annual' && <> Prefer one upfront invoice? <button type="button" className="pricing-inline-link" onClick={() => setBilling('annual_prepaid')}>Switch to 1-year prepaid</button>.</>}
                    </p>
                </div>
                </div>
                <nav className="pricing-paths" aria-label="Jump to a plan">
                    <a href="#plan-free">Free</a>
                    {plans.map(item => <a key={item.key} href={`#plan-${item.key}`}>{item.name}</a>)}
                    <a href="#plan-enterprise">Enterprise</a>
                </nav>
                {isAdmin && <p className="pricing-admin-note">Your admin access includes all plans. <Link to="/app">Go to meetings</Link></p>}
                <div className="pricing-notices">
                    {eligibleForTrial && <p>One {TRIAL_DAYS}-day trial per eligible account. An approved payment method is required. Recording is unavailable during the trial.</p>}
                    <p className="pricing-promotion-notice">Introductory offers apply with Cashfree. Regular prices follow the offer period.</p>
                </div>
                <div className="pricing-offer-grid">
                    {plans.map((item, tier) => {
                        const upgrade = ['paid_active', 'trial_active'].includes(entitlements.status)
                            && entitlements.plan !== 'guest' && PLAN_LEVEL[entitlements.plan] < PLAN_LEVEL[item.key];
                        const launchOffer = getLaunchOffer(item.key, billing, { isFirstTimeUser: !upgrade && isFirstTimeUser });
                        const staticOffer = upgrade || oneTime ? null : item.offer;
                        const effectiveOffer = launchOffer && (!staticOffer || launchOffer.percent > staticOffer.percent)
                            ? { percent: launchOffer.percent, cycles: launchOffer.cycles, label: launchOffer.label, isLaunch: true, firstTimeOnly: launchOffer.firstTimeOnly }
                            : staticOffer
                                ? { percent: staticOffer.percent, cycles: staticOffer.cycles, label: staticOffer.label, isLaunch: false, firstTimeOnly: false }
                                : null;
                        const plan = { ...item, offer: effectiveOffer };
                        const price = getPlanPrice(plan.key, billing)!;
                        const annualBaseSavings = annual ? getAnnualSavingsMinor(plan.key) / 100 : 0;
                        const currencyQuery = currencyRates.displayCurrency !== 'INR' ? `&currency=${encodeURIComponent(currencyRates.displayCurrency)}` : '';
                        const checkout = `/payment?plan=${plan.name}&billing=${billing}${currencyQuery}`;
                        const alreadyIncluded = entitlements.status === 'paid_active'
                            && PLAN_LEVEL[entitlements.plan] >= PLAN_LEVEL[plan.key];
                        const featured = plan.key === (annual ? 'pro' : 'basic');
                        const offerPrice = plan.offer
                            ? applyDiscountMinor(price.baseAmountMinor, plan.offer.percent).baseAmountMinor
                            : price.baseAmountMinor;
                        const totalSavings = annual
                            ? (annualBaseSavings + (price.baseAmountMinor - offerPrice) / 100)
                            : 0;
                        const justification = PLAN_JUSTIFICATIONS[plan.key];
                        const rateSuffix = billing === 'annual_prepaid'
                            ? 'Per user/year, one-time payment'
                            : billing === 'one_month'
                                ? 'Per user for 30 days, one-time'
                                : annual
                                    ? 'Per user/month, billed monthly'
                                    : 'Per user/month, cancel anytime';
                        return <article tabIndex={-1} className={featured ? 'pricing-offer pricing-offer-featured' : 'pricing-offer'} id={`plan-${plan.key}`} key={plan.key}>
                            <div className="pricing-offer-header">
                                <div className="pricing-offer-title">
                                    <span className="pricing-layers" aria-hidden="true">
                                        {Array.from({ length: tier + 1 }, (_, index) =>
                                            <span key={index} style={{ transform: `translateZ(${index * 7}px)` }} />)}
                                    </span>
                                    <h2>{plan.name}</h2>
                                </div>
                                {featured && <span className="pricing-offer-recommended">Recommended</span>}
                                <p>{plan.desc}</p>
                                <p className="pricing-best-for">Best for: {justification.bestFor}</p>
                            </div>
                            <div className="pricing-offer-promotion">
                                {plan.offer && <span className="pricing-discount-label">{plan.offer.label}</span>}
                                {!plan.offer && oneTime && <span className="pricing-discount-label">{billing === 'annual_prepaid' ? 'Single invoice · No auto-renew' : '30-day pass · No auto-renew'}</span>}
                            </div>
                            <div className="pricing-offer-rate">
                                <div className="pricing-offer-amount">
                                    <strong>{formatPrice(offerPrice / 100)}</strong>
                                    {plan.offer && <span className="pricing-regular-price"><span className="sr-only">Regular price </span><s>{formatPrice(price.baseAmountMinor / 100)}</s></span>}
                                </div>
                                <p>{rateSuffix}</p>
                                {plan.offer && !oneTime && <p className="pricing-offer-renewal">Then {formatPrice(price.baseAmountMinor / 100)}/user/month{plan.offer.cycles > 1 ? ` after ${plan.offer.cycles} months` : ' after month 1'}.</p>}
                                {billing === 'one_month' && launchOffer?.firstTimeOnly && <p className="pricing-offer-renewal">Returning users get {LAUNCH_OFFER_PERCENT}% off ({formatPrice(applyDiscountMinor(price.baseAmountMinor, LAUNCH_OFFER_PERCENT).baseAmountMinor / 100)}) during launch.</p>}
                                {billing === 'annual_prepaid' && <p className="pricing-offer-renewal">Works out to {formatPrice(offerPrice / 1200)}/user/month.</p>}
                                {totalSavings > 0 && <p className="pricing-offer-savings">Saves {formatPrice(totalSavings)} in year 1 vs. monthly</p>}
                            </div>
                            <div className="pricing-offer-actions">
                                {isAdmin || alreadyIncluded ? <span className="pricing-offer-account-status">
                                    {isAdmin ? 'Included with admin access' : entitlements.plan === plan.key ? 'Current plan' : 'Included in your plan'}
                                </span> : <>
                                    <Link className="pricing-offer-action" to={eligibleForTrial ? `${checkout}&trial=1` : checkout}>
                                        {eligibleForTrial ? `Try free for ${TRIAL_DAYS} days` : upgrade ? `Upgrade to ${plan.name}` : 'Continue to checkout'}<span className="sr-only"> ({plan.name})</span>
                                    </Link>
                                    {eligibleForTrial && <span className="pricing-trial-note">No plan fee for {TRIAL_DAYS} days</span>}
                                </>}
                            </div>
                            <ul className="pricing-offer-features">
                                {plan.features.map(feature => <li key={feature}><span className="mi mi-sm" aria-hidden="true">check</span><span>{feature}</span></li>)}
                            </ul>
                        </article>;
                    })}
                </div>
                <div className="pricing-alternatives">
                    <article tabIndex={-1} className="pricing-enterprise" id="plan-enterprise">
                        <div className="pricing-offer-header">
                            <div className="pricing-offer-title"><span className="mi pricing-plan-icon" aria-hidden="true">apartment</span><h2>Enterprise</h2></div>
                            <p>Quantum-Premise for private deployments and room systems.</p>
                        </div>
                        <div className="pricing-offer-rate">
                            <div className="pricing-offer-amount"><strong>Let’s talk</strong></div>
                            <p>Pricing depends on your deployment.</p>
                        </div>
                        <div className="pricing-offer-actions"><Link className="pricing-offer-action" to="/contact?interest=Enterprise">Contact sales</Link></div>
                        <ul className="pricing-offer-features">
                            {enterpriseFeatures.map(feature => <li key={feature}><span className="mi mi-sm" aria-hidden="true">check</span><span>{feature}</span></li>)}
                        </ul>
                    </article>
                </div>
                <div className="pricing-free-row" id="plan-free" tabIndex={-1}>
                    <div className="pricing-free-plan">
                        <span className="mi pricing-plan-icon" aria-hidden="true">videocam</span>
                        <div><h2>Free · {formatPrice(0)} forever</h2><p>Browser meetings, screen sharing and chat. No card needed.</p></div>
                    </div>
                    <Link className="pricing-offer-action" to="/app">Start free</Link>
                </div>
                <p className="pricing-offer-fine-print">One {TRIAL_DAYS}-day free trial per eligible account on recurring plans, with an approved payment method. Recording is unavailable during the trial and activates when your paid plan starts. One-time 1-month and 1-year prepaid passes require no recurring mandate and expire automatically at the end of the term. Launch offer ({LAUNCH_OFFER_PERCENT}% off across all plans; {FIRST_MONTH_OFFER_PERCENT}% off for first-time 1-month buyers) runs Dec 2026 – Mar 31, 2027 and is automatically removed from the database on Apr 1, 2027. Recurring Cashfree plans apply the highest single eligible offer (Basic keeps 50% off × 3 mo; Pro keeps 20% off month 1). Fixed-price Razorpay &amp; PayPal recurring plans bill at standard rate; use 1-month or 1-year prepaid for instant launch savings on any gateway.</p>
            </section>
            <PlatformComparisonTable />
            <section className="public-plan-details" aria-labelledby="capabilities-title">
                <h2 id="capabilities-title">What you can try today</h2>
                <div className="public-comparison">
                    <table>
                        <caption className="sr-only">Capabilities and their current availability in the QS-VC demo</caption>
                        <thead><tr><th scope="col">Capability</th><th scope="col">Current demo status</th></tr></thead>
                        <tbody>{capabilities.map(([name, status]) => <tr key={name}><th scope="row">{name}</th><td data-label="Current demo status">{status}</td></tr>)}</tbody>
                    </table>
                </div>
            </section>
            <div className="pricing-context">
            <section className="public-plan-details" id="recording-status" aria-labelledby="recording-status-title">
                <h2 id="recording-status-title">Meeting recording for signed-in hosts</h2>
                <p>Eligible hosts can record in workspaces that offer recording. Ask us about storage limits, access and how long you can keep recordings.</p>
            </section>
            <section className="public-plan-details" id="deployment-considerations" aria-labelledby="deployment-title">
                <h2 id="deployment-title">Your deployment needs</h2>
                <p>Talk to us about where your team meets, which devices they use and what you need to keep private or available offline.</p>
            </section>
            </div>
            <section className="public-faq" aria-labelledby="plans-questions-title">
                <h2 id="plans-questions-title">Before you decide</h2>
                <div>{questions.map(({ question, answer }) => <details key={question}><summary>{question}<span className="mi" aria-hidden="true">add</span></summary><p>{answer}</p></details>)}</div>
            </section>
        </main>
        <SiteFooter />
    </div>;
}
