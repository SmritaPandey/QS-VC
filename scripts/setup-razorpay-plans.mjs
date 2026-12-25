import { getPlanPrice, PAID_PLAN_NAMES } from '../shared/payment-pricing.mjs';

const keyId = process.env.RAZORPAY_KEY_ID?.trim();
const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
if (!keyId || !keySecret) {
    console.error('Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in the environment.');
    process.exit(2);
}

const createMissing = process.argv.includes('--create');
const mode = keyId.startsWith('rzp_live_') ? 'live' : keyId.startsWith('rzp_test_') ? 'test' : 'unknown';
if (mode === 'unknown') {
    console.error('The Razorpay key mode is unknown; refusing to inspect or create plans.');
    process.exit(2);
}

const request = async (path, method = 'GET', body) => {
    const response = await fetch(`https://api.razorpay.com/v1${path}`, {
        method,
        headers: {
            Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Razorpay ${method} ${path} failed with HTTP ${response.status}.`);
    return data;
};

try {
    const result = await request('/plans?count=100');
    const existing = result.items || [];
    const settings = [];
    for (const name of PAID_PLAN_NAMES) {
        const tier = name.toLowerCase();
        for (const billing of ['monthly', 'annual']) {
            const planKey = `${tier}_${billing}`;
            const price = getPlanPrice(tier, billing);
            const frequency = billing === 'annual' ? 'yearly' : 'monthly';
            const label = `QS-VC ${name} ${billing}`;
            let plan = existing.find(item => item.notes?.qsvc_plan_key === planKey);
            if (!plan) plan = existing.find(item => item.period === frequency && item.interval === 1
                && item.item?.name === label && item.item?.currency === price.currency
                && Number(item.item?.amount) === price.totalAmountMinor);

            if (plan && (plan.period !== frequency || plan.interval !== 1
                || plan.item?.currency !== price.currency || Number(plan.item?.amount) !== price.totalAmountMinor)) {
                throw new Error(`Existing Razorpay plan for ${planKey} does not match the QS-VC price catalog; review it in Razorpay Dashboard.`);
            }

            if (!plan && createMissing) {
                plan = await request('/plans', 'POST', {
                    period: frequency,
                    interval: 1,
                    item: {
                        name: label,
                        amount: price.totalAmountMinor,
                        currency: price.currency,
                        description: `${name} ${billing} QS-VC subscription, GST included`,
                    },
                    notes: { qsvc_plan_key: planKey },
                });
                existing.push(plan);
            }

            if (!plan) {
                console.log(`Missing ${planKey} plan. Re-run with --create to create missing plans.`);
                continue;
            }
            settings.push(`RAZORPAY_PLAN_${tier.toUpperCase()}${billing === 'annual' ? '_ANNUAL' : ''}=${plan.id}`);
        }
    }
    console.log(`Razorpay mode: ${mode}`);
    if (settings.length) console.log(settings.join('\n'));
    if (settings.length !== PAID_PLAN_NAMES.length * 2) process.exitCode = 1;
} catch (error) {
    console.error(error instanceof Error ? error.message : 'Razorpay plan setup failed.');
    process.exitCode = 1;
}
