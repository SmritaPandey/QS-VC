import type { CSSProperties } from 'react';
import { AUTH_API } from './session';

export type ShowcaseClient = {
    id: string;
    name: string;
    industry: string;
    tagline: string;
    iconName: string;
    logoDataUrl: string | null;
    accentColor: string;
    websiteUrl: string | null;
    sortOrder: number;
    isActive: boolean;
};

export type ClientIconOption = {
    id: string;
    label: string;
};

export type IndustryPreset = {
    industry: string;
    iconName: string;
    accentColor: string;
    sampleTagline: string;
};

export const CLIENT_ICON_OPTIONS: ClientIconOption[] = [
    { id: 'gavel', label: 'Government & Justice' },
    { id: 'account_balance', label: 'Banking & Treasury' },
    { id: 'local_hospital', label: 'Healthcare & Clinical' },
    { id: 'school', label: 'Education & Research' },
    { id: 'tv', label: 'Media & Broadcast' },
    { id: 'factory', label: 'Manufacturing & Energy' },
    { id: 'storefront', label: 'Retail & Commerce' },
    { id: 'rocket_launch', label: 'SaaS & Tech' },
    { id: 'shield', label: 'Cybersecurity & Defence' },
    { id: 'biotech', label: 'Life Sciences' },
    { id: 'public', label: 'Global Enterprises' },
    { id: 'corporate_fare', label: 'Corporate & Teams' },
];

export const INDUSTRY_PRESETS: IndustryPreset[] = [
    {
        industry: 'Government & Defence',
        iconName: 'gavel',
        accentColor: '#006d77',
        sampleTagline: 'Air-gapped Polycom rooms and FIPS 203 executive briefings.',
    },
    {
        industry: 'FinTech & Banking',
        iconName: 'account_balance',
        accentColor: '#0b8a6f',
        sampleTagline: 'Post-quantum custody calls with verifiable identity checks.',
    },
    {
        industry: 'Healthcare',
        iconName: 'local_hospital',
        accentColor: '#0284c7',
        sampleTagline: 'End-to-end encrypted consultations and hospital tumour boards.',
    },
    {
        industry: 'Education & Research',
        iconName: 'school',
        accentColor: '#7c3aed',
        sampleTagline: 'Live multi-language lectures and collaborative whiteboards.',
    },
    {
        industry: 'Media & Broadcast',
        iconName: 'tv',
        accentColor: '#d97706',
        sampleTagline: 'Low-latency remote guest stages routed straight to CDN.',
    },
    {
        industry: 'Manufacturing & Supply',
        iconName: 'factory',
        accentColor: '#dc2626',
        sampleTagline: 'Cross-plant operations reviews from browser or floor terminal.',
    },
    {
        industry: 'Retail & Commerce',
        iconName: 'storefront',
        accentColor: '#0f766e',
        sampleTagline: 'Storefront briefings, buyer showrooms, and town halls.',
    },
    {
        industry: 'Technology & AI',
        iconName: 'rocket_launch',
        accentColor: '#2563eb',
        sampleTagline: 'Distributed engineering rituals protected from harvest-now decryption.',
    },
];

export const DEFAULT_SHOWCASE_CLIENTS: ShowcaseClient[] = [
    {
        id: 'default-gov',
        name: 'Sovereign Councils',
        industry: 'Government & Defence',
        tagline: 'Air-gapped Polycom rooms and FIPS 203 executive briefings.',
        iconName: 'gavel',
        logoDataUrl: null,
        accentColor: '#006d77',
        websiteUrl: null,
        sortOrder: 10,
        isActive: true,
    },
    {
        id: 'default-fin',
        name: 'Apex Treasury',
        industry: 'FinTech & Banking',
        tagline: 'Post-quantum custody calls with verifiable identity checks.',
        iconName: 'account_balance',
        logoDataUrl: null,
        accentColor: '#0b8a6f',
        websiteUrl: null,
        sortOrder: 20,
        isActive: true,
    },
    {
        id: 'default-health',
        name: 'MedGrid Clinical',
        industry: 'Healthcare',
        tagline: 'End-to-end encrypted consultations and hospital tumour boards.',
        iconName: 'local_hospital',
        logoDataUrl: null,
        accentColor: '#0284c7',
        websiteUrl: null,
        sortOrder: 30,
        isActive: true,
    },
    {
        id: 'default-edu',
        name: 'National Open Campus',
        industry: 'Education & Research',
        tagline: 'Live multi-language lectures and collaborative whiteboards.',
        iconName: 'school',
        logoDataUrl: null,
        accentColor: '#7c3aed',
        websiteUrl: null,
        sortOrder: 40,
        isActive: true,
    },
    {
        id: 'default-media',
        name: 'Pulsewire Media',
        industry: 'Media & Broadcast',
        tagline: 'Low-latency remote guest stages routed straight to CDN.',
        iconName: 'tv',
        logoDataUrl: null,
        accentColor: '#d97706',
        websiteUrl: null,
        sortOrder: 50,
        isActive: true,
    },
    {
        id: 'default-mfg',
        name: 'VectorCore Plants',
        industry: 'Manufacturing & Supply',
        tagline: 'Cross-plant operations reviews from browser or floor terminal.',
        iconName: 'factory',
        logoDataUrl: null,
        accentColor: '#dc2626',
        websiteUrl: null,
        sortOrder: 60,
        isActive: true,
    },
];

export type PublicShowcaseResponse = {
    clients: ShowcaseClient[];
    source: 'database' | 'uninitialized' | 'fallback';
};

export async function fetchPublicShowcaseClients(signal?: AbortSignal): Promise<PublicShowcaseResponse> {
    try {
        const res = await fetch(`${AUTH_API}/api/auth/showcase-clients`, {
            signal,
            headers: { Accept: 'application/json' },
        });
        if (!res.ok) {
            return { clients: DEFAULT_SHOWCASE_CLIENTS, source: 'fallback' };
        }
        const payload = await res.json() as { clients?: ShowcaseClient[]; source?: string };
        if (payload.source === 'database' && Array.isArray(payload.clients)) {
            return { clients: payload.clients, source: 'database' };
        }
        if (Array.isArray(payload.clients) && payload.clients.length > 0) {
            return { clients: payload.clients, source: 'fallback' };
        }
        return { clients: DEFAULT_SHOWCASE_CLIENTS, source: 'uninitialized' };
    } catch {
        return { clients: DEFAULT_SHOWCASE_CLIENTS, source: 'fallback' };
    }
}

export type OrbitalNodePlacement = {
    client: ShowcaseClient;
    xPct: number;
    yPct: number;
    svgX: number;
    svgY: number;
    wavePath: string;
    ringIndex: number;
    delayMs: number;
};

export const ORBIT_STAGE_WIDTH = 1000;
export const ORBIT_STAGE_HEIGHT = 560;
export const ORBIT_HUB_X = 500;
export const ORBIT_HUB_Y = 442;

/**
 * Computes orbital arc positions above the bottom-center Mady hub and generates
 * smooth sinusoidal cubic-bezier wave paths connecting every client node to Mady.
 */
export function buildOrbitalPlacements(clients: ShowcaseClient[]): OrbitalNodePlacement[] {
    if (!clients.length) return [];

    const twoRings = clients.length > 7;
    const outerCount = twoRings ? Math.ceil(clients.length * 0.58) : clients.length;
    const innerCount = clients.length - outerCount;

    return clients.map((client, index) => {
        const isInner = twoRings && index >= outerCount;
        const ringIndex = isInner ? 1 : 0;
        const ringPos = isInner ? index - outerCount : index;
        const ringTotal = isInner ? innerCount : outerCount;

        // Spread symmetrically along an upper orbital arc (-164deg .. -16deg) around Mady
        const startDeg = isInner ? -152 : -164;
        const endDeg = isInner ? -28 : -16;
        const fraction = ringTotal === 1 ? 0.5 : ringPos / (ringTotal - 1);
        const angleRad = ((startDeg + (endDeg - startDeg) * fraction) * Math.PI) / 180;

        const rx = isInner ? 27.5 : 41.5; // % of stage width
        const ry = isInner ? 37.5 : 59.5; // % of stage height
        const hubXPct = (ORBIT_HUB_X / ORBIT_STAGE_WIDTH) * 100;
        const hubYPct = (ORBIT_HUB_Y / ORBIT_STAGE_HEIGHT) * 100;

        const xPct = Number((hubXPct + Math.cos(angleRad) * rx).toFixed(2));
        const yPct = Number(Math.max(12, Math.min(72, hubYPct + Math.sin(angleRad) * ry)).toFixed(2));

        const svgX = Number(((xPct / 100) * ORBIT_STAGE_WIDTH).toFixed(1));
        const svgY = Number(((yPct / 100) * ORBIT_STAGE_HEIGHT).toFixed(1));

        // Build 3-crest organic wavy spline from Mady hub up to the client node
        const dx = svgX - ORBIT_HUB_X;
        const dy = svgY - ORBIT_HUB_Y;
        const dist = Math.hypot(dx, dy) || 1;
        const nx = -dy / dist;
        const ny = dx / dist;
        const amplitude = Math.min(26, Math.max(13, dist * 0.065)) * (index % 2 === 0 ? 1 : -1);

        const p1t = 0.25;
        const p2t = 0.52;
        const p3t = 0.78;

        const m1x = ORBIT_HUB_X + dx * p1t + nx * amplitude;
        const m1y = ORBIT_HUB_Y + dy * p1t + ny * amplitude;
        const m2x = ORBIT_HUB_X + dx * p2t - nx * amplitude;
        const m2y = ORBIT_HUB_Y + dy * p2t - ny * amplitude;
        const m3x = ORBIT_HUB_X + dx * p3t + nx * (amplitude * 0.72);
        const m3y = ORBIT_HUB_Y + dy * p3t + ny * (amplitude * 0.72);

        const wavePath = [
            `M ${ORBIT_HUB_X} ${ORBIT_HUB_Y}`,
            `Q ${(ORBIT_HUB_X + m1x) / 2 + nx * amplitude * 0.4} ${(ORBIT_HUB_Y + m1y) / 2 + ny * amplitude * 0.4}, ${m1x.toFixed(1)} ${m1y.toFixed(1)}`,
            `T ${m2x.toFixed(1)} ${m2y.toFixed(1)}`,
            `T ${m3x.toFixed(1)} ${m3y.toFixed(1)}`,
            `T ${svgX} ${svgY}`,
        ].join(' ');

        return {
            client,
            xPct,
            yPct,
            svgX,
            svgY,
            wavePath,
            ringIndex,
            delayMs: index * 85,
        };
    });
}

export function ClientIndustryGlyph({
    iconName,
    size = 22,
    className = '',
    style,
}: {
    iconName: string;
    size?: number;
    className?: string;
    style?: CSSProperties;
}) {
    const common = {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round' as const,
        strokeLinejoin: 'round' as const,
        'aria-hidden': true as const,
        className,
        style,
    };

    switch (iconName) {
        case 'gavel':
            return (
                <svg {...common}>
                    <path d="M14 5l5 5-3 3-5-5 3-3z" />
                    <path d="M9.5 9.5L4 15l2 2 5.5-5.5" />
                    <path d="M3 21h10" />
                    <path d="M12 3l6 6" />
                </svg>
            );
        case 'account_balance':
            return (
                <svg {...common}>
                    <path d="M3 10l9-6 9 6" />
                    <path d="M4 10h16" />
                    <path d="M6 10v8M10 10v8M14 10v8M18 10v8" />
                    <path d="M3 20h18" />
                </svg>
            );
        case 'local_hospital':
            return (
                <svg {...common}>
                    <rect x="4" y="4" width="16" height="16" rx="3" />
                    <path d="M12 8v8M8 12h8" />
                </svg>
            );
        case 'school':
            return (
                <svg {...common}>
                    <path d="M2 10l10-5 10 5-10 5-10-5z" />
                    <path d="M6 12v5c0 1.8 2.7 3 6 3s6-1.2 6-3v-5" />
                    <path d="M22 10v5" />
                </svg>
            );
        case 'tv':
            return (
                <svg {...common}>
                    <rect x="3" y="6" width="18" height="12" rx="2.5" />
                    <path d="M8 21h8M12 18v3" />
                    <circle cx="9" cy="12" r="1.2" fill="currentColor" stroke="none" />
                    <path d="M13 10.5c1 .8 1 2.2 0 3" />
                    <path d="M15.8 9.2c1.8 1.6 1.8 4 0 5.6" />
                </svg>
            );
        case 'factory':
            return (
                <svg {...common}>
                    <path d="M3 20V9l5 3V9l5 3V6l8-2v16H3z" />
                    <path d="M16 14h2M16 17h2M11 16h2" />
                </svg>
            );
        case 'storefront':
            return (
                <svg {...common}>
                    <path d="M3 9l1.5-5h15L21 9" />
                    <path d="M4 9c0 1.7 1.3 3 3 3s3-1.3 3-3c0 1.7 1.3 3 3 3s3-1.3 3-3c0 1.7 1.3 3 3 3s2-1.3 2-3" />
                    <path d="M5 12v8h14v-8" />
                    <path d="M9.5 20v-5h5v5" />
                </svg>
            );
        case 'rocket_launch':
            return (
                <svg {...common}>
                    <path d="M14 4c3 0 6 3 6 6-3 3-6.5 5.5-10 7l-3-3c1.5-3.5 4-7 7-10z" />
                    <circle cx="14.5" cy="9.5" r="1.2" />
                    <path d="M7 14l-3 1 2 4 4-2" />
                </svg>
            );
        case 'shield':
            return (
                <svg {...common}>
                    <path d="M12 3l7 3v5c0 4.8-3 8.4-7 10-4-1.6-7-5.2-7-10V6l7-3z" />
                    <path d="M9.5 12l2 2 3.5-4" />
                </svg>
            );
        case 'biotech':
            return (
                <svg {...common}>
                    <path d="M9 3h6M10 3v5l-4.5 8.5A2.5 2.5 0 0 0 7.7 20h8.6a2.5 2.5 0 0 0 2.2-3.5L14 8V3" />
                    <path d="M7 15h10" />
                </svg>
            );
        case 'public':
            return (
                <svg {...common}>
                    <circle cx="12" cy="12" r="9" />
                    <path d="M3.6 9h16.8M3.6 15h16.8" />
                    <ellipse cx="12" cy="12" rx="4" ry="9" />
                </svg>
            );
        default:
            return (
                <svg {...common}>
                    <rect x="4" y="4" width="9" height="16" rx="1.5" />
                    <path d="M13 9h7v11h-7" />
                    <path d="M7 8h3M7 12h3M7 16h3M16 13h2M16 16h2" />
                </svg>
            );
    }
}
