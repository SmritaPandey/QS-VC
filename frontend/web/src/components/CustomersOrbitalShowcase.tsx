import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useExpressionToneCue } from './InteractivePrimitives';
import {
    buildOrbitalPlacements,
    ClientIndustryGlyph,
    DEFAULT_SHOWCASE_CLIENTS,
    fetchPublicShowcaseClients,
    ORBIT_HUB_X,
    ORBIT_HUB_Y,
    ORBIT_STAGE_HEIGHT,
    ORBIT_STAGE_WIDTH,
    type ShowcaseClient,
} from '../lib/showcase-clients';

function MadyInteractiveLogoMark() {
    return (
        <svg
            className="home-mady-svg"
            viewBox="0 0 64 64"
            width="44"
            height="44"
            fill="none"
            aria-hidden="true"
        >
            <defs>
                <linearGradient id="madyHubGrad" x1="8" y1="8" x2="56" y2="56" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stopColor="#0f766e" />
                    <stop offset="50%" stopColor="#0284c7" />
                    <stop offset="100%" stopColor="#6361d9" />
                </linearGradient>
            </defs>
            <circle cx="32" cy="32" r="28" stroke="url(#madyHubGrad)" strokeWidth="2.4" strokeDasharray="6 4" />
            <circle cx="32" cy="32" r="21" stroke="url(#madyHubGrad)" strokeWidth="1.6" strokeOpacity="0.65" />
            <path
                d="M17 41V23l10.5 11.5L32 28l4.5 6.5L47 23v18"
                stroke="currentColor"
                strokeWidth="3.2"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
            <circle cx="32" cy="18" r="2.6" fill="url(#madyHubGrad)" />
            <circle cx="17" cy="23" r="2.2" fill="#0f766e" />
            <circle cx="47" cy="23" r="2.2" fill="#6361d9" />
        </svg>
    );
}

export default function CustomersOrbitalShowcase() {
    const sectionRef = useRef<HTMLElement>(null);
    const [clients, setClients] = useState<ShowcaseClient[]>(DEFAULT_SHOWCASE_CLIENTS);
    const [source, setSource] = useState<'database' | 'uninitialized' | 'fallback'>('uninitialized');
    const [arrived, setArrived] = useState(true);
    const [activeIndustry, setActiveIndustry] = useState<string>('All');
    const [selectedClientId, setSelectedClientId] = useState<string | null>(null);
    const [allPulse, setAllPulse] = useState(false);
    const [replayTick, setReplayTick] = useState(0);
    const toneCue = useExpressionToneCue();

    // Load live DB showcase clients on mount
    useEffect(() => {
        const controller = new AbortController();
        void fetchPublicShowcaseClients(controller.signal).then(res => {
            if (controller.signal.aborted) return;
            setClients(res.clients);
            setSource(res.source);
        });
        return () => controller.abort();
    }, []);

    // Scroll-triggered smooth arrival from far right into the orbital frame
    useEffect(() => {
        const el = sectionRef.current;
        if (!el || typeof window === 'undefined' || typeof IntersectionObserver === 'undefined') {
            setArrived(true);
            return;
        }
        const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        if (reducedMotion) {
            setArrived(true);
            return;
        }

        const rect = el.getBoundingClientRect();
        if (rect.top > window.innerHeight * 0.9 && replayTick === 0) {
            setArrived(false);
        } else if (replayTick > 0) {
            setArrived(false);
            const timer = window.setTimeout(() => setArrived(true), 60);
            return () => window.clearTimeout(timer);
        }

        const observer = new IntersectionObserver(
            entries => {
                for (const entry of entries) {
                    if (entry.isIntersecting && entry.intersectionRatio >= 0.14) {
                        setArrived(true);
                    }
                }
            },
            { threshold: [0.14, 0.3] },
        );
        observer.observe(el);
        return () => observer.disconnect();
    }, [replayTick]);

    const industries = useMemo(() => {
        const seen = new Set<string>();
        for (const c of clients) {
            if (c.industry.trim()) seen.add(c.industry.trim());
        }
        return ['All', ...Array.from(seen)];
    }, [clients]);

    const visibleClients = useMemo(() => {
        if (activeIndustry === 'All') return clients;
        return clients.filter(c => c.industry === activeIndustry);
    }, [clients, activeIndustry]);

    const placements = useMemo(() => buildOrbitalPlacements(visibleClients), [visibleClients]);

    const activeClient = useMemo(
        () => placements.find(p => p.client.id === selectedClientId)?.client ?? placements[0]?.client ?? null,
        [placements, selectedClientId],
    );

    const handleMadyHubClick = () => {
        toneCue('sparkle');
        if (!placements.length) return;
        if (allPulse && placements.length > 1) {
            const currentIdx = placements.findIndex(p => p.client.id === selectedClientId);
            const next = placements[(currentIdx + 1) % placements.length];
            setSelectedClientId(next.client.id);
            setAllPulse(false);
        } else {
            setAllPulse(true);
        }
    };

    return (
        <section
            id="clients"
            ref={sectionRef}
            className={`home-section home-clients-section ${arrived ? 'is-arrived' : 'is-primed'} ${allPulse ? 'is-all-pulse' : ''}`}
            aria-labelledby="home-clients-title"
        >
            <div className="public-container">
                <div className="home-clients-header">
                    <div>
                        <span className="public-eyebrow">Cross-industry ecosystem</span>
                        <h2 id="home-clients-title">Customers and clients</h2>
                        <p className="home-clients-subtitle">
                            Mady and QS-VC connect organisations across every sector — healthcare, banking, ministries,
                            campuses, media, and operations — without locking teams into a single genre.
                        </p>
                    </div>
                    <div className="home-clients-toolbar">
                        {industries.length > 2 && (
                            <div className="home-clients-filters" role="group" aria-label="Filter clients by industry">
                                {industries.map(ind => (
                                    <button
                                        key={ind}
                                        type="button"
                                        className={`home-clients-filter-btn ${activeIndustry === ind ? 'is-active' : ''}`}
                                        aria-pressed={activeIndustry === ind}
                                        onClick={() => {
                                            setActiveIndustry(ind);
                                            setSelectedClientId(null);
                                            setAllPulse(false);
                                        }}
                                    >
                                        {ind === 'All' ? 'All genres' : ind}
                                    </button>
                                ))}
                            </div>
                        )}
                        <button
                            type="button"
                            className="home-clients-replay-btn"
                            onClick={() => {
                                setAllPulse(false);
                                setReplayTick(t => t + 1);
                            }}
                        >
                            Replay orbit
                        </button>
                    </div>
                </div>

                {placements.length > 0 ? (
                    <div className="home-clients-stage">
                        {/* Subtle dashed orbital frame rings */}
                        <div className="home-orbit-frame" aria-hidden="true">
                            <span className="home-orbit-ring home-orbit-ring--outer" />
                            <span className="home-orbit-ring home-orbit-ring--inner" />
                        </div>

                        {/* Organic wavy SVG connectors linking every orbiting client to the interactive Mady hub */}
                        <svg
                            className="home-clients-waves"
                            viewBox={`0 0 ${ORBIT_STAGE_WIDTH} ${ORBIT_STAGE_HEIGHT}`}
                            preserveAspectRatio="none"
                            aria-hidden="true"
                        >
                            {placements.map(node => {
                                const isHighlighted = allPulse || activeClient?.id === node.client.id;
                                return (
                                    <g
                                        key={`wave-${node.client.id}`}
                                        className={`home-wave-group ${isHighlighted ? 'is-active' : ''}`}
                                        style={{ '--client-accent': node.client.accentColor } as CSSProperties}
                                    >
                                        <path
                                            d={node.wavePath}
                                            className="home-wave-base"
                                            style={{ transitionDelay: `${node.delayMs}ms` }}
                                        />
                                        <path
                                            d={node.wavePath}
                                            className="home-wave-pulse"
                                            style={{ transitionDelay: `${node.delayMs}ms` }}
                                        />
                                    </g>
                                );
                            })}
                            <circle
                                cx={ORBIT_HUB_X}
                                cy={ORBIT_HUB_Y}
                                r="58"
                                className="home-wave-hub-halo"
                            />
                        </svg>

                        {/* Orbiting client / customer icons gliding smoothly from the far right */}
                        <div className="home-clients-orbit-nodes" role="list" aria-label="Orbiting customers and clients">
                            {placements.map(node => {
                                const isSelected = activeClient?.id === node.client.id;
                                return (
                                    <button
                                        key={node.client.id}
                                        type="button"
                                        role="listitem"
                                        className={`home-client-node ${isSelected ? 'is-selected' : ''} ${allPulse ? 'is-mesh-active' : ''}`}
                                        style={{
                                            '--orbit-x': `${node.xPct}%`,
                                            '--orbit-y': `${node.yPct}%`,
                                            '--enter-delay': `${node.delayMs}ms`,
                                            '--client-accent': node.client.accentColor,
                                        } as CSSProperties}
                                        aria-pressed={isSelected}
                                        onClick={() => {
                                            toneCue('pop');
                                            setAllPulse(false);
                                            setSelectedClientId(node.client.id);
                                        }}
                                        onMouseEnter={() => {
                                            setSelectedClientId(node.client.id);
                                        }}
                                    >
                                        <span className="home-client-icon-badge" aria-hidden="true">
                                            {node.client.logoDataUrl ? (
                                                <img
                                                    src={node.client.logoDataUrl}
                                                    alt=""
                                                    className="home-client-logo-img"
                                                />
                                            ) : (
                                                <ClientIndustryGlyph iconName={node.client.iconName} size={22} />
                                            )}
                                        </span>
                                        <span className="home-client-node-text">
                                            <span className="home-client-name">{node.client.name}</span>
                                            <span className="home-client-industry">{node.client.industry}</span>
                                        </span>
                                    </button>
                                );
                            })}
                        </div>

                        {/* Compact wavy convergence SVG shown below 720px above the interactive Mady hub */}
                        <svg
                            className="home-mady-mobile-waves"
                            viewBox="0 0 320 44"
                            preserveAspectRatio="none"
                            aria-hidden="true"
                        >
                            <path d="M 28 4 Q 60 22, 112 24 T 160 40" />
                            <path d="M 92 4 Q 112 20, 134 24 T 160 40" />
                            <path d="M 160 4 Q 170 20, 152 28 T 160 40" />
                            <path d="M 228 4 Q 208 20, 186 24 T 160 40" />
                            <path d="M 292 4 Q 260 22, 208 24 T 160 40" />
                        </svg>

                        {/* Bottom-center interactive Mady logo hub */}
                        <button
                            type="button"
                            className={`home-mady-hub ${allPulse ? 'is-pulsing' : ''}`}
                            onClick={handleMadyHubClick}
                            onMouseEnter={() => toneCue('chime')}
                            aria-pressed={allPulse}
                            aria-label="Interactive Mady hub: connect every industry across the orbital frame"
                        >
                            <span className="home-mady-pulse-ring" aria-hidden="true" />
                            <MadyInteractiveLogoMark />
                            <span className="home-mady-title">Mady</span>
                            <span className="home-mady-caption">
                                {allPulse ? 'All industries live' : `${industries.length - 1} genres linked`}
                            </span>
                        </button>
                    </div>
                ) : (
                    <div className="home-clients-empty" role="status">
                        <p>
                            {source === 'database'
                                ? 'No showcase clients are currently visible. Add or re-enable clients from the Admin Dashboard.'
                                : 'No matching clients in this industry filter.'}
                        </p>
                    </div>
                )}

                {/* Spotlight detail readout linking active node with Mady */}
                {activeClient && (
                    <div className="home-client-spotlight" aria-live="polite">
                        <div className="home-client-spotlight-badge" style={{ '--client-accent': activeClient.accentColor } as CSSProperties}>
                            {activeClient.logoDataUrl ? (
                                <img src={activeClient.logoDataUrl} alt="" className="home-client-logo-img" />
                            ) : (
                                <ClientIndustryGlyph iconName={activeClient.iconName} size={20} />
                            )}
                            <span>{activeClient.industry}</span>
                        </div>
                        <div className="home-client-spotlight-copy">
                            <strong>{activeClient.name}</strong>
                            <span>
                                {activeClient.tagline || `Connected to Mady & QS-VC across ${activeClient.industry}.`}
                            </span>
                        </div>
                        <div className="home-client-spotlight-meta">
                            <span>Connected to Mady</span>
                            {activeClient.websiteUrl && (
                                <a
                                    href={activeClient.websiteUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="home-client-site-link"
                                >
                                    Website
                                </a>
                            )}
                        </div>
                    </div>
                )}
            </div>
        </section>
    );
}
