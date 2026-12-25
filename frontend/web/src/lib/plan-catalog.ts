import type { BillingPeriod, PaidPlanKey } from '../../../../shared/payment-pricing.mjs';
import RECORDING_STORAGE_GIB from '../../../../shared/recording-storage-gib.json';

export type BillingTermMeta = {
    key: BillingPeriod;
    label: string;
    shortLabel: string;
    badge: string;
    mode: 'one_time' | 'subscription';
    durationLabel: string;
    bestFor: string;
    summary: string;
};

export const BILLING_TERM_INFO: Record<BillingPeriod, BillingTermMeta> = {
    one_month: {
        key: 'one_month',
        label: '1 month one-time',
        shortLabel: '1 Month Pass',
        badge: 'No auto-renew',
        mode: 'one_time',
        durationLabel: '30 days access',
        bestFor: 'One-off events, short projects, or testing with a fixed budget.',
        summary: 'Pay once for 30 days. Your access ends automatically with no mandate or renewal to cancel.',
    },
    monthly: {
        key: 'monthly',
        label: 'Recurring monthly',
        shortLabel: 'Monthly',
        badge: 'Flexible',
        mode: 'subscription',
        durationLabel: 'Billed every month',
        bestFor: 'Ongoing teams that want low upfront cost and intro offers.',
        summary: 'Renews month to month with eligible Cashfree intro offers. Cancel future renewals anytime.',
    },
    annual_prepaid: {
        key: 'annual_prepaid',
        label: '1 year prepaid',
        shortLabel: '1 Year',
        badge: 'Save ~17%',
        mode: 'one_time',
        durationLabel: '365 days access',
        bestFor: 'Annual budgets, finance teams, and single-invoice procurement.',
        summary: 'One upfront payment for a full year (~2 months free vs. monthly). No surprise renewals.',
    },
    annual: {
        key: 'annual',
        label: 'Annual rate · billed monthly',
        shortLabel: 'Annual (monthly)',
        badge: '12 payments',
        mode: 'subscription',
        durationLabel: 'Up to 12 monthly charges',
        bestFor: 'Teams wanting the ~17% annual discount spread across monthly cash flow.',
        summary: 'Lower annual rate billed in 12 monthly instalments. Cancel future renewals anytime.',
    },
};

export const PRIMARY_BILLING_PERIODS: readonly BillingPeriod[] = ['one_month', 'monthly', 'annual_prepaid'];

export type PlanJustification = {
    bestFor: string;
    whyChoose: string;
    headline: string;
    features: string[];
    privateConvLabel: string;
    storageGib: number;
};

export const PLAN_JUSTIFICATIONS: Record<PaidPlanKey, PlanJustification> = {
    basic: {
        bestFor: 'Solo professionals, freelancers, and small teams (2–10 people)',
        whyChoose: 'Unlocks cloud recording, AI noise suppression, and background effects over the free tier without forcing a high per-seat bundle.',
        headline: 'Everyday quantum-safe video calls with recording included',
        privateConvLabel: 'Up to 2 min private side conversations',
        storageGib: RECORDING_STORAGE_GIB.basic,
        features: [
            'Browser-native HD meetings with ML-KEM-1024 + ML-DSA-87 E2EE',
            'Screen sharing, chat, reactions, and host controls',
            'Background effects and AI noise suppression',
            `${RECORDING_STORAGE_GIB.basic} GiB cloud recording storage per user`,
            'Private side conversations (up to 2 min)',
        ],
    },
    starter: {
        bestFor: 'Growing teams, trainers, consultants, and agencies',
        whyChoose: 'Upgrades Basic with calendar scheduling, conference mode, webinar registration tools, AI captions, and 15× longer private side conversations.',
        headline: 'Scheduled meetings, webinars, and AI captions built in',
        privateConvLabel: 'Up to 30 min private side conversations',
        storageGib: RECORDING_STORAGE_GIB.starter,
        features: [
            'Everything in Basic, plus calendar scheduling & ICS invites',
            'Conference rooms & webinar registration tools',
            'AI live captions where supported',
            `${RECORDING_STORAGE_GIB.starter} GiB cloud recording storage per user`,
            'Private side conversations (up to 30 min)',
        ],
    },
    pro: {
        bestFor: 'Distributed multilingual teams, educators, and public event hosts',
        whyChoose: 'Eliminates private conversation caps and unlocks town halls, live speech translation, and RTMPS live broadcasting without paid add-ons.',
        headline: 'Town halls, live translation, and public streaming in one plan',
        privateConvLabel: 'Unlimited private side conversations',
        storageGib: RECORDING_STORAGE_GIB.pro,
        features: [
            'Everything in Starter, plus Town Hall stage & Q&A mode',
            'Real-time live translation where supported',
            'Live broadcasting to YouTube & Facebook via RTMPS',
            `${RECORDING_STORAGE_GIB.pro} GiB cloud recording storage per user`,
            'Unlimited private side conversations',
        ],
    },
    business: {
        bestFor: 'Organizations managing licensed seats, departments, and external guests',
        whyChoose: 'Pairs every Pro capability with a dedicated team seat dashboard, member onboarding invitations, external guest labeling (EXT), and 3.3× more storage.',
        headline: 'Org workspace, seat management, and governance controls',
        privateConvLabel: 'Unlimited private side conversations',
        storageGib: RECORDING_STORAGE_GIB.business,
        features: [
            'Every Pro capability, including town halls & live translation',
            'Dedicated Business dashboard for seats & license assignment',
            'Invite org members & external guests with clear EXT tags',
            `${RECORDING_STORAGE_GIB.business} GiB cloud recording storage per user`,
            'Unlimited private side conversations & webinar tools',
        ],
    },
};

export type ComparisonCategory = 'security' | 'deployment' | 'features' | 'billing';
export type CellTone = 'best' | 'yes' | 'partial' | 'addon' | 'no';
export type ComparisonCell = { text: string; note?: string; tone: CellTone };

export type ComparisonRow = {
    id: string;
    category: ComparisonCategory;
    feature: string;
    qsvc: ComparisonCell;
    googleMeet: ComparisonCell;
    zoho: ComparisonCell;
    zoom: ComparisonCell;
    teams: ComparisonCell;
};

/**
 * Competitor attributes reflect publicly documented standard plans as of 2026.
 * Keep every claim verifiable — never invent missing features or false negatives.
 */
export const COMPETITOR_COMPARISON_ROWS: ComparisonRow[] = [
    {
        id: 'pqc-e2ee',
        category: 'security',
        feature: 'Post-quantum E2EE (room media)',
        qsvc: { text: 'Built in (browser)', note: 'ML-KEM-1024 + ML-DSA-87 + AES-256-GCM', tone: 'best' },
        googleMeet: { text: 'Hybrid PQC transport', note: 'Browser; CSE needs external KMS', tone: 'partial' },
        zoho: { text: 'TLS 1.2 + AES-256', note: 'No PQ E2EE documented', tone: 'no' },
        zoom: { text: 'PQ E2EE (app only)', note: 'Desktop/mobile v6.0.10+; blocks SIP/cloud', tone: 'partial' },
        teams: { text: 'TLS/SRTP; 1:1 E2EE', note: 'No PQ E2EE group media on SMB tiers', tone: 'partial' },
    },
    {
        id: 'airgap-onprem',
        category: 'deployment',
        feature: 'On-premises / air-gapped hosting',
        qsvc: { text: 'Yes (Enterprise)', note: 'ML-DSA-65 signed offline Rocky/RHEL 9 installer', tone: 'best' },
        googleMeet: { text: 'Cloud only', tone: 'no' },
        zoho: { text: 'Cloud SaaS only', tone: 'no' },
        zoom: { text: 'Hybrid Node only', note: 'Custom Enterprise pricing', tone: 'addon' },
        teams: { text: 'Cloud native only', note: 'No on-prem SMB tiers', tone: 'no' },
    },
    {
        id: 'sip-h323',
        category: 'deployment',
        feature: 'SIP / H.323 room bridge (Polycom/Cisco)',
        qsvc: { text: 'Optional gateway', note: 'Integrated Enterprise room bridge', tone: 'best' },
        googleMeet: { text: '3rd-party interop', tone: 'addon' },
        zoho: { text: 'Not native', tone: 'no' },
        zoom: { text: 'Paid add-on', note: '$41.58–$49/port/mo; disabled in E2EE', tone: 'addon' },
        teams: { text: 'CVI / MTR Pro', note: 'Requires certified partner or room license', tone: 'addon' },
    },
    {
        id: 'browser-first',
        category: 'deployment',
        feature: 'Zero-install browser participation',
        qsvc: { text: 'Full WebRTC + E2EE', note: 'Optional desktop ZIP clients', tone: 'best' },
        googleMeet: { text: 'Yes', tone: 'yes' },
        zoho: { text: 'Yes', tone: 'yes' },
        zoom: { text: 'Limited', note: 'PQ E2EE requires desktop/mobile app', tone: 'partial' },
        teams: { text: 'Partial', note: 'Best experience requires desktop app', tone: 'partial' },
    },
    {
        id: 'prepaid-billing',
        category: 'billing',
        feature: 'One-time prepaid plans (no auto-renew)',
        qsvc: { text: '1-month & 1-year', note: 'No mandate or cancellation trap', tone: 'best' },
        googleMeet: { text: 'Auto-renew only', tone: 'no' },
        zoho: { text: 'Auto-renew only', tone: 'no' },
        zoom: { text: 'Auto-renew only', tone: 'no' },
        teams: { text: 'Auto-renew only', tone: 'no' },
    },
    {
        id: 'starting-price',
        category: 'billing',
        feature: 'Entry paid price (annual rate, ex-tax)',
        qsvc: { text: '₹95 / user / mo', note: 'Basic (₹114 monthly) · GST extra', tone: 'best' },
        googleMeet: { text: '~₹270 / user / mo', note: 'Business Starter (~$7 USD global)', tone: 'partial' },
        zoho: { text: '₹50 / host / mo', note: '10-person cap; ₹292 for 100 people', tone: 'partial' },
        zoom: { text: '~$14.16 / user / mo', note: 'Zoom Workplace Pro annual', tone: 'no' },
        teams: { text: '~₹115–₹170 / user / mo', note: 'Teams Essentials (~$4 USD global)', tone: 'partial' },
    },
    {
        id: 'multi-currency',
        category: 'billing',
        feature: 'Live multi-currency checkout quote',
        qsvc: { text: '9 currencies', note: 'Server-validated ECB FX + tax breakdown', tone: 'best' },
        googleMeet: { text: 'Region-locked', tone: 'no' },
        zoho: { text: 'Region-locked', tone: 'no' },
        zoom: { text: 'Region-locked', tone: 'no' },
        teams: { text: 'Region-locked', tone: 'no' },
    },
    {
        id: 'entry-recording',
        category: 'features',
        feature: 'Cloud recording on lowest paid plan',
        qsvc: { text: 'Yes (2–100 GiB)', note: 'Starts on Basic at ₹95/mo', tone: 'best' },
        googleMeet: { text: 'No on Starter', note: 'Needs Business Standard (~₹1,080/mo)', tone: 'no' },
        zoho: { text: 'Yes (5 GiB/host)', note: 'Standard plan', tone: 'yes' },
        zoom: { text: 'Yes (10 GiB/user)', note: 'Pro & Business', tone: 'yes' },
        teams: { text: 'Yes (10 GiB–1 TB)', note: 'Essentials & M365 tiers', tone: 'yes' },
    },
    {
        id: 'captions-translation',
        category: 'features',
        feature: 'Live captions & speech translation',
        qsvc: { text: 'Starter / Pro', note: 'Captions (Starter), translation (Pro)', tone: 'best' },
        googleMeet: { text: 'Captions std.', note: 'Translated captions on higher/AI tiers', tone: 'partial' },
        zoho: { text: 'Transcripts only', note: 'No live speech translation', tone: 'partial' },
        zoom: { text: 'Add-on required', note: 'Translated captions paid add-on', tone: 'addon' },
        teams: { text: 'Teams Premium', note: 'Live translation needs add-on', tone: 'addon' },
    },
    {
        id: 'webinars-townhalls',
        category: 'features',
        feature: 'Webinars & town halls included',
        qsvc: { text: 'Built in', note: 'Webinars (Starter+), Town halls (Pro+)', tone: 'best' },
        googleMeet: { text: 'Enterprise only', note: 'In-domain live streaming', tone: 'addon' },
        zoho: { text: 'Separate product', note: 'Zoho Webinar starts ~$8+/mo', tone: 'addon' },
        zoom: { text: 'Paid add-on', note: 'Zoom Webinars sold separately', tone: 'addon' },
        teams: { text: 'Higher tiers', note: 'Webinars Biz Std+; Town hall Enterprise', tone: 'addon' },
    },
    {
        id: 'white-label',
        category: 'features',
        feature: 'White-label branding & data sovereignty',
        qsvc: { text: 'Yes (Enterprise)', note: 'Own servers, keys & branding', tone: 'best' },
        googleMeet: { text: 'Limited logo', tone: 'partial' },
        zoho: { text: 'Custom domain', note: 'Professional plan only', tone: 'partial' },
        zoom: { text: 'Vanity URL', tone: 'partial' },
        teams: { text: 'Not offered', tone: 'no' },
    },
];

export const WHY_QSVC_PILLARS = [
    {
        icon: 'verified_user',
        title: 'Quantum-safe without downloads',
        detail: 'Browser-native ML-KEM-1024 + ML-DSA-87 end-to-end encryption protects every participant without forcing native app installs.',
    },
    {
        icon: 'dns',
        title: 'True self-hosted ownership',
        detail: 'Deploy QS-VC on customer-owned Rocky/RHEL 9 servers inside air-gapped networks with ML-DSA-65 signed offline bundles.',
    },
    {
        icon: 'receipt_long',
        title: 'Honest, zero-trap billing',
        detail: 'Choose a 1-month pass, flexible recurring monthly, or 1-year prepaid with transparent GST and multi-currency quotes.',
    },
    {
        icon: 'hub',
        title: 'One platform, no add-on sprawl',
        detail: 'Meetings, recording, live translation, webinars, town halls, and Enterprise SIP/H.323 room bridges without separate licenses.',
    },
] as const;
