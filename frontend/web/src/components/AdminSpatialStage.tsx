import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import AnimatedNumber from './AnimatedNumber';

export interface SpatialQuarterItem {
    quarter: string;
    meetingsCreated: number;
    accessTermsUpdated: number;
    installerDownloads: number;
    desktopAppActivations: number;
}

export type SpatialActivityMetric = 'meetingsCreated' | 'installerDownloads' | 'desktopAppActivations' | 'accessTermsUpdated';

export const SPATIAL_METRIC_LABELS: Record<SpatialActivityMetric, string> = {
    meetingsCreated: 'Meetings created',
    installerDownloads: 'Completed installer transfers',
    desktopAppActivations: 'Desktop app activations',
    accessTermsUpdated: 'Access terms updated',
};

type CameraPreset = 'iso' | 'front' | 'aerial';

const CAMERA_ANGLES: Record<CameraPreset, { yaw: number; pitch: number }> = {
    iso: { yaw: -0.44, pitch: 0.44 },
    front: { yaw: -0.1, pitch: 0.24 },
    aerial: { yaw: -0.58, pitch: 0.72 },
};

interface ProjectedBar {
    index: number;
    label: string;
    value: number;
    centerX: number;
    topY: number;
    baseY: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
}

function projectPoint(
    x: number,
    y: number,
    z: number,
    yaw: number,
    pitch: number,
    width: number,
    height: number,
    scale: number,
) {
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const x1 = x * cosY - z * sinY;
    const z1 = x * sinY + z * cosY;

    const cosP = Math.cos(pitch);
    const sinP = Math.sin(pitch);
    const y2 = y * cosP - z1 * sinP;
    const z2 = y * sinP + z1 * cosP;

    const focal = 11.5;
    const perspective = focal / Math.max(2.5, focal - z2 * 0.42);
    return {
        sx: width * 0.5 + x1 * scale * perspective,
        sy: height * 0.75 - y2 * scale * perspective,
        depth: z2,
    };
}

function fillPolygon(ctx: CanvasRenderingContext2D, pts: { sx: number; sy: number }[]) {
    ctx.beginPath();
    pts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.sx, p.sy) : ctx.lineTo(p.sx, p.sy)));
    ctx.closePath();
    ctx.fill();
}

function strokePolygon(ctx: CanvasRenderingContext2D, pts: { sx: number; sy: number }[]) {
    ctx.beginPath();
    pts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.sx, p.sy) : ctx.lineTo(p.sx, p.sy)));
    ctx.closePath();
    ctx.stroke();
}

export default function AdminSpatialStage({
    quarters,
    metric,
    onMetricChange,
}: {
    quarters: SpatialQuarterItem[];
    metric: SpatialActivityMetric;
    onMetricChange: (metric: SpatialActivityMetric) => void;
}) {
    const containerRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);

    const [viewMode, setViewMode] = useState<'3d' | '2d'>('3d');
    const [preset, setPreset] = useState<CameraPreset>('iso');
    const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
    const [selectedIndex, setSelectedIndex] = useState<number>(() => Math.max(0, quarters.length - 1));
    const [box, setBox] = useState({ width: 480, height: 276 });
    const [isDark, setIsDark] = useState(() =>
        typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'dark',
    );
    const [dragging, setDragging] = useState(false);

    // Track current animated values & camera angles in refs so RAF runs only during transitions or orbit
    const cameraRef = useRef({ ...CAMERA_ANGLES.iso, targetYaw: CAMERA_ANGLES.iso.yaw, targetPitch: CAMERA_ANGLES.iso.pitch });
    const heightsRef = useRef<number[]>(quarters.map(q => q[metric]));
    const targetHeightsRef = useRef<number[]>(quarters.map(q => q[metric]));
    const dragRef = useRef<{ active: boolean; pointerId: number; lastX: number; lastY: number; moved: boolean }>({
        active: false, pointerId: -1, lastX: 0, lastY: 0, moved: false,
    });
    const projectedBarsRef = useRef<ProjectedBar[]>([]);
    const rafRef = useRef<number>(0);
    const visibleRef = useRef(true);
    const activeIndexRef = useRef(0);
    const hoveredIndexRef = useRef<number | null>(null);
    const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
    const [wakeTick, setWakeTick] = useState(0);
    const [tooltipPos, setTooltipPos] = useState<{ x: number; y: number } | null>(null);

    const safeQuarters = Array.isArray(quarters) ? quarters : [];
    const values = useMemo(() => safeQuarters.map(item => Number(item[metric]) || 0), [safeQuarters, metric]);
    const maxVal = useMemo(() => Math.max(1, ...values), [values]);
    const activeIndex = hoveredIndex ?? Math.min(selectedIndex, Math.max(0, safeQuarters.length - 1));
    activeIndexRef.current = activeIndex;
    hoveredIndexRef.current = hoveredIndex;
    const activeQuarter = safeQuarters[activeIndex];
    const priorQuarter = activeIndex > 0 ? safeQuarters[activeIndex - 1] : undefined;
    const activeDeltaPct = useMemo(() => {
        if (!activeQuarter || !priorQuarter) return null;
        const prev = Number(priorQuarter[metric]) || 0;
        const curr = Number(activeQuarter[metric]) || 0;
        if (prev === 0) return curr > 0 ? 100 : 0;
        return Math.round(((curr - prev) / prev) * 1000) / 10;
    }, [activeQuarter, priorQuarter, metric]);

    // Reset selection cleanly when quarter count shrinks
    useEffect(() => {
        setSelectedIndex(prev => (safeQuarters.length ? Math.min(prev, safeQuarters.length - 1) : 0));
    }, [safeQuarters.length]);

    // Theme observer (Light / Dark fidelity)
    useEffect(() => {
        if (typeof MutationObserver === 'undefined') return;
        const root = document.documentElement;
        const update = () => setIsDark(root.getAttribute('data-theme') === 'dark');
        update();
        const obs = new MutationObserver(update);
        obs.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
        return () => obs.disconnect();
    }, []);

    // Measure stage dimensions without layout loops (re-attaches when returning from 2D view)
    useEffect(() => {
        const el = containerRef.current;
        if (!el || viewMode !== '3d' || typeof ResizeObserver === 'undefined') return;
        const obs = new ResizeObserver(([entry]) => {
            const w = Math.max(240, Math.round(entry.contentRect.width));
            const h = w < 440 ? 236 : 284;
            setBox(prev => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
        });
        obs.observe(el);
        return () => obs.disconnect();
    }, [viewMode]);

    // Pause animation when offscreen or tab hidden, and resume cleanly when visible again
    useEffect(() => {
        const el = containerRef.current;
        if (viewMode !== '3d') return;
        let obs: IntersectionObserver | undefined;
        if (el && typeof IntersectionObserver !== 'undefined') {
            obs = new IntersectionObserver(([entry]) => {
                const wasVisible = visibleRef.current;
                visibleRef.current = entry.isIntersecting;
                if (!wasVisible && entry.isIntersecting) setWakeTick(t => t + 1);
            }, { threshold: 0.05 });
            obs.observe(el);
        }
        const onVisibility = () => {
            if (!document.hidden && visibleRef.current) setWakeTick(t => t + 1);
        };
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            obs?.disconnect();
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, [viewMode]);

    const paintScene = useCallback((nowAnimating: boolean) => {
        const canvas = canvasRef.current;
        if (!canvas || viewMode !== '3d' || safeQuarters.length === 0) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const targetW = Math.round(box.width * dpr);
        const targetH = Math.round(box.height * dpr);
        if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW;
            canvas.height = targetH;
        }

        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, box.width, box.height);

        const { yaw, pitch } = cameraRef.current;
        const count = safeQuarters.length;
        const span = Math.min(8.2, Math.max(4.4, count * 0.92));
        const unitScale = Math.min(box.width / (span * 1.56), box.height / 4.85);
        const maxBarHeight = 2.25;
        const barHalfW = Math.min(0.42, (span / Math.max(count, 1)) * 0.34);
        const barHalfD = Math.min(0.42, barHalfW * 1.08);
        const stepX = count > 1 ? (span - barHalfW * 2.4) / (count - 1) : 0;
        const startX = count > 1 ? -((count - 1) * stepX) / 2 : 0;

        // Palette calibrated per theme (WCAG contrast, no neon glow)
        const palette = isDark
            ? {
                gridLine: 'rgba(138, 185, 206, 0.14)',
                floorFill: 'rgba(21, 39, 55, 0.72)',
                floorEdge: 'rgba(115, 224, 208, 0.24)',
                axisText: '#9bb3c4',
                barTop: '#24949f',
                barFront: '#11636d',
                barSide: '#0a434b',
                barStroke: 'rgba(115, 224, 208, 0.28)',
                activeTop: '#73e0d0',
                activeFront: '#1ea89a',
                activeSide: '#0e746d',
                activeStroke: '#b2f7ec',
                shadow: 'rgba(4, 10, 18, 0.45)',
            }
            : {
                gridLine: 'rgba(16, 42, 67, 0.10)',
                floorFill: 'rgba(232, 240, 244, 0.85)',
                floorEdge: 'rgba(0, 109, 119, 0.24)',
                axisText: '#4a6478',
                barTop: '#1c8c96',
                barFront: '#006d77',
                barSide: '#004c54',
                barStroke: 'rgba(255, 255, 255, 0.42)',
                activeTop: '#33b5b2',
                activeFront: '#007f8b',
                activeSide: '#00565f',
                activeStroke: '#102a43',
                shadow: 'rgba(16, 42, 67, 0.10)',
            };

        const p = (x: number, y: number, z: number) =>
            projectPoint(x, y, z, yaw, pitch, box.width, box.height, unitScale);

        // 1. Draw recessed 3D architectural base stage platform
        const fHalfW = span * 0.56;
        const fHalfD = 1.08;
        const floorPts = [
            p(-fHalfW, 0, -fHalfD),
            p(fHalfW, 0, -fHalfD),
            p(fHalfW, 0, fHalfD),
            p(-fHalfW, 0, fHalfD),
        ];
        const floorDepthPts = [
            p(-fHalfW, -0.12, fHalfD),
            p(fHalfW, -0.12, fHalfD),
            p(fHalfW, 0, fHalfD),
            p(-fHalfW, 0, fHalfD),
        ];
        ctx.fillStyle = isDark ? '#0e1b27' : '#dce6ec';
        fillPolygon(ctx, floorDepthPts);
        ctx.fillStyle = palette.floorFill;
        fillPolygon(ctx, floorPts);
        ctx.strokeStyle = palette.floorEdge;
        ctx.lineWidth = 1;
        strokePolygon(ctx, floorPts);

        // 2. Back vertical elevation plane + reference gridlines (25%, 50%, 75%, 100%)
        ctx.strokeStyle = palette.gridLine;
        ctx.fillStyle = palette.axisText;
        ctx.font = '500 12px "IBM Plex Sans", sans-serif';
        ctx.textBaseline = 'middle';
        for (const ratio of [0.25, 0.5, 0.75, 1]) {
            const yVal = ratio * maxBarHeight;
            const left = p(-fHalfW, yVal, -barHalfD * 1.45);
            const right = p(fHalfW, yVal, -barHalfD * 1.45);
            ctx.beginPath();
            ctx.moveTo(left.sx, left.sy);
            ctx.lineTo(right.sx, right.sy);
            ctx.stroke();
            const labelVal = Math.round(maxVal * ratio).toLocaleString();
            ctx.textAlign = 'right';
            ctx.fillText(labelVal, left.sx - 8, left.sy);
        }

        // 3. Prepare 3D prisms and depth-sort back-to-front
        const prisms = safeQuarters.map((item, index) => {
            const cx = startX + index * stepX;
            const rawVal = heightsRef.current[index] ?? 0;
            const normH = Math.max(0.06, (Math.max(0, rawVal) / maxVal) * maxBarHeight);
            const isSelected = index === activeIndexRef.current;

            const corners = {
                bfl: p(cx - barHalfW, 0, barHalfD),
                bfr: p(cx + barHalfW, 0, barHalfD),
                bbr: p(cx + barHalfW, 0, -barHalfD),
                bbl: p(cx - barHalfW, 0, -barHalfD),
                tfl: p(cx - barHalfW, normH, barHalfD),
                tfr: p(cx + barHalfW, normH, barHalfD),
                tbr: p(cx + barHalfW, normH, -barHalfD),
                tbl: p(cx - barHalfW, normH, -barHalfD),
                centerTop: p(cx, normH, 0),
                centerBase: p(cx, 0, barHalfD + 0.24),
            };
            const centerDepth = (corners.bfl.depth + corners.bbr.depth) * 0.5;
            return { index, item, cx, normH, isSelected, corners, centerDepth };
        }).sort((a, b) => a.centerDepth - b.centerDepth);

        const nextProjected: ProjectedBar[] = [];

        for (const bar of prisms) {
            const { corners, isSelected, item, index } = bar;

            // Cast contact footprint on floor
            const shadowPts = [
                p(bar.cx - barHalfW * 0.9, 0.005, barHalfD * 1.15),
                p(bar.cx + barHalfW * 1.18, 0.005, barHalfD * 1.15),
                p(bar.cx + barHalfW * 1.18, 0.005, -barHalfD * 0.85),
                p(bar.cx - barHalfW * 0.9, 0.005, -barHalfD * 0.85),
            ];
            ctx.fillStyle = palette.shadow;
            fillPolygon(ctx, shadowPts);

            // Faces visible depend on yaw orientation
            const frontFace = [corners.bfl, corners.bfr, corners.tfr, corners.tfl];
            const rightFace = [corners.bfr, corners.bbr, corners.tbr, corners.tfr];
            const leftFace = [corners.bbl, corners.bfl, corners.tfl, corners.tbl];
            const topFace = [corners.tfl, corners.tfr, corners.tbr, corners.tbl];

            ctx.fillStyle = isSelected ? palette.activeFront : palette.barFront;
            fillPolygon(ctx, frontFace);

            if (yaw <= 0) {
                ctx.fillStyle = isSelected ? palette.activeSide : palette.barSide;
                fillPolygon(ctx, rightFace);
            } else {
                ctx.fillStyle = isSelected ? palette.activeSide : palette.barSide;
                fillPolygon(ctx, leftFace);
            }

            ctx.fillStyle = isSelected ? palette.activeTop : palette.barTop;
            fillPolygon(ctx, topFace);

            // Crisp architectural edge strokes
            ctx.strokeStyle = isSelected ? palette.activeStroke : palette.barStroke;
            ctx.lineWidth = isSelected ? 1.5 : 0.85;
            strokePolygon(ctx, frontFace);
            strokePolygon(ctx, topFace);
            strokePolygon(ctx, yaw <= 0 ? rightFace : leftFace);

            // Collect bar label metadata; draw axis labels after bars with pixel-gap collision guard
            nextProjected.push({
                index,
                label: item.quarter,
                value: Number(item[metric]) || 0,
                centerX: corners.centerTop.sx,
                topY: corners.centerTop.sy,
                baseY: corners.centerBase.sy,
                minX: Math.min(
                    corners.bfl.sx, corners.bfr.sx, corners.bbr.sx, corners.bbl.sx,
                    corners.tfl.sx, corners.tfr.sx, corners.tbr.sx, corners.tbl.sx,
                ) - 6,
                maxX: Math.max(
                    corners.bfl.sx, corners.bfr.sx, corners.bbr.sx, corners.bbl.sx,
                    corners.tfl.sx, corners.tfr.sx, corners.tbr.sx, corners.tbl.sx,
                ) + 6,
                minY: Math.min(
                    corners.bfl.sy, corners.bfr.sy, corners.bbr.sy, corners.bbl.sy,
                    corners.tfl.sy, corners.tfr.sy, corners.tbr.sy, corners.tbl.sy,
                ) - 8,
                maxY: Math.max(
                    corners.bfl.sy, corners.bfr.sy, corners.bbr.sy, corners.bbl.sy,
                    corners.tfl.sy, corners.tfr.sy, corners.tbr.sy, corners.tbl.sy,
                ) + 16,
            });
        }

        // Prioritize selected, first, and last labels, then remaining bars; suppress colliding labels (< 54px apart)
        const labelCandidates = [...prisms].sort((a, b) => {
            const rank = (barItem: typeof a) =>
                barItem.isSelected ? 0 : barItem.index === count - 1 ? 1 : barItem.index === 0 ? 2 : 3;
            const d = rank(a) - rank(b);
            return d !== 0 ? d : a.index - b.index;
        });
        const drawnLabelXs: number[] = [];
        for (const bar of labelCandidates) {
            const sx = bar.corners.centerBase.sx;
            if (count > 4 && drawnLabelXs.some(x => Math.abs(x - sx) < 54)) continue;
            drawnLabelXs.push(sx);
            ctx.fillStyle = bar.isSelected ? (isDark ? '#adf5e7' : '#00565f') : palette.axisText;
            ctx.font = `${bar.isSelected ? '600' : '500'} 12px "IBM Plex Sans", sans-serif`;
            ctx.textAlign = 'center';
            const shortLabel = count > 6 ? bar.item.quarter.replace(/^\d{2}(\d{2})\s+/, "'$1 ") : bar.item.quarter;
            ctx.fillText(shortLabel, sx, Math.min(box.height - 10, bar.corners.centerBase.sy + 14));
        }

        projectedBarsRef.current = nextProjected;
        const activeBar = nextProjected.find(b => b.index === activeIndexRef.current);
        if (activeBar && (!nowAnimating || hoveredIndexRef.current !== null)) {
            const nx = Math.round(activeBar.centerX);
            const ny = Math.round(activeBar.topY);
            setTooltipPos(prev => (prev && Math.round(prev.x) === nx && Math.round(prev.y) === ny ? prev : { x: nx, y: ny }));
        }

        ctx.restore();
    }, [box.height, box.width, isDark, maxVal, metric, safeQuarters, viewMode]);

    // Repaint cleanly when only hover/selection changes without restarting RAF transition
    useEffect(() => {
        if (viewMode === '3d') paintScene(false);
    }, [activeIndex, viewMode, paintScene]);

    // Synchronize animation targets on metric, data, preset, or theme changes
    useEffect(() => {
        targetHeightsRef.current = safeQuarters.map(q => Number(q[metric]) || 0);
        if (heightsRef.current.length !== safeQuarters.length) {
            heightsRef.current = [...targetHeightsRef.current];
        }

        const reduceMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        if (reduceMotion) {
            heightsRef.current = [...targetHeightsRef.current];
            cameraRef.current.yaw = cameraRef.current.targetYaw;
            cameraRef.current.pitch = cameraRef.current.targetPitch;
            paintScene(false);
            return;
        }

        let cancelled = false;
        const step = () => {
            if (cancelled || !visibleRef.current || document.hidden || viewMode !== '3d') return;
            let moving = false;

            const cam = cameraRef.current;
            const dy = cam.targetYaw - cam.yaw;
            const dp = cam.targetPitch - cam.pitch;
            if (Math.abs(dy) > 0.002 || Math.abs(dp) > 0.002) {
                cam.yaw += dy * 0.2;
                cam.pitch += dp * 0.2;
                moving = true;
            } else {
                cam.yaw = cam.targetYaw;
                cam.pitch = cam.targetPitch;
            }

            const h = heightsRef.current;
            const t = targetHeightsRef.current;
            for (let i = 0; i < t.length; i++) {
                const diff = t[i] - (h[i] ?? 0);
                if (Math.abs(diff) > maxVal * 0.003 + 0.05) {
                    h[i] = (h[i] ?? 0) + diff * 0.22;
                    moving = true;
                } else {
                    h[i] = t[i];
                }
            }

            paintScene(moving);
            if (moving) {
                rafRef.current = requestAnimationFrame(step);
            }
        };

        rafRef.current = requestAnimationFrame(step);
        return () => {
            cancelled = true;
            cancelAnimationFrame(rafRef.current);
        };
    }, [box, isDark, maxVal, metric, paintScene, preset, quarters, viewMode, wakeTick, safeQuarters]);

    const applyPreset = (next: CameraPreset) => {
        setPreset(next);
        cameraRef.current.targetYaw = CAMERA_ANGLES[next].yaw;
        cameraRef.current.targetPitch = CAMERA_ANGLES[next].pitch;
        if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            cameraRef.current.yaw = CAMERA_ANGLES[next].yaw;
            cameraRef.current.pitch = CAMERA_ANGLES[next].pitch;
            paintScene(false);
        } else {
            setWakeTick(t => t + 1);
        }
    };

    const hitTest = (clientX: number, clientY: number) => {
        const canvas = canvasRef.current;
        if (!canvas) return null;
        const rect = canvas.getBoundingClientRect();
        const x = clientX - rect.left;
        const y = clientY - rect.top;
        // Prefer tightest horizontal match if boxes overlap in perspective
        let best: ProjectedBar | null = null;
        let bestDist = Infinity;
        for (const bar of projectedBarsRef.current) {
            if (x >= bar.minX && x <= bar.maxX && y >= bar.minY && y <= bar.maxY) {
                const dist = Math.abs(x - bar.centerX);
                if (dist < bestDist) {
                    bestDist = dist;
                    best = bar;
                }
            }
        }
        return best;
    };

    return (
        <section className="admin-analytics-trend admin-spatial-stage" aria-labelledby="admin-activity-title">
            <div className="admin-analytics-section-head">
                <div className="admin-spatial-heading">
                    <h2 id="admin-activity-title">Activity by quarter</h2>
                    <p>Drag to inspect 3D quarter prisms or switch views. Counts follow UTC calendar quarters.</p>
                </div>
                <div className="admin-spatial-toolbar">
                    <label className="admin-select-field">
                        <span>Metric</span>
                        <select
                            value={metric}
                            onChange={event => onMetricChange(event.target.value as SpatialActivityMetric)}
                        >
                            {Object.entries(SPATIAL_METRIC_LABELS).map(([key, name]) => (
                                <option key={key} value={key}>{name}</option>
                            ))}
                        </select>
                    </label>
                    <div className="admin-segmented-group" role="group" aria-label="Chart view and camera">
                        <button
                            type="button"
                            className={`admin-seg-btn ${viewMode === '3d' ? 'is-active' : ''}`}
                            aria-pressed={viewMode === '3d'}
                            onClick={() => setViewMode('3d')}
                        >
                            3D Stage
                        </button>
                        <button
                            type="button"
                            className={`admin-seg-btn ${viewMode === '2d' ? 'is-active' : ''}`}
                            aria-pressed={viewMode === '2d'}
                            onClick={() => setViewMode('2d')}
                        >
                            2D Bars
                        </button>
                    </div>
                </div>
            </div>

            {viewMode === '3d' ? (
                <div
                    ref={containerRef}
                    id="admin-spatial-tabpanel"
                    role="tabpanel"
                    aria-labelledby={activeQuarter ? `admin-quarter-tab-${activeIndex}` : undefined}
                    className="admin-spatial-canvas-wrap"
                >
                    <div className="admin-spatial-stage-bar">
                        <div className="admin-spatial-live-readout" aria-live="polite">
                            {activeQuarter ? (
                                <>
                                    <span className="admin-spatial-hud-label">{activeQuarter.quarter}</span>
                                    <strong className="admin-spatial-hud-num"><AnimatedNumber value={Number(activeQuarter[metric]) || 0} /></strong>
                                    {activeDeltaPct !== null && (
                                        <span className={`admin-delta-chip ${activeDeltaPct >= 0 ? 'is-up' : 'is-down'}`}>
                                            {activeDeltaPct > 0 ? `+${activeDeltaPct}%` : `${activeDeltaPct}%`} vs prev
                                        </span>
                                    )}
                                </>
                            ) : (
                                <span className="admin-spatial-hud-label">No quarter data</span>
                            )}
                        </div>
                        <div className="admin-spatial-camera-controls" role="group" aria-label="3D camera angles">
                            {(['iso', 'front', 'aerial'] as const).map(angle => (
                                <button
                                    key={angle}
                                    type="button"
                                    className={`admin-camera-pill ${preset === angle ? 'is-active' : ''}`}
                                    aria-pressed={preset === angle}
                                    onClick={() => applyPreset(angle)}
                                >
                                    {angle === 'iso' ? 'Iso' : angle === 'front' ? 'Front' : 'Aerial'}
                                </button>
                            ))}
                        </div>
                    </div>

                    <div className="admin-spatial-canvas-stage">
                        {safeQuarters.length > 0 ? (
                            <canvas
                                ref={canvasRef}
                                className={`admin-spatial-canvas ${dragging ? 'is-dragging' : ''}`}
                                style={{ height: `${box.height}px` }}
                                aria-label={`Interactive 3D quarterly bar chart of ${SPATIAL_METRIC_LABELS[metric]}`}
                                onPointerDown={event => {
                                    if (event.pointerType === 'mouse' && event.button !== 0) return;
                                    dragRef.current = { active: true, pointerId: event.pointerId, lastX: event.clientX, lastY: event.clientY, moved: false };
                                    setDragging(true);
                                    event.currentTarget.setPointerCapture(event.pointerId);
                                }}
                                onPointerMove={event => {
                                    if (dragRef.current.active && dragRef.current.pointerId === event.pointerId) {
                                        const dx = event.clientX - dragRef.current.lastX;
                                        const dy = event.clientY - dragRef.current.lastY;
                                        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) dragRef.current.moved = true;
                                        dragRef.current.lastX = event.clientX;
                                        dragRef.current.lastY = event.clientY;
                                        const nextYaw = Math.max(-0.95, Math.min(0.95, cameraRef.current.yaw + dx * 0.008));
                                        const nextPitch = Math.max(0.14, Math.min(0.92, cameraRef.current.pitch + dy * 0.006));
                                        cameraRef.current.yaw = nextYaw;
                                        cameraRef.current.targetYaw = nextYaw;
                                        cameraRef.current.pitch = nextPitch;
                                        cameraRef.current.targetPitch = nextPitch;
                                        paintScene(false);
                                        return;
                                    }
                                    const hit = hitTest(event.clientX, event.clientY);
                                    setHoveredIndex(hit ? hit.index : null);
                                }}
                                onPointerUp={event => {
                                    if (dragRef.current.active && !dragRef.current.moved) {
                                        const hit = hitTest(event.clientX, event.clientY);
                                        if (hit) setSelectedIndex(hit.index);
                                    }
                                    dragRef.current.active = false;
                                    setDragging(false);
                                    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                                        event.currentTarget.releasePointerCapture(event.pointerId);
                                    }
                                }}
                                onPointerCancel={event => {
                                    dragRef.current.active = false;
                                    setDragging(false);
                                    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                                        event.currentTarget.releasePointerCapture(event.pointerId);
                                    }
                                }}
                                onPointerLeave={() => {
                                    if (!dragRef.current.active) setHoveredIndex(null);
                                }}
                                onDoubleClick={() => applyPreset('iso')}
                            />
                        ) : (
                            <p className="admin-empty-copy" role="status">No quarterly data recorded for the selected period.</p>
                        )}

                        {activeQuarter && hoveredIndex !== null && tooltipPos && (
                            <div
                                className="admin-spatial-hud"
                                style={{
                                    left: `${Math.max(84, Math.min(box.width - 84, tooltipPos.x))}px`,
                                    top: `${Math.max(10, Math.min(box.height - 72, tooltipPos.y - 54))}px`,
                                }}
                            >
                                <span className="admin-spatial-hud-label">{activeQuarter.quarter}</span>
                                <div className="admin-spatial-hud-value">
                                    <span>{(Number(activeQuarter[metric]) || 0).toLocaleString()}</span>
                                    {activeDeltaPct !== null && (
                                        <span className={`admin-delta-chip ${activeDeltaPct >= 0 ? 'is-up' : 'is-down'}`}>
                                            {activeDeltaPct > 0 ? `+${activeDeltaPct}%` : `${activeDeltaPct}%`}
                                        </span>
                                    )}
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            ) : (
                <div
                    id="admin-spatial-tabpanel"
                    role="tabpanel"
                    aria-labelledby={activeQuarter ? `admin-quarter-tab-${activeIndex}` : undefined}
                >
                    <ul className="admin-analytics-bars">
                        {safeQuarters.map((item, index) => {
                            const isSelected = index === activeIndex;
                            const val = Number(item[metric]) || 0;
                            const pct = Math.round((val / maxVal) * 100);
                            return (
                                <li key={item.quarter}>
                                    <button
                                        type="button"
                                        className={`admin-analytics-bar-row ${isSelected ? 'is-selected' : ''}`}
                                        aria-pressed={isSelected}
                                        onClick={() => setSelectedIndex(index)}
                                    >
                                        <span>{item.quarter}</span>
                                        <span className="admin-analytics-track" aria-hidden="true">
                                            <i style={{ width: `${pct}%` }} />
                                        </span>
                                        <strong><AnimatedNumber value={val} /></strong>
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                </div>
            )}

            {/* Synchronized keyboard & touch scrubber across quarters */}
            {safeQuarters.length > 0 && (
                <div className="admin-spatial-scrubber" role="tablist" aria-label="Quarter detail selector">
                    {safeQuarters.map((q, index) => {
                        const selected = index === activeIndex;
                        return (
                            <button
                                key={q.quarter}
                                id={`admin-quarter-tab-${index}`}
                                ref={el => { tabRefs.current[index] = el; }}
                                type="button"
                                role="tab"
                                aria-selected={selected}
                                aria-controls="admin-spatial-tabpanel"
                                tabIndex={selected ? 0 : -1}
                                className={`admin-quarter-chip ${selected ? 'is-active' : ''}`}
                                onClick={() => setSelectedIndex(index)}
                                onMouseEnter={() => setHoveredIndex(index)}
                                onMouseLeave={() => setHoveredIndex(null)}
                                onKeyDown={event => {
                                    let nextIndex: number | null = null;
                                    if (event.key === 'ArrowRight') nextIndex = (index + 1) % safeQuarters.length;
                                    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + safeQuarters.length) % safeQuarters.length;
                                    else if (event.key === 'Home') nextIndex = 0;
                                    else if (event.key === 'End') nextIndex = safeQuarters.length - 1;
                                    if (nextIndex !== null) {
                                        event.preventDefault();
                                        setSelectedIndex(nextIndex);
                                        tabRefs.current[nextIndex]?.focus();
                                    }
                                }}
                            >
                                <span>{q.quarter}</span>
                                <strong>{(Number(q[metric]) || 0).toLocaleString()}</strong>
                            </button>
                        );
                    })}
                </div>
            )}
        </section>
    );
}
