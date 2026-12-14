import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import ActionContents from '../components/ActionContents';
import AnimatedNumber from '../components/AnimatedNumber';
import CipherText from '../components/CipherText';
import DotGlobe from '../components/DotGlobe';
import HeroAmbient from '../components/HeroAmbient';
import { TiltCard, useExpressionToneCue, type ExpressionTone } from '../components/InteractivePrimitives';
import MeetingScene from '../components/MeetingScene';
import Portrait from '../components/Portrait';
import SiteFooter from '../components/SiteFooter';
import SiteNav from '../components/SiteNav';
import StoryScroll from '../components/StoryScroll';
import CustomersOrbitalShowcase from '../components/CustomersOrbitalShowcase';
import '../styles/homepage.css';
import '../styles/homepage-revamp.css';

const CAPTION_SAMPLES = [
    { language: 'hi', label: 'हिन्दी', text: 'क्या सभी को यह प्रस्ताव स्पष्ट दिख रहा है?' },
    { language: 'en', label: 'English', text: 'Can everyone see the proposal clearly?' },
    { language: 'te', label: 'తెలుగు', text: 'అందరికీ ప్రతిపాదన కనిపిస్తోందా?' },
    { language: 'ja', label: '日本語', text: '提案は皆さんに見えていますか？' },
    { language: 'es', label: 'Español', text: '¿Todos pueden ver la propuesta con claridad?' },
    { language: 'zh', label: '中文', text: '大家都能清楚看到这份方案吗？' },
] as const;

type HeroMetricKey = 'kem' | 'aes' | 'modes';
const HERO_METRICS: Record<HeroMetricKey, { value: number; prefix?: string; suffix?: string; label: string; detail: string }> = {
    kem: {
        value: 203,
        prefix: 'FIPS ',
        label: 'ML-KEM-1024 Key Exchange',
        detail: 'Per-participant post-quantum group key wrapping via ML-KEM-1024 and SP 800-108 Counter/HMAC-SHA-256.',
    },
    aes: {
        value: 256,
        prefix: 'AES-',
        suffix: '-GCM',
        label: 'Per-frame Media E2EE',
        detail: 'Audio, video, screen shares, notes, and room messages protected per epoch with ML-DSA-87 identity signatures.',
    },
    modes: {
        value: 3,
        label: 'Quantum-ready deployments',
        detail: 'Run across Managed Cloud, Hybrid Edge SFU, or air-gapped Intranet packaged with ML-DSA-65 signatures.',
    },
};

type DeploymentTopology = 'cloud' | 'hybrid' | 'intranet';
const TOPOLOGY_MODES: Record<
    DeploymentTopology,
    {
        tab: string;
        badge: string;
        summary: string;
        nodes: { step: string; title: string; detail: string }[];
        ctaTo: string;
        ctaLabel: string;
    }
> = {
    cloud: {
        tab: 'Cloud',
        badge: 'Mode A · Online Cloud + PQC E2EE',
        summary: 'Launch instantly with browser-native ML-KEM-1024 key exchange, cloud SFU routing, and row-isolated workspaces.',
        nodes: [
            { step: '01 · Identity', title: 'ML-DSA-87 Keys & SSO', detail: 'Every participant computes an identity bundle verified across the room security code.' },
            { step: '02 · Media E2EE', title: 'Per-Frame AES-256-GCM', detail: 'Media frames are wrapped client-side before traversing shared cloud SFU media relays.' },
            { step: '03 · KDF Rotation', title: 'SP 800-108 Epochs', detail: 'Automatic epoch key rotation via Counter/HMAC-SHA-256 on joins and departures.' },
            { step: '04 · Onboarding', title: 'Plan-Linked Provisioning', detail: 'Provision team and enterprise workspaces with role-scoped controls in minutes.' },
        ],
        ctaTo: '/pricing',
        ctaLabel: 'Compare cloud plans',
    },
    hybrid: {
        tab: 'Hybrid',
        badge: 'Mode B · Cloud CP + Local Edge SFU',
        summary: 'Keep raw media streams, recordings, and PQC encrypted artifacts inside your perimeter while pairing outbound to cloud.',
        nodes: [
            { step: '01 · Edge Sync', title: 'Outbound mTLS Agent', detail: 'Connects securely outbound without exposing internal SFU ingress ports.' },
            { step: '02 · Key Escrow', title: 'Zero Plaintext Relay', detail: 'ML-KEM-1024 envelopes keep room media unreadable even across external guest cascades.' },
            { step: '03 · Local Vault', title: 'On-Prem Media & Logs', detail: 'Recordings and diagnostic logs remain strictly under internal sovereign policies.' },
            { step: '04 · Governance', title: 'Aggregated Telemetry', detail: 'Send only opt-in aggregate health stats while raw traffic stays inside your network.' },
        ],
        ctaTo: '/contact?interest=Enterprise',
        ctaLabel: 'Explore hybrid architecture',
    },
    intranet: {
        tab: 'Intranet',
        badge: 'Mode C · Air-Gapped On-Prem',
        summary: 'Deploy the complete platform inside air-gapped networks using ML-DSA-65 signed offline installers and zero external egress.',
        nodes: [
            { step: '01 · Packaging', title: 'ML-DSA-65 Signed Builds', detail: 'Verify every offline deployment archive with post-quantum signatures before install.' },
            { step: '02 · Sovereign E2EE', title: 'Local KDF & Safety Code', detail: 'Compare participant ML-DSA-87 safety codes natively without external trust anchors.' },
            { step: '03 · Zero Egress', title: 'Offline License Renewal', detail: 'All signaling, database storage, and metrics stay confined to private LANs.' },
            { step: '04 · Compliance', title: 'Scoped Admin Audit', detail: 'Manage seats, recording locks, and department boundaries locally.' },
        ],
        ctaTo: '/intranet',
        ctaLabel: 'Explore on-prem access',
    },
};

const SPEAKERS = ['Aditi', 'Arjun', 'Mei'] as const;

export default function HomePage() {
    const navigate = useNavigate();
    const playTone = useExpressionToneCue();

    const [sampleIndex, setSampleIndex] = useState(0);
    const [cycleCaptions, setCycleCaptions] = useState(true);
    const [heroMetric, setHeroMetric] = useState<HeroMetricKey>('kem');
    const [speakerIndex, setSpeakerIndex] = useState(0);

    const [heroCode, setHeroCode] = useState('');
    const [entryCode, setEntryCode] = useState('');

    const [reactionTone, setReactionTone] = useState<ExpressionTone>('chime');
    const [reactionCounts, setReactionCounts] = useState({ clap: 4, heart: 2, celebrate: 3 });
    const [handRaised, setHandRaised] = useState(false);
    const [lastReaction, setLastReaction] = useState('Click any reaction below to preview feedback.');

    const [topology, setTopology] = useState<DeploymentTopology>('cloud');
    const [preflightCam, setPreflightCam] = useState(true);
    const [preflightMic, setPreflightMic] = useState(true);
    const [preflightPqc, setPreflightPqc] = useState(true);
    const [preflightLangIndex, setPreflightLangIndex] = useState(1);

    useEffect(() => {
        if (!cycleCaptions) return;
        const timer = window.setInterval(() => setSampleIndex(i => (i + 1) % CAPTION_SAMPLES.length), 3400);
        return () => window.clearInterval(timer);
    }, [cycleCaptions]);

    const caption = CAPTION_SAMPLES[sampleIndex];
    const activeTopology = TOPOLOGY_MODES[topology];

    const launchMeetingCode = (raw: string, event: FormEvent) => {
        event.preventDefault();
        const cleaned = raw.trim().toUpperCase();
        if (cleaned) navigate(`/meeting/${encodeURIComponent(cleaned)}/preview`);
    };

    const triggerReaction = (key: 'clap' | 'heart' | 'celebrate', label: string) => {
        setReactionCounts(prev => ({ ...prev, [key]: prev[key] + 1 }));
        setLastReaction(`${label} sent (${reactionTone === 'off' ? 'sound muted' : `${reactionTone} cue`})`);
        playTone(reactionTone);
    };

    return (
        <div className="public-site public-home">
            <SiteNav />
            <main id="main-content">
                {/* ─── Section 1: Quantum-Safe 3D Interactive Viewport Hero ─── */}
                <section className="cipher-hero" aria-labelledby="cipher-title">
                    <div className="cipher-hero-sticky">
                        <div className="home-hero-grid public-container">
                            <div className="home-hero-copy">
                                <span className="home-eyebrow">
                                    <span className="home-live-dot" aria-hidden="true" />
                                    Quantum-safe E2EE · ML-KEM-1024
                                </span>
                                <h1 id="cipher-title">
                                    <CipherText text="One room across language" />
                                </h1>
                                <p className="home-hero-lead">Quantum-safe by design. Speak your language. Protect every frame.</p>
                                <p className="home-hero-sub">
                                    Post-quantum end-to-end encrypted meetings using NIST FIPS 203 (ML-KEM-1024), FIPS 204 (ML-DSA-87), and per-frame AES-256-GCM across Cloud, Hybrid, and Intranet rooms.
                                </p>

                                <div className="hero-launch-dock">
                                    <form className="hero-quick-join" onSubmit={event => launchMeetingCode(heroCode, event)}>
                                        <label className="workspace-sr" htmlFor="hero-meeting-code">Meeting code</label>
                                        <input
                                            id="hero-meeting-code"
                                            placeholder="Enter meeting code"
                                            value={heroCode}
                                            onChange={event => setHeroCode(event.target.value)}
                                            maxLength={30}
                                            required
                                        />
                                        <button type="submit" className="qsvc-action" disabled={!heroCode.trim()}>
                                            <ActionContents>Join room</ActionContents>
                                        </button>
                                    </form>
                                    <div className="hero-cta-row">
                                        <Link className="qsvc-action" to="/app">
                                            <ActionContents>Open meeting app</ActionContents>
                                        </Link>
                                        <a className="qsvc-action qsvc-action--secondary" href="#home-entry">
                                            <ActionContents>Explore live studio</ActionContents>
                                        </a>
                                    </div>
                                </div>

                                <div className="hero-metrics-grid" role="group" aria-label="Platform highlights">
                                    {(Object.keys(HERO_METRICS) as HeroMetricKey[]).map(key => {
                                        const item = HERO_METRICS[key];
                                        return (
                                            <button
                                                key={key}
                                                type="button"
                                                className="hero-metric-card"
                                                aria-pressed={heroMetric === key}
                                                onClick={() => setHeroMetric(key)}
                                            >
                                                <span className="hero-metric-value">
                                                    {item.prefix}
                                                    <AnimatedNumber value={item.value} />
                                                    {item.suffix}
                                                </span>
                                                <span className="hero-metric-label">{item.label}</span>
                                            </button>
                                        );
                                    })}
                                </div>
                                <p className="hero-metric-detail" aria-live="polite">
                                    {HERO_METRICS[heroMetric].detail}
                                </p>
                            </div>

                            <TiltCard className="hero-globe-panel" maxDeg={3.5}>
                                <div className="hero-globe-panel-inner">
                                    <div className="hero-stage-toolbar">
                                        <span className="hero-stage-badge">
                                            <svg className="hero-stage-cube" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                <path d="M12 2 20 6.5v11L12 22l-8-4.5v-11L12 2Z" />
                                                <path d="M12 22V12M20 6.5 12 12 4 6.5" />
                                            </svg>
                                            Quantum-safe matrix stage
                                        </span>
                                        <span className="hero-stage-suite">FIPS 203 · 204</span>
                                    </div>

                                    <div className="hero-globe-viewport">
                                        <DotGlobe />
                                    </div>

                                    <div className="hero-caption-preview" aria-live="polite">
                                        <div>
                                            <small>ML-KEM-1024 · ML-DSA-87 · {caption.label}</small>
                                            <p>{caption.text}</p>
                                        </div>
                                        <button
                                            type="button"
                                            className="hero-caption-next"
                                            aria-label="Next language caption sample"
                                            onClick={() => {
                                                setCycleCaptions(false);
                                                setSampleIndex(i => (i + 1) % CAPTION_SAMPLES.length);
                                            }}
                                        >
                                            <span className="mi" aria-hidden="true">translate</span>
                                        </button>
                                    </div>
                                </div>
                            </TiltCard>
                        </div>
                    </div>
                </section>

                {/* ─── Section 2: #home-entry PQC Live Room Studio ─── */}
                <div className="home-entry-band" id="home-entry">
                    <HeroAmbient />
                    <section className="home-overview-layout public-container" aria-labelledby="public-home-title">
                        <div className="home-message">
                            <span className="home-eyebrow">PQC end-to-end room</span>
                            <h2 id="public-home-title">Quantum-safe rooms across every tongue.</h2>
                            <p>
                                Per-frame AES-256-GCM encryption paired with speaker-controlled captions and shared collaboration — verified from participants’ ML-DSA-87 identity keys.
                            </p>
                            <form className="home-join-form" onSubmit={event => launchMeetingCode(entryCode, event)}>
                                <label htmlFor="home-meeting-code">Have an invitation?</label>
                                <div>
                                    <input
                                        id="home-meeting-code"
                                        aria-label="Meeting code"
                                        placeholder="Enter meeting code"
                                        value={entryCode}
                                        onChange={event => setEntryCode(event.target.value)}
                                        maxLength={30}
                                        required
                                    />
                                    <button className="qsvc-action qsvc-action--secondary" type="submit" disabled={!entryCode.trim()}>
                                        <ActionContents>Join meeting</ActionContents>
                                    </button>
                                </div>
                            </form>
                            <div className="home-overview-actions">
                                <Link className="qsvc-action" to="/schedule">
                                    <ActionContents>Schedule a meeting</ActionContents>
                                </Link>
                            </div>
                        </div>

                        <figure className="home-upright-example">
                            <TiltCard className="studio-tilt-shell" maxDeg={3}>
                                <div className="studio-control-strip">
                                    <div className="studio-speaker-pills" role="group" aria-label="Spotlight speaker preview">
                                        {SPEAKERS.map((person, index) => (
                                            <button
                                                key={person}
                                                type="button"
                                                className="studio-chip-btn"
                                                aria-pressed={speakerIndex === index}
                                                onClick={() => setSpeakerIndex(index)}
                                            >
                                                <span className="mi" aria-hidden="true">graphic_eq</span>
                                                {person}
                                            </button>
                                        ))}
                                    </div>
                                    <button
                                        type="button"
                                        className="studio-chip-btn"
                                        aria-pressed={cycleCaptions}
                                        onClick={() => setCycleCaptions(v => !v)}
                                    >
                                        <span className="mi" aria-hidden="true">{cycleCaptions ? 'pause_circle' : 'play_circle'}</span>
                                        {cycleCaptions ? 'Auto-cycle' : 'Paused'}
                                    </button>
                                </div>

                                <MeetingScene variant="hero" upright caption={caption} />

                                <div className="studio-live-banner" aria-live="polite">
                                    <span>
                                        Speaker: <strong>{SPEAKERS[speakerIndex]}</strong> · AES-256-GCM Epoch
                                    </span>
                                    <span>Caption stream: {caption.label}</span>
                                </div>

                                <figcaption>
                                    <div className="public-sample-switch" role="group" aria-label="Caption preview language">
                                        {CAPTION_SAMPLES.map((sample, index) => (
                                            <button
                                                key={sample.language}
                                                type="button"
                                                aria-pressed={index === sampleIndex}
                                                onClick={() => {
                                                    setCycleCaptions(false);
                                                    setSampleIndex(index);
                                                }}
                                            >
                                                {sample.label}
                                            </button>
                                        ))}
                                    </div>
                                </figcaption>
                            </TiltCard>
                        </figure>
                    </section>
                </div>

                {/* ─── Section 3: What QS-VC Offers + StoryScroll + PQC Collaboration Deck ─── */}
                <section className="home-offer-intro public-container home-arrival" id="features" aria-labelledby="home-offer-title">
                    <h2 id="home-offer-title">What QS-VC offers</h2>
                    <p>Post-quantum encrypted video meetings, screen sharing, chat and language choices, together in one workspace.</p>
                </section>

                <StoryScroll caption={caption} />

                <section className="home-collaboration public-container" aria-labelledby="collaboration-title">
                    <h2 id="collaboration-title">End-to-end collaboration inside every room.</h2>
                    <div className="home-collaboration-grid">
                        <TiltCard className="home-collab-card">
                            <div className="home-collab-icon" aria-hidden="true">
                                <span className="mi">poll</span>
                            </div>
                            <h3>Live polls and Q&amp;A</h3>
                            <p>Ask for decisions during the call and keep questions ordered for hosts alongside signed participant identities.</p>
                        </TiltCard>
                        <TiltCard className="home-collab-card">
                            <div className="home-collab-icon" aria-hidden="true">
                                <span className="mi">draw</span>
                            </div>
                            <h3>Shared whiteboard</h3>
                            <p>Sketch diagrams, layer sticky notes, and export boards seamlessly across mobile and desktop inside protected rooms.</p>
                        </TiltCard>
                        <TiltCard className="home-collab-card">
                            <div className="home-collab-icon" aria-hidden="true">
                                <span className="mi">enhanced_encryption</span>
                            </div>
                            <h3>Encrypted notes and safety codes</h3>
                            <p>Keep AES-256-GCM encrypted meeting notes and verify the room’s ML-DSA-87 safety code directly with peers.</p>
                        </TiltCard>
                    </div>
                </section>

                {/* ─── Section 4: Interactive Expression Playground ─── */}
                <section className="home-expression public-container home-arrival" aria-labelledby="home-expression-title">
                    <div className="home-expression-grid">
                        <div className="home-expression-copy">
                            <span className="home-eyebrow">Live expression deck</span>
                            <h2 id="home-expression-title">A little more expression.</h2>
                            <p>Applaud an idea, raise your hand or join in with chat and reactions.</p>
                            <p>Pick Chime, Pop or Sparkle, or keep sounds off. Only you hear your chosen sound.</p>
                        </div>

                        <TiltCard className="home-expression-stage">
                            <div className="home-expression-visual">
                                <div className="home-expression-portrait">
                                    <Portrait person={2} label="Mei" />
                                    <span>Mei</span>
                                </div>
                                <div className="home-expression-burst" aria-live="polite">
                                    <span>{lastReaction}</span>
                                    <span>
                                        {handRaised ? '✋ Hand raised' : 'Quiet room'}
                                    </span>
                                </div>
                            </div>

                            <div className="home-expression-buttons" role="group" aria-label="Try interactive reactions">
                                <button
                                    type="button"
                                    className="home-react-btn"
                                    onClick={() => triggerReaction('clap', 'Applause')}
                                >
                                    👏 <AnimatedNumber value={reactionCounts.clap} />
                                </button>
                                <button
                                    type="button"
                                    className="home-react-btn"
                                    onClick={() => triggerReaction('heart', 'Support')}
                                >
                                    ❤️ <AnimatedNumber value={reactionCounts.heart} />
                                </button>
                                <button
                                    type="button"
                                    className="home-react-btn"
                                    onClick={() => triggerReaction('celebrate', 'Celebrate')}
                                >
                                    🎉 <AnimatedNumber value={reactionCounts.celebrate} />
                                </button>
                                <button
                                    type="button"
                                    className="home-react-btn"
                                    aria-pressed={handRaised}
                                    onClick={() => {
                                        const next = !handRaised;
                                        setHandRaised(next);
                                        setLastReaction(next ? 'Hand raised for host queue' : 'Hand lowered');
                                        if (next) playTone(reactionTone);
                                    }}
                                >
                                    <span className="mi" aria-hidden="true">back_hand</span>
                                    {handRaised ? 'Lower hand' : 'Raise hand'}
                                </button>
                            </div>

                            <div className="home-tone-row" role="group" aria-label="Reaction sound tone">
                                {(['chime', 'pop', 'sparkle', 'off'] as const).map(tone => (
                                    <button
                                        key={tone}
                                        type="button"
                                        className="studio-chip-btn"
                                        aria-pressed={reactionTone === tone}
                                        onClick={() => {
                                            setReactionTone(tone);
                                            playTone(tone);
                                        }}
                                    >
                                        <span className="mi" aria-hidden="true">{tone === 'off' ? 'volume_off' : 'music_note'}</span>
                                        {tone.charAt(0).toUpperCase() + tone.slice(1)}
                                    </button>
                                ))}
                            </div>
                        </TiltCard>
                    </div>
                </section>

                {/* ─── Section 5: Post-Quantum Deployment Architecture Explorer ─── */}
                <section className="home-meeting-options public-container home-arrival" aria-labelledby="home-options-title">
                    <h2 id="home-options-title">Post-quantum choices for your meetings.</h2>
                    <div className="home-options-grid">
                        <TiltCard className="home-option-card">
                            <div className="home-option-mark home-option-language" aria-hidden="true">
                                <span>English</span>
                                <svg viewBox="0 0 180 42" fill="none">
                                    <path d="M4 24c18-16 32-16 48 0s30 16 46 0 32-16 48 0 22 10 30 0" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                                </svg>
                                <span>हिन्दी · 中文</span>
                            </div>
                            <h3>Language and captions</h3>
                            <p>Speakers choose captions; listeners pick readable scripts and translated device audio independently per seat.</p>
                        </TiltCard>
                        <TiltCard className="home-option-card">
                            <div className="home-option-mark home-option-recording" aria-hidden="true">
                                <span className="mi">key</span>
                                <span>ML-KEM-1024</span>
                                <span className="mi">verified_user</span>
                            </div>
                            <h3>NIST-standardised PQC E2EE</h3>
                            <p>Wraps group media epoch keys with FIPS 203 (ML-KEM-1024), signs envelopes with ML-DSA-87, and seals frames with AES-256-GCM.</p>
                        </TiltCard>
                        <TiltCard className="home-option-card">
                            <div className="home-option-mark home-option-network" aria-hidden="true">
                                <span className="mi">hub</span>
                                <span className="mi">apartment</span>
                            </div>
                            <h3>Sovereign deployment options</h3>
                            <p>Switch cleanly between Shared Cloud, Hybrid Edge cascade, and air-gapped Intranet signed with ML-DSA-65.</p>
                        </TiltCard>
                    </div>

                    <TiltCard className="home-arch-explorer">
                        <div className="home-arch-header">
                            <div>
                                <span className="home-eyebrow">{activeTopology.badge}</span>
                                <h3>Quantum-safe architecture explorer</h3>
                                <p>{activeTopology.summary}</p>
                            </div>
                            <div className="home-arch-tabs" role="group" aria-label="Select deployment architecture mode">
                                {(['cloud', 'hybrid', 'intranet'] as const).map(mode => (
                                    <button
                                        key={mode}
                                        type="button"
                                        className="studio-chip-btn"
                                        aria-pressed={topology === mode}
                                        onClick={() => setTopology(mode)}
                                    >
                                        {TOPOLOGY_MODES[mode].tab}
                                    </button>
                                ))}
                            </div>
                        </div>

                        <div className="home-arch-grid">
                            {activeTopology.nodes.map(node => (
                                <div key={node.step} className="home-arch-node">
                                    <small>{node.step}</small>
                                    <strong>{node.title}</strong>
                                    <span>{node.detail}</span>
                                </div>
                            ))}
                        </div>

                        <div>
                            <Link className="qsvc-action qsvc-action--secondary" to={activeTopology.ctaTo}>
                                <ActionContents>{activeTopology.ctaLabel}</ActionContents>
                            </Link>
                        </div>
                    </TiltCard>
                </section>

                {/* ─── Section 6: Interactive Pre-Flight Device & PQC Privacy Choices ─── */}
                <section className="home-security public-container home-arrival" aria-labelledby="home-security-title">
                    <div className="home-security-copy">
                        <h2 id="home-security-title">Choose what you share.</h2>
                        <p>Verify post-quantum protection and inspect your camera, microphone, and language preferences before joining.</p>
                        <div className="home-security-toggle-grid" role="group" aria-label="Interactive pre-flight checks">
                            <button
                                type="button"
                                className="home-security-pill"
                                aria-pressed={preflightCam}
                                onClick={() => setPreflightCam(v => !v)}
                            >
                                <span className="mi" aria-hidden="true">{preflightCam ? 'videocam' : 'videocam_off'}</span>
                                <span>Camera</span>
                                <small>{preflightCam ? 'Preview on' : 'Hidden'}</small>
                            </button>
                            <button
                                type="button"
                                className="home-security-pill"
                                aria-pressed={preflightMic}
                                onClick={() => setPreflightMic(v => !v)}
                            >
                                <span className="mi" aria-hidden="true">{preflightMic ? 'mic' : 'mic_off'}</span>
                                <span>Microphone</span>
                                <small>{preflightMic ? 'Ready' : 'Muted'}</small>
                            </button>
                            <button
                                type="button"
                                className="home-security-pill"
                                aria-pressed={preflightPqc}
                                onClick={() => setPreflightPqc(v => !v)}
                            >
                                <span className="mi" aria-hidden="true">{preflightPqc ? 'verified_user' : 'shield'}</span>
                                <span>Post-quantum E2EE</span>
                                <small>{preflightPqc ? 'ML-KEM-1024 active' : 'DTLS-SRTP fallback'}</small>
                            </button>
                            <button
                                type="button"
                                className="home-security-pill"
                                aria-pressed
                                onClick={() => setPreflightLangIndex(i => (i + 1) % CAPTION_SAMPLES.length)}
                            >
                                <span className="mi" aria-hidden="true">translate</span>
                                <span>Language</span>
                                <small>{CAPTION_SAMPLES[preflightLangIndex].label}</small>
                            </button>
                        </div>
                    </div>

                    <div className="home-security-visual" aria-hidden="true">
                        <div className="home-security-portrait">
                            <Portrait person={1} label="Arjun" />
                            <span>
                                Arjun · {preflightPqc ? 'PQC E2EE' : 'Standard'} · {preflightCam ? 'Cam on' : 'Cam off'}
                            </span>
                        </div>
                        <div className="home-security-choices">
                            <div>
                                <span className="mi">verified_user</span>
                                <span>Cryptography</span>
                                <span>{preflightPqc ? 'ML-KEM-1024 · ML-DSA-87' : 'DTLS-SRTP Transport'}</span>
                            </div>
                            <div>
                                <span className="mi">videocam</span>
                                <span>Camera</span>
                                <span>{preflightCam ? 'Active preview' : 'Off on join'}</span>
                            </div>
                            <div>
                                <span className="mi">mic</span>
                                <span>Microphone</span>
                                <span>{preflightMic ? 'Noise check ready' : 'Start muted'}</span>
                            </div>
                            <div>
                                <span className="mi">translate</span>
                                <span>Language</span>
                                <span>{CAPTION_SAMPLES[preflightLangIndex].label}</span>
                            </div>
                        </div>
                    </div>
                </section>

                <CustomersOrbitalShowcase />

                <section className="public-rollout public-container home-arrival" aria-labelledby="rollout-title">
                    <div>
                        <h2 id="rollout-title">Plan for your team.</h2>
                        <p>Choose online or organisation-hosted meetings. Review private-network access, PQC compliance, and seat requirements with us.</p>
                    </div>
                    <Link className="qsvc-action qsvc-action--secondary" to="/pricing">
                        <ActionContents>Review the options</ActionContents>
                    </Link>
                </section>

                <section className="home-demo public-container home-arrival" aria-labelledby="home-demo-title">
                    <div>
                        <h2 id="home-demo-title">See QS-VC in action.</h2>
                        <p>Explore post-quantum E2EE rooms, language features and team collaboration in a walkthrough shaped around your needs.</p>
                    </div>
                    <Link className="qsvc-action" to="/contact">
                        <ActionContents>Request a demo</ActionContents>
                    </Link>
                </section>

                <section className="public-faq public-container" aria-labelledby="public-faq-title">
                    <h2 id="public-faq-title">Before your first meeting.</h2>
                    <div>
                        <details>
                            <summary>
                                How does QS-VC keep meetings quantum-safe?
                                <span className="mi" aria-hidden="true">add</span>
                            </summary>
                            <p>Meetings negotiate group keys with NIST FIPS 203 (ML-KEM-1024), authenticate envelopes with FIPS 204 (ML-DSA-87), and derive per-frame AES-256-GCM keys via SP 800-108 Counter/HMAC-SHA-256.</p>
                        </details>
                        <details>
                            <summary>
                                Do I need an account?
                                <span className="mi" aria-hidden="true">add</span>
                            </summary>
                            <p>On the public site, guests can host instant or team meetings and schedule up to three days ahead. Sign in to create any meeting type.</p>
                        </details>
                        <details>
                            <summary>
                                Which languages can I use?
                                <span className="mi" aria-hidden="true">add</span>
                            </summary>
                            <p>Open Language for available subtitle scripts and browser-supported audio voices across multilingual participants.</p>
                        </details>
                        <details>
                            <summary>
                                Can my team run on our own servers?
                                <span className="mi" aria-hidden="true">add</span>
                            </summary>
                            <p>Yes — choose Hybrid Edge with local media servers or air-gapped Intranet packaging signed with ML-DSA-65.</p>
                        </details>
                    </div>
                </section>

                <section className="public-closing public-container home-arrival" aria-labelledby="closing-title">
                    <div>
                        <h2 id="closing-title">Ready for your next conversation?</h2>
                        <p>Start a post-quantum encrypted meeting in your browser or explore cloud and enterprise options for your organisation.</p>
                    </div>
                    <div className="hero-cta-row">
                        <Link className="qsvc-action" to="/app">
                            <ActionContents>Start a meeting</ActionContents>
                        </Link>
                        <Link className="qsvc-action qsvc-action--secondary" to="/pricing">
                            <ActionContents>See plans</ActionContents>
                        </Link>
                    </div>
                </section>
            </main>
            <SiteFooter />
        </div>
    );
}
