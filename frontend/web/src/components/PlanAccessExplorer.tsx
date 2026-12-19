import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import PLAN_LEVEL from '../../../../shared/plan-levels.json';
import RECORDING_STORAGE_GIB from '../../../../shared/recording-storage-gib.json';
import { MEETING_FORMAT_FEATURES, MEETING_FORMAT_ORDER, MEETING_FORMAT_SPECS, type PlanTierKey } from '../lib/meeting-formats';
import { hasFeature, useEntitlements } from '../lib/entitlements';
import type { MeetingKind } from './MeetingSetupDialog';

export interface PlanCategoryMeta {
    key: PlanTierKey;
    label: string;
    icon: string;
    tagline: string;
    storageLabel: string;
    deliverySummary: string;
    highlights: readonly string[];
    featureMinimums: {
        meeting_scheduling: boolean;
        cloud_recording: boolean;
        ai_captions: boolean;
        background_effects: boolean;
        ai_noise_suppression: boolean;
        live_translation: boolean;
    };
}

export const PLAN_CATEGORIES: readonly PlanCategoryMeta[] = [
    {
        key: 'guest',
        label: 'Free member',
        icon: 'lock_open',
        tagline: 'Ad-hoc encrypted browser calls with shareable join links.',
        storageLabel: 'Local device recording only',
        deliverySummary: 'SFU / P2P · Strict PQC E2EE',
        highlights: [
            'Instant browser meetings & guest join links',
            'Screen sharing, shared chat & whiteboard',
            'Client-side encryption & device recording',
        ],
        featureMinimums: {
            meeting_scheduling: false,
            cloud_recording: false,
            ai_captions: false,
            background_effects: false,
            ai_noise_suppression: false,
            live_translation: false,
        },
    },
    {
        key: 'basic',
        label: 'Basic',
        icon: 'person',
        tagline: 'Everyday HD calls with background effects, noise cleanup and cloud recording.',
        storageLabel: `${RECORDING_STORAGE_GIB.basic} GiB cloud recording storage`,
        deliverySummary: 'SFU media plane · Strict or Service-enabled',
        highlights: [
            'Background effects & AI noise suppression',
            `${RECORDING_STORAGE_GIB.basic} GiB cloud recording storage`,
            'Host waiting-room & participant moderation controls',
        ],
        featureMinimums: {
            meeting_scheduling: false,
            cloud_recording: true,
            ai_captions: false,
            background_effects: true,
            ai_noise_suppression: true,
            live_translation: false,
        },
    },
    {
        key: 'starter',
        label: 'Starter',
        icon: 'calendar_month',
        tagline: 'Team scheduling with calendar .ics invites, webinar registration and AI captions.',
        storageLabel: `${RECORDING_STORAGE_GIB.starter} GiB cloud recording storage`,
        deliverySummary: 'SFU + Webinar stage & SMTP .ics invitations',
        highlights: [
            'Webinar registration flow & approval emails',
            'AI captions where available',
            `${RECORDING_STORAGE_GIB.starter} GiB cloud recording storage`,
        ],
        featureMinimums: {
            meeting_scheduling: true,
            cloud_recording: true,
            ai_captions: true,
            background_effects: true,
            ai_noise_suppression: true,
            live_translation: false,
        },
    },
    {
        key: 'pro',
        label: 'Pro',
        icon: 'workspace_premium',
        tagline: 'Multilingual meetings with live translation, town halls and uncapped private sessions.',
        storageLabel: `${RECORDING_STORAGE_GIB.pro} GiB cloud recording storage`,
        deliverySummary: 'SFU stage + HLS / RTMPS broadcast + Live translation',
        highlights: [
            'Live translation where available & town hall Q&A',
            'Private conversations without a 30-minute time cap',
            `${RECORDING_STORAGE_GIB.pro} GiB cloud recording storage`,
        ],
        featureMinimums: {
            meeting_scheduling: true,
            cloud_recording: true,
            ai_captions: true,
            background_effects: true,
            ai_noise_suppression: true,
            live_translation: true,
        },
    },
    {
        key: 'business',
        label: 'Business',
        icon: 'groups',
        tagline: 'Organisational workspace with seat licensing, SSO and external [EXT] guest invitations.',
        storageLabel: `${RECORDING_STORAGE_GIB.business} GiB cloud recording storage`,
        deliverySummary: 'Multi-room SFU + Directory & external guest SMTP',
        highlights: [
            'Seat-based team workspace & role assignment',
            'Cross-org [EXT] invitations with calendar & unsubscribe compliance',
            `${RECORDING_STORAGE_GIB.business} GiB cloud recording storage`,
        ],
        featureMinimums: {
            meeting_scheduling: true,
            cloud_recording: true,
            ai_captions: true,
            background_effects: true,
            ai_noise_suppression: true,
            live_translation: true,
        },
    },
    {
        key: 'enterprise',
        label: 'Enterprise',
        icon: 'apartment',
        tagline: 'Dedicated, on-premises or air-gapped QS-VC deployment with SIP / H.323 room bridges.',
        storageLabel: `${RECORDING_STORAGE_GIB.enterprise} GiB cloud storage (Online)`,
        deliverySummary: 'SFU + HLS/CDN + SIP / H.323 room bridge',
        highlights: [
            'On-premises / Rocky Linux installation & white-label branding',
            'Polycom SIP / H.323 room device directory & bridge control',
            `${RECORDING_STORAGE_GIB.enterprise} GiB cloud recording storage per user`,
        ],
        featureMinimums: {
            meeting_scheduling: true,
            cloud_recording: true,
            ai_captions: true,
            background_effects: true,
            ai_noise_suppression: true,
            live_translation: true,
        },
    },
];

export function normalizeTierKey(rawPlan: string | undefined, isAdmin: boolean): PlanTierKey {
    if (isAdmin) return 'enterprise';
    const base = String(rawPlan || 'guest').replace(/_trial$/, '').replace('business_plus', 'business');
    if (base === 'basic' || base === 'starter' || base === 'pro' || base === 'business' || base === 'enterprise') {
        return base;
    }
    return 'guest';
}

function tierLevel(tier: PlanTierKey): number {
    return (PLAN_LEVEL as Record<string, number>)[tier] ?? 0;
}

const CAPABILITY_LABELS: Array<{ key: keyof PlanCategoryMeta['featureMinimums']; label: string; icon: string }> = [
    { key: 'meeting_scheduling', label: 'Webinar registration', icon: 'calendar_today' },
    { key: 'cloud_recording', label: 'Cloud recording', icon: 'cloud_upload' },
    { key: 'ai_captions', label: 'AI captions', icon: 'closed_caption' },
    { key: 'background_effects', label: 'Background effects', icon: 'blur_on' },
    { key: 'ai_noise_suppression', label: 'AI noise suppression', icon: 'graphic_eq' },
    { key: 'live_translation', label: 'Live translation', icon: 'translate' },
];

interface PlanAccessExplorerProps {
    rawPlan: string;
    verified: boolean;
    isAdmin: boolean;
    canManagePlan: boolean;
    onLaunchFormat: (kind: MeetingKind) => void;
    onScheduleFormat?: (kind: MeetingKind) => void;
}

export default function PlanAccessExplorer({
    rawPlan,
    verified,
    isAdmin,
    canManagePlan,
    onLaunchFormat,
    onScheduleFormat,
}: PlanAccessExplorerProps) {
    const entitlements = useEntitlements();
    const activeTier = normalizeTierKey(rawPlan, isAdmin);
    const [selectedTier, setSelectedTier] = useState<PlanTierKey>(activeTier);

    useEffect(() => {
        if (verified || isAdmin) {
            setSelectedTier(activeTier);
        }
    }, [activeTier, verified, isAdmin]);

    const category = PLAN_CATEGORIES.find(c => c.key === selectedTier) ?? PLAN_CATEGORIES[0];
    const selectedLevel = tierLevel(selectedTier);
    const activeLevel = tierLevel(activeTier);
    const isPreviewingHigher = selectedLevel > activeLevel;

    return (
        <div className="plan-explorer" data-selected-tier={selectedTier}>
            <div className="plan-explorer-tabs" role="tablist" aria-label="Preview QS-VC plan categories">
                {PLAN_CATEGORIES.map(tier => {
                    const isSelected = tier.key === selectedTier;
                    const isCurrent = (verified || isAdmin) && tier.key === activeTier;
                    return (
                        <button
                            key={tier.key}
                            type="button"
                            role="tab"
                            aria-selected={isSelected}
                            className={`plan-explorer-tab${isSelected ? ' is-selected' : ''}${isCurrent ? ' is-current' : ''}`}
                            onClick={() => setSelectedTier(tier.key)}
                        >
                            <span className="mi" aria-hidden="true">{tier.icon}</span>
                            <span>{tier.label}</span>
                            {isCurrent && <span className="plan-explorer-current-dot" aria-label="Your current tier" />}
                        </button>
                    );
                })}
            </div>

            <div className="plan-explorer-panel" role="tabpanel" aria-label={`${category.label} capabilities`}>
                <div className="plan-explorer-head">
                    <div>
                        <div className="plan-explorer-title-row">
                            <strong>{category.label}</strong>
                            <span className="plan-explorer-engine-tag">{category.deliverySummary}</span>
                        </div>
                        <p className="plan-explorer-tagline">{category.tagline}</p>
                    </div>
                    <span className="plan-explorer-storage">{category.storageLabel}</span>
                </div>

                <div className="plan-explorer-formats" aria-label={`Meeting formats for ${category.label}`}>
                    {MEETING_FORMAT_ORDER.map(kind => {
                        const spec = MEETING_FORMAT_SPECS[kind];
                        const unlockedInSelected = selectedLevel >= tierLevel(spec.minPlan);
                        const feature = MEETING_FORMAT_FEATURES[kind];
                        const unlockedForUser = (verified || isAdmin) && (!feature || hasFeature(entitlements, feature));
                        return (
                            <button
                                key={kind}
                                type="button"
                                className={`plan-format-pill${unlockedInSelected ? ' is-unlocked' : ' is-gated'}`}
                                data-kind={kind}
                                disabled={!unlockedForUser && !unlockedInSelected}
                                title={unlockedForUser
                                    ? `Launch ${spec.label}: ${spec.deliveryEngine}`
                                    : `${spec.label} (${spec.sizeLabel}) requires ${spec.minPlan}`}
                                onClick={() => {
                                    if (unlockedForUser) {
                                        if (kind === 'instant' || kind === 'team') onLaunchFormat(kind);
                                        else if (onScheduleFormat) onScheduleFormat(kind);
                                        else onLaunchFormat(kind);
                                    }
                                }}
                            >
                                <span className="mi" aria-hidden="true">{spec.icon}</span>
                                <span className="plan-format-pill-copy">
                                    <strong>{spec.shortLabel}</strong>
                                    <small>{unlockedInSelected ? spec.sizeLabel : `Needs ${spec.minPlan}`}</small>
                                </span>
                                <span className="mi plan-format-pill-state" aria-hidden="true">
                                    {unlockedForUser ? 'play_arrow' : unlockedInSelected ? 'workspace_premium' : 'lock'}
                                </span>
                            </button>
                        );
                    })}
                </div>

                <ul className="plan-explorer-checklist">
                    {CAPABILITY_LABELS.map(item => {
                        const included = category.featureMinimums[item.key];
                        return (
                            <li key={item.key} className={included ? 'is-included' : 'is-excluded'}>
                                <span className="mi" aria-hidden="true">{included ? 'check_circle' : 'remove_circle_outline'}</span>
                                <span>{item.label}</span>
                            </li>
                        );
                    })}
                </ul>

                <ul className="plan-explorer-highlights">
                    {category.highlights.map(highlight => (
                        <li key={highlight}>{highlight}</li>
                    ))}
                </ul>

                <div className="plan-explorer-footer">
                    {canManagePlan && isPreviewingHigher ? (
                        <Link className="plan-explorer-upgrade" to="/pricing">
                            <span>Explore {category.label} tier</span>
                            <span className="mi" aria-hidden="true">arrow_forward</span>
                        </Link>
                    ) : (
                        <button type="button" className="plan-explorer-launch" disabled={!verified && !isAdmin} onClick={() => onLaunchFormat(selectedTier !== 'guest' && hasFeature(entitlements, 'team_meetings') ? 'team' : 'instant')}>
                            <span className="mi" aria-hidden="true">video_call</span>
                            <span>Start unlocked session</span>
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
}
