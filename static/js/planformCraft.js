/**
 * High-DPI distortion-free 2D planform aircraft renderer supporting TWO visual styles:
 *   1. 'skylight'  — Altitude-graded luminous swept-wing glyphs with soft radial halo,
 *                    forward-facing edge-on spinning props (rotors on helicopters), and bright core
 *                    (built on cpaczek/skylight's glyph language without winding-rule holes).
 *   2. 'photoreal' — Shaded metallic/livery underside airframes with airline belly colors,
 *                    turbofans, winglets, blinking nav/beacon/strobe lights, and landing beams.
 *
 * Local coordinate space: aircraft centered at (0, 0), nose pointing UP (-Y), wings along +/-X.
 */

import { classifyAirframe } from './aircraftFactory.js';
import { resolveLiveryKey } from './liveries.js';

export const FAMILY_SCALE = {
    glider: 0.62,
    prop: 0.68,
    heli: 0.84,
    bizjet: 0.86,
    turboprop: 0.90,
    narrowbody: 1.02,
    widebody: 1.30,
    heavy4: 1.46,
};

// Skylight warm-low to cool-high altitude palette tuned to glow cleanly on black ceilings
const ALT_COLOR_STOPS = [
    [0, [255, 138, 61]],      // warm amber (ground / pattern)
    [4000, [255, 198, 92]],   // gold
    [10000, [120, 224, 196]], // luminous teal
    [20000, [110, 178, 255]], // sky blue
    [30000, [150, 150, 255]], // periwinkle
    [40000, [232, 236, 255]], // high-cruise ice white
];

const LIVERY_COLORS = {
    AAL: { body: '#d8dee6', belly: '#b8c2ce', wing: '#cfd6df', accent: '#dc2626', tail: '#1e3a8a' },
    UAL: { body: '#f1f5f9', belly: '#1e3a8a', wing: '#d6dde6', accent: '#0284c7', tail: '#172554' },
    DAL: { body: '#f3f6fa', belly: '#172554', wing: '#d5dbe3', accent: '#dc2626', tail: '#172554' },
    SWA: { body: '#2563eb', belly: '#1d4ed8', wing: '#cfd6e0', accent: '#f59e0b', tail: '#dc2626' },
    JBU: { body: '#f4f7fb', belly: '#0f295c', wing: '#d5dde6', accent: '#38bdf8', tail: '#0f295c' },
    ASA: { body: '#f4f7fa', belly: '#0f2847', wing: '#d8dfe6', accent: '#10b981', tail: '#0f2847' },
    FFT: { body: '#f5f8f6', belly: '#15803d', wing: '#d6ded9', accent: '#22c55e', tail: '#15803d' },
    NKS: { body: '#fde047', belly: '#eab308', wing: '#dadde2', accent: '#111827', tail: '#facc15' },
    FDX: { body: '#f5f6f8', belly: '#e2e6ec', wing: '#d2d7de', accent: '#ea580c', tail: '#5b21b6' },
    UPS: { body: '#f4f2ee', belly: '#452815', wing: '#d4d4d0', accent: '#f59e0b', tail: '#452815' },
    BAW: { body: '#f4f6f9', belly: '#1e3a5f', wing: '#d5dbe3', accent: '#dc2626', tail: '#1e3a8a' },
    DLH: { body: '#f5f7fa', belly: '#dbe1e8', wing: '#d6dce3', accent: '#facc15', tail: '#0f172a' },
    AFR: { body: '#f8fafc', belly: '#e2e8f0', wing: '#d8dee6', accent: '#dc2626', tail: '#1e3a8a' },
    KLM: { body: '#38bdf8', belly: '#f1f5f9', wing: '#d5dde6', accent: '#0284c7', tail: '#0ea5e9' },
    ACA: { body: '#f4f6f8', belly: '#111827', wing: '#d6dce2', accent: '#dc2626', tail: '#111827' },
    MIL: { body: '#64748b', belly: '#475569', wing: '#64748b', accent: '#94a3b8', tail: '#334155' },
    DEFAULT: { body: '#eef2f7', belly: '#cbd5e1', wing: '#d5dce4', accent: '#38bdf8', tail: '#1e293b' },
};

export function altitudeToRgb(altFt = 10000, emergency = false) {
    if (emergency) return [255, 90, 71];
    const alt = Math.max(0, altFt || 0);
    if (alt <= ALT_COLOR_STOPS[0][0]) return ALT_COLOR_STOPS[0][1];
    for (let i = 1; i < ALT_COLOR_STOPS.length; i++) {
        const [a1, c1] = ALT_COLOR_STOPS[i];
        if (alt <= a1) {
            const [a0, c0] = ALT_COLOR_STOPS[i - 1];
            const t = (alt - a0) / (a1 - a0);
            return [
                Math.round(c0[0] + (c1[0] - c0[0]) * t),
                Math.round(c0[1] + (c1[1] - c0[1]) * t),
                Math.round(c0[2] + (c1[2] - c0[2]) * t),
            ];
        }
    }
    return ALT_COLOR_STOPS[ALT_COLOR_STOPS.length - 1][1];
}

export function rgbStr(rgb, alpha = 1) {
    return `rgba(${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0},${alpha})`;
}

export function hexPhaseSeed(hex = '') {
    let n = 0;
    for (let i = 0; i < hex.length; i++) n = (n * 31 + hex.charCodeAt(i)) % 360;
    return (n / 360) * Math.PI * 2;
}

/**
 * Draw an aircraft centered at (x, y) rotated to screenAngleRad (radians, 0 = +X, -PI/2 = up).
 */
export function drawPlanformAircraft(ctx, opts) {
    const {
        x,
        y,
        screenAngleRad,
        ac,
        lockedFamily,
        baseSizePx,
        slantScale = 1.0,
        hoverScale = 1.0,
        isActive = false,
        alpha = 1,
        elapsedSec = 0,
        style = 'skylight',
        nightIntensity = 1,
    } = opts;

    const family = lockedFamily || classifyAirframe(ac.aircraft_type, ac.altitude, ac.speed, ac.category);
    const emergency = ['7500', '7600', '7700'].includes(ac.squawk);
    const baseRgb = altitudeToRgb(ac.altitude, emergency);
    const rgb = (!emergency && isActive) ? [255, 255, 255] : baseRgb;
    const s = baseSizePx * (FAMILY_SCALE[family] || 1.0) * slantScale * hoverScale;
    const seed = hexPhaseSeed(ac.hex);

    ctx.save();
    ctx.translate(x, y);
    // Rotate so local -Y (aircraft nose) points along screenAngleRad
    ctx.rotate(screenAngleRad + Math.PI / 2);

    if (style === 'photoreal') {
        drawPhotorealCraft(ctx, family, ac, s, alpha, elapsedSec, seed, nightIntensity);
    } else {
        drawSkylightLuminousCraft(ctx, family, s, rgb, alpha, elapsedSec, seed);
    }

    ctx.restore();
    return { family, rgb, radiusPx: s };
}

// ── Style 1: Skylight Luminous Silhouette ─────────────────────────────────────

function drawSkylightLuminousCraft(ctx, family, s, rgb, alpha, t, seed) {
    // Soft restrained halo (matches cpaczek/skylight renderer.ts)
    const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, s * 1.7);
    halo.addColorStop(0, rgbStr(rgb, 0.17 * alpha));
    halo.addColorStop(0.55, rgbStr(rgb, 0.05 * alpha));
    halo.addColorStop(1, rgbStr(rgb, 0));
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, s * 1.7, 0, Math.PI * 2);
    ctx.fill();

    ctx.shadowColor = rgbStr(rgb, 0.85 * alpha);
    ctx.shadowBlur = s * 0.68;
    const fillCol = rgbStr(rgb, Math.min(1, alpha * 1.06));
    ctx.fillStyle = fillCol;

    if (family === 'widebody') {
        fillJetSilhouette(ctx, s, fillCol, {
            fw: 0.22, nose: -1.16, tail: 1.06, span: 1.16, sweep: 0.52, engines: [0.44],
        });
        drawBrightCore(ctx, s, alpha, 0.10);
    } else if (family === 'heavy4') {
        fillJetSilhouette(ctx, s, fillCol, {
            fw: 0.23, nose: -1.22, tail: 1.10, span: 1.22, sweep: 0.54, engines: [0.36, 0.72],
        });
        drawBrightCore(ctx, s, alpha, 0.105);
    } else if (family === 'bizjet') {
        fillJetSilhouette(ctx, s, fillCol, {
            fw: 0.175, nose: -1.03, tail: 0.96, span: 0.98, sweep: 0.44, engines: [], rearEngines: true,
        });
        drawBrightCore(ctx, s, alpha, 0.085);
    } else if (family === 'turboprop') {
        fillTurbopropSilhouette(ctx, s, fillCol);
        ctx.shadowBlur = 0;
        // Edge-on forward-facing propellers at front of BOTH wing nacelles (never helicopter circles!)
        drawForwardProp(ctx, -0.46 * s, -0.26 * s, 0.24 * s, rgb, alpha, t * 14 + seed);
        drawForwardProp(ctx, 0.46 * s, -0.26 * s, 0.24 * s, rgb, alpha, -t * 14 + seed + 1.1);
        drawBrightCore(ctx, s, alpha, 0.085);
    } else if (family === 'prop') {
        fillLightGaSilhouette(ctx, s, fillCol);
        ctx.shadowBlur = 0;
        // Single nose-mounted forward-facing edge-on propeller
        drawForwardProp(ctx, 0, -0.92 * s, 0.30 * s, rgb, alpha, t * 17 + seed);
    } else if (family === 'glider') {
        fillGliderSilhouette(ctx, s, fillCol);
        drawBrightCore(ctx, s, alpha, 0.07);
    } else if (family === 'heli') {
        fillHelicopterSilhouette(ctx, s, fillCol);
        ctx.shadowBlur = 0;
        // Vertical side-mounted tail rotor + horizontal overhead main rotor
        drawSideTailRotor(ctx, 0.08 * s, 1.11 * s, 0.17 * s, rgb, alpha, t * 20 + seed);
        drawHeliMainRotor(ctx, s, rgb, alpha, t * 6.5 + seed);
    } else {
        // 'narrowbody' / airliner default (B737, A320, E175/E75L/EJ75, A220, etc.)
        fillJetSilhouette(ctx, s, fillCol, {
            fw: 0.20, nose: -1.06, tail: 0.98, span: 1.05, sweep: 0.50, engines: [0.44],
        });
        drawBrightCore(ctx, s, alpha, 0.095);
    }
}

// ── Style 2: Photorealistic Shaded Airframe + Live Aviation Lights ────────────

function drawPhotorealCraft(ctx, family, ac, s, alpha, t, seed, nightIntensity) {
    const liveryKey = resolveLiveryKey(ac.callsign, ac.airline, ac.hex);
    const pal = LIVERY_COLORS[liveryKey] || LIVERY_COLORS.DEFAULT;
    const altFt = ac.altitude ?? 15000;

    ctx.save();
    ctx.globalAlpha = alpha;

    // 1. Approach / departure twin landing-light beams below 10,500 ft
    if (altFt < 10500 && family !== 'heli' && family !== 'glider') {
        const beamStrength = Math.min(1, Math.max(0.25, (10500 - altFt) / 3500)) * (0.45 + 0.55 * nightIntensity);
        for (const side of [-1, 1]) {
            const bx = side * 0.16 * s;
            const by = -0.35 * s;
            const grad = ctx.createRadialGradient(bx, by, 1, bx, by - 1.5 * s, 1.8 * s);
            grad.addColorStop(0, `rgba(255, 246, 205, ${0.55 * beamStrength})`);
            grad.addColorStop(0.45, `rgba(255, 240, 185, ${0.18 * beamStrength})`);
            grad.addColorStop(1, 'rgba(255, 240, 185, 0)');
            ctx.fillStyle = grad;
            ctx.beginPath();
            ctx.moveTo(bx - 0.06 * s, by);
            ctx.lineTo(bx - 0.48 * s, by - 2.1 * s);
            ctx.lineTo(bx + 0.48 * s, by - 2.1 * s);
            ctx.lineTo(bx + 0.06 * s, by);
            ctx.closePath();
            ctx.fill();
        }
    }

    ctx.shadowColor = 'rgba(180, 210, 255, 0.25)';
    ctx.shadowBlur = s * 0.35;

    let wingtipX = 1.05 * s;
    let wingtipY = 0.50 * s;
    let tailY = 0.98 * s;

    if (family === 'heli') {
        wingtipX = 0.36 * s;
        wingtipY = -0.12 * s;
        tailY = 1.18 * s;
        fillHelicopterSilhouette(ctx, s, pal.belly);
        ctx.shadowBlur = 0;
        drawHeliMainRotor(ctx, s, [220, 232, 248], alpha, t * 7.0 + seed);
        drawSideTailRotor(ctx, 0.08 * s, 1.11 * s, 0.17 * s, [220, 232, 248], alpha, t * 20 + seed);
    } else if (family === 'glider') {
        wingtipX = 1.52 * s;
        wingtipY = 0.02 * s;
        tailY = 0.78 * s;
        fillGliderSilhouette(ctx, s, pal.body);
    } else if (family === 'prop') {
        wingtipX = 1.0 * s;
        wingtipY = -0.10 * s;
        tailY = 0.86 * s;
        drawShadedAirlinerParts(ctx, s, pal, {
            fw: 0.20, nose: -0.90, tail: 0.86, span: 1.0, sweep: -0.08, straight: true, engines: [],
        });
        ctx.shadowBlur = 0;
        drawForwardProp(ctx, 0, -0.93 * s, 0.30 * s, [226, 234, 248], alpha, t * 17 + seed);
    } else if (family === 'turboprop') {
        wingtipX = 1.06 * s;
        wingtipY = 0.16 * s;
        tailY = 0.96 * s;
        drawShadedAirlinerParts(ctx, s, pal, {
            fw: 0.20, nose: -1.0, tail: 0.96, span: 1.06, sweep: 0.14, straight: true, turbopropNacelles: true, engines: [],
        });
        ctx.shadowBlur = 0;
        drawForwardProp(ctx, -0.46 * s, -0.26 * s, 0.24 * s, [226, 234, 248], alpha, t * 14 + seed);
        drawForwardProp(ctx, 0.46 * s, -0.26 * s, 0.24 * s, [226, 234, 248], alpha, -t * 14 + seed + 1.1);
    } else if (family === 'bizjet') {
        wingtipX = 0.98 * s;
        wingtipY = 0.44 * s;
        tailY = 0.96 * s;
        drawShadedAirlinerParts(ctx, s, pal, {
            fw: 0.175, nose: -1.03, tail: 0.96, span: 0.98, sweep: 0.44, rearEngines: true, engines: [],
        });
    } else if (family === 'widebody') {
        wingtipX = 1.16 * s;
        wingtipY = 0.52 * s;
        tailY = 1.08 * s;
        drawShadedAirlinerParts(ctx, s, pal, {
            fw: 0.22, nose: -1.16, tail: 1.08, span: 1.16, sweep: 0.52, engines: [0.44],
        });
    } else if (family === 'heavy4') {
        wingtipX = 1.22 * s;
        wingtipY = 0.54 * s;
        tailY = 1.12 * s;
        drawShadedAirlinerParts(ctx, s, pal, {
            fw: 0.23, nose: -1.22, tail: 1.12, span: 1.22, sweep: 0.54, engines: [0.36, 0.72],
        });
    } else {
        drawShadedAirlinerParts(ctx, s, pal, {
            fw: 0.20, nose: -1.06, tail: 0.98, span: 1.05, sweep: 0.50, engines: [0.44],
        });
    }

    ctx.shadowBlur = 0;

    // 2. Realistic Aviation Navigation, Beacon & Twin-Burst Strobe Lights
    if (family !== 'glider') {
        const lightBoost = 0.65 + 0.55 * nightIntensity;
        const phaseT = t + (seed / (Math.PI * 2)) * 2.3;

        // Port (-X) RED & Starboard (+X) GREEN steady nav lights + Aft WHITE
        drawLightDot(ctx, -wingtipX, wingtipY, s * 0.16, [255, 36, 48], 0.92 * lightBoost);
        drawLightDot(ctx, wingtipX, wingtipY, s * 0.16, [0, 255, 115], 0.92 * lightBoost);
        drawLightDot(ctx, 0, tailY, s * 0.13, [245, 248, 255], 0.78 * lightBoost);

        // Belly anti-collision RED beacon (1.05s period)
        const bCycle = phaseT % 1.05;
        if (bCycle < 0.16) {
            const bPulse = Math.sin((bCycle / 0.16) * Math.PI);
            drawLightDot(ctx, 0, 0.06 * s, s * 0.34, [255, 26, 38], bPulse * lightBoost);
        }

        // Wingtip double-flash xenon WHITE strobes (1.45s period)
        const sCycle = (phaseT + 0.42) % 1.45;
        const strobeOn = sCycle < 0.075 ? 1.0 : (sCycle > 0.19 && sCycle < 0.265 ? 0.92 : 0.0);
        if (strobeOn > 0) {
            drawLightDot(ctx, -wingtipX, wingtipY, s * 0.42, [255, 255, 255], strobeOn * lightBoost);
            drawLightDot(ctx, wingtipX, wingtipY, s * 0.42, [255, 255, 255], strobeOn * lightBoost);
        }
    }

    ctx.restore();
}

// ── Separate Solid Part Fills (Zero Winding-Rule Cancellation Holes!) ─────────

function fillJetSilhouette(ctx, s, fillCol, o) {
    ctx.fillStyle = fillCol;

    // 1. Main swept wings
    ctx.beginPath();
    ctx.moveTo(-0.08 * s, -0.05 * s);
    ctx.lineTo(0.08 * s, -0.05 * s);
    ctx.lineTo(o.span * s, o.sweep * s);
    ctx.lineTo((o.span - 0.09) * s, (o.sweep + 0.08) * s);
    ctx.lineTo(0.08 * s, 0.28 * s);
    ctx.lineTo(-0.08 * s, 0.28 * s);
    ctx.lineTo(-(o.span - 0.09) * s, (o.sweep + 0.08) * s);
    ctx.lineTo(-o.span * s, o.sweep * s);
    ctx.closePath();
    ctx.fill();

    // 2. Horizontal tailplane
    const ty = o.tail - 0.25;
    ctx.beginPath();
    ctx.moveTo(-0.07 * s, ty * s);
    ctx.lineTo(0.07 * s, ty * s);
    ctx.lineTo(0.43 * s, (ty + 0.22) * s);
    ctx.lineTo(0.36 * s, (ty + 0.28) * s);
    ctx.lineTo(0.07 * s, (ty + 0.13) * s);
    ctx.lineTo(-0.07 * s, (ty + 0.13) * s);
    ctx.lineTo(-0.36 * s, (ty + 0.28) * s);
    ctx.lineTo(-0.43 * s, (ty + 0.22) * s);
    ctx.closePath();
    ctx.fill();

    // 3. Symmetric underwing turbofan nacelles (protruding forward ahead of wing leading edge)
    for (const ex of o.engines || []) {
        for (const sign of [-1, 1]) {
            const ey = (0.04 + ex * 0.36) * s;
            ctx.beginPath();
            ctx.ellipse(sign * ex * s, ey, 0.068 * s, 0.145 * s, 0, 0, Math.PI * 2);
            ctx.fill();
        }
    }

    // 4. Symmetric rear fuselage-mounted nacelles (CRJ / ERJ-145 / Citation / Gulfstream)
    if (o.rearEngines) {
        for (const sign of [-1, 1]) {
            ctx.beginPath();
            ctx.ellipse(sign * 0.175 * s, 0.50 * s, 0.058 * s, 0.125 * s, 0, 0, Math.PI * 2);
            ctx.fill();
        }
    }

    // 5. Pointed radome nose + cylindrical fuselage + tapered tailcone
    const halfW = (o.fw * s) / 2;
    ctx.beginPath();
    ctx.moveTo(0, o.nose * s);
    ctx.quadraticCurveTo(halfW, (o.nose + 0.20) * s, halfW, (o.nose + 0.34) * s);
    ctx.lineTo(halfW, (o.tail - 0.26) * s);
    ctx.quadraticCurveTo(halfW * 0.55, o.tail * s, 0, o.tail * s);
    ctx.quadraticCurveTo(-halfW * 0.55, o.tail * s, -halfW, (o.tail - 0.26) * s);
    ctx.lineTo(-halfW, (o.nose + 0.34) * s);
    ctx.quadraticCurveTo(-halfW, (o.nose + 0.20) * s, 0, o.nose * s);
    ctx.closePath();
    ctx.fill();
}

function fillTurbopropSilhouette(ctx, s, fillCol) {
    ctx.fillStyle = fillCol;

    // Straight high-aspect-ratio wings (Dash-8 / ATR / King Air)
    ctx.beginPath();
    ctx.moveTo(-0.10 * s, -0.14 * s);
    ctx.lineTo(0.10 * s, -0.14 * s);
    ctx.lineTo(1.06 * s, -0.02 * s);
    ctx.lineTo(1.06 * s, 0.12 * s);
    ctx.lineTo(0.10 * s, 0.10 * s);
    ctx.lineTo(-0.10 * s, 0.10 * s);
    ctx.lineTo(-1.06 * s, 0.12 * s);
    ctx.lineTo(-1.06 * s, -0.02 * s);
    ctx.closePath();
    ctx.fill();

    // Twin forward-jutting turboprop engine nacelles + nose spinner cones
    for (const sign of [-1, 1]) {
        const nx = sign * 0.46 * s;
        ctx.beginPath();
        ctx.moveTo(nx, -0.28 * s);
        ctx.quadraticCurveTo(nx + 0.065 * s, -0.20 * s, nx + 0.065 * s, -0.12 * s);
        ctx.lineTo(nx + 0.055 * s, 0.14 * s);
        ctx.lineTo(nx - 0.055 * s, 0.14 * s);
        ctx.lineTo(nx - 0.065 * s, -0.12 * s);
        ctx.quadraticCurveTo(nx - 0.065 * s, -0.20 * s, nx, -0.28 * s);
        ctx.closePath();
        ctx.fill();
    }

    // T-tail stabilizer
    ctx.beginPath();
    ctx.moveTo(-0.07 * s, 0.72 * s);
    ctx.lineTo(0.07 * s, 0.72 * s);
    ctx.lineTo(0.40 * s, 0.82 * s);
    ctx.lineTo(0.38 * s, 0.92 * s);
    ctx.lineTo(-0.38 * s, 0.92 * s);
    ctx.lineTo(-0.40 * s, 0.82 * s);
    ctx.closePath();
    ctx.fill();

    // Fuselage
    const halfW = 0.095 * s;
    ctx.beginPath();
    ctx.moveTo(0, -0.98 * s);
    ctx.quadraticCurveTo(halfW, -0.80 * s, halfW, -0.66 * s);
    ctx.lineTo(halfW, 0.72 * s);
    ctx.quadraticCurveTo(halfW * 0.5, 0.96 * s, 0, 0.96 * s);
    ctx.quadraticCurveTo(-halfW * 0.5, 0.96 * s, -halfW, 0.72 * s);
    ctx.lineTo(-halfW, -0.66 * s);
    ctx.quadraticCurveTo(-halfW, -0.80 * s, 0, -0.98 * s);
    ctx.closePath();
    ctx.fill();
}

function fillLightGaSilhouette(ctx, s, fillCol) {
    ctx.fillStyle = fillCol;

    // Straight wings
    ctx.beginPath();
    ctx.moveTo(-1.0 * s, -0.22 * s);
    ctx.lineTo(1.0 * s, -0.22 * s);
    ctx.lineTo(1.0 * s, -0.02 * s);
    ctx.lineTo(-1.0 * s, -0.02 * s);
    ctx.closePath();
    ctx.fill();

    // Tailplane
    ctx.beginPath();
    ctx.moveTo(-0.08 * s, 0.60 * s);
    ctx.lineTo(0.08 * s, 0.60 * s);
    ctx.lineTo(0.41 * s, 0.76 * s);
    ctx.lineTo(0.41 * s, 0.86 * s);
    ctx.lineTo(-0.41 * s, 0.86 * s);
    ctx.lineTo(-0.41 * s, 0.76 * s);
    ctx.closePath();
    ctx.fill();

    // Fuselage + nose spinner cone
    ctx.beginPath();
    ctx.moveTo(0, -0.94 * s);
    ctx.quadraticCurveTo(0.11 * s, -0.78 * s, 0.11 * s, -0.58 * s);
    ctx.lineTo(0.09 * s, 0.68 * s);
    ctx.quadraticCurveTo(0.05 * s, 0.88 * s, 0, 0.88 * s);
    ctx.quadraticCurveTo(-0.05 * s, 0.88 * s, -0.09 * s, 0.68 * s);
    ctx.lineTo(-0.11 * s, -0.58 * s);
    ctx.quadraticCurveTo(-0.11 * s, -0.78 * s, 0, -0.94 * s);
    ctx.closePath();
    ctx.fill();
}

function fillGliderSilhouette(ctx, s, fillCol) {
    ctx.fillStyle = fillCol;
    // Long slender high-aspect-ratio sailplane wings
    ctx.beginPath();
    ctx.moveTo(-0.07 * s, -0.18 * s);
    ctx.lineTo(0.07 * s, -0.18 * s);
    ctx.lineTo(1.55 * s, -0.02 * s);
    ctx.lineTo(1.55 * s, 0.05 * s);
    ctx.lineTo(-1.55 * s, 0.05 * s);
    ctx.lineTo(-1.55 * s, -0.02 * s);
    ctx.closePath();
    ctx.fill();

    // T-tail
    ctx.beginPath();
    ctx.moveTo(-0.38 * s, 0.72 * s);
    ctx.lineTo(0.38 * s, 0.72 * s);
    ctx.lineTo(0.38 * s, 0.80 * s);
    ctx.lineTo(-0.38 * s, 0.80 * s);
    ctx.closePath();
    ctx.fill();

    // Slender pod fuselage
    ctx.beginPath();
    ctx.roundRect(-0.07 * s, -0.92 * s, 0.14 * s, 1.72 * s, 0.07 * s);
    ctx.fill();
}

function fillHelicopterSilhouette(ctx, s, fillCol) {
    ctx.fillStyle = fillCol;
    // Teardrop cabin
    ctx.beginPath();
    ctx.ellipse(0, -0.15 * s, 0.33 * s, 0.54 * s, 0, 0, Math.PI * 2);
    ctx.fill();

    // Tail boom
    ctx.beginPath();
    ctx.moveTo(-0.065 * s, 0.28 * s);
    ctx.lineTo(0.065 * s, 0.28 * s);
    ctx.lineTo(0.045 * s, 1.14 * s);
    ctx.lineTo(-0.045 * s, 1.14 * s);
    ctx.closePath();
    ctx.fill();

    // Left horizontal stabilizer fin
    ctx.beginPath();
    ctx.moveTo(-0.045 * s, 0.98 * s);
    ctx.lineTo(-0.22 * s, 1.16 * s);
    ctx.lineTo(-0.045 * s, 1.20 * s);
    ctx.closePath();
    ctx.fill();
}

function drawShadedAirlinerParts(ctx, s, pal, o) {
    // Swept or straight main wings
    ctx.fillStyle = pal.wing;
    ctx.beginPath();
    if (o.turbopropNacelles) {
        ctx.moveTo(-0.10 * s, -0.14 * s);
        ctx.lineTo(0.10 * s, -0.14 * s);
        ctx.lineTo(o.span * s, -0.02 * s);
        ctx.lineTo(o.span * s, 0.12 * s);
        ctx.lineTo(0.10 * s, 0.10 * s);
        ctx.lineTo(-0.10 * s, 0.10 * s);
        ctx.lineTo(-o.span * s, 0.12 * s);
        ctx.lineTo(-o.span * s, -0.02 * s);
    } else {
        ctx.moveTo(-0.08 * s, -0.06 * s);
        ctx.lineTo(0.08 * s, -0.06 * s);
        ctx.lineTo(o.span * s, o.sweep * s);
        ctx.lineTo((o.span - 0.08) * s, (o.sweep + 0.10) * s);
        ctx.lineTo(0.08 * s, 0.30 * s);
        ctx.lineTo(-0.08 * s, 0.30 * s);
        ctx.lineTo(-(o.span - 0.08) * s, (o.sweep + 0.10) * s);
        ctx.lineTo(-o.span * s, o.sweep * s);
    }
    ctx.closePath();
    ctx.fill();

    // Accent winglets at wingtips on swept jets
    if (!o.straight) {
        ctx.fillStyle = pal.accent;
        for (const sign of [-1, 1]) {
            ctx.beginPath();
            ctx.ellipse(sign * o.span * s, (o.sweep + 0.04) * s, 0.03 * s, 0.08 * s, 0, 0, Math.PI * 2);
            ctx.fill();
        }
    }

    // Turboprop forward-jutting nacelles
    if (o.turbopropNacelles) {
        for (const sign of [-1, 1]) {
            const nx = sign * 0.46 * s;
            ctx.fillStyle = pal.tail;
            ctx.beginPath();
            ctx.roundRect(nx - 0.06 * s, -0.25 * s, 0.12 * s, 0.39 * s, 0.05 * s);
            ctx.fill();
        }
    }

    // Underwing turbofan nacelles
    for (const ex of o.engines || []) {
        for (const sign of [-1, 1]) {
            const ey = (0.06 + ex * 0.34) * s;
            ctx.fillStyle = pal.tail;
            ctx.beginPath();
            ctx.roundRect(sign * ex * s - 0.065 * s, ey - 0.14 * s, 0.13 * s, 0.26 * s, 0.05 * s);
            ctx.fill();
            ctx.fillStyle = '#e2e8f0';
            ctx.fillRect(sign * ex * s - 0.055 * s, ey - 0.14 * s, 0.11 * s, 0.035 * s);
        }
    }

    // Symmetric rear fuselage-mounted engines for bizjets / CRJs / ERJs
    if (o.rearEngines) {
        for (const sign of [-1, 1]) {
            ctx.fillStyle = pal.tail;
            ctx.beginPath();
            ctx.roundRect(sign * 0.175 * s - 0.05 * s, 0.42 * s, 0.10 * s, 0.21 * s, 0.045 * s);
            ctx.fill();
        }
    }

    // Tailplane (horizontal stabilizer)
    const ty = o.tail - 0.26;
    ctx.fillStyle = pal.tail;
    ctx.beginPath();
    ctx.moveTo(-0.07 * s, ty * s);
    ctx.lineTo(0.07 * s, ty * s);
    ctx.lineTo(0.44 * s, (ty + 0.22) * s);
    ctx.lineTo(0.38 * s, (ty + 0.28) * s);
    ctx.lineTo(0.07 * s, (ty + 0.14) * s);
    ctx.lineTo(-0.07 * s, (ty + 0.14) * s);
    ctx.lineTo(-0.38 * s, (ty + 0.28) * s);
    ctx.lineTo(-0.44 * s, (ty + 0.22) * s);
    ctx.closePath();
    ctx.fill();

    // 3D cylindrical shaded fuselage
    const halfW = (o.fw * s) * 0.5;
    const fusGrad = ctx.createLinearGradient(-halfW, 0, halfW, 0);
    fusGrad.addColorStop(0.0, pal.belly);
    fusGrad.addColorStop(0.32, pal.body);
    fusGrad.addColorStop(0.5, '#ffffff');
    fusGrad.addColorStop(0.68, pal.body);
    fusGrad.addColorStop(1.0, pal.belly);

    ctx.fillStyle = fusGrad;
    ctx.beginPath();
    ctx.moveTo(0, o.nose * s);
    ctx.quadraticCurveTo(halfW, (o.nose + 0.22) * s, halfW, (o.nose + 0.36) * s);
    ctx.lineTo(halfW, (o.tail - 0.30) * s);
    ctx.quadraticCurveTo(halfW * 0.65, (o.tail - 0.06) * s, 0, o.tail * s);
    ctx.quadraticCurveTo(-halfW * 0.65, (o.tail - 0.06) * s, -halfW, (o.tail - 0.30) * s);
    ctx.lineTo(-halfW, (o.nose + 0.36) * s);
    ctx.quadraticCurveTo(-halfW, (o.nose + 0.22) * s, 0, o.nose * s);
    ctx.closePath();
    ctx.fill();

    // Cockpit wrap windshield
    ctx.beginPath();
    ctx.arc(0, (o.nose + 0.18) * s, halfW * 0.58, Math.PI * 1.12, Math.PI * 1.88);
    ctx.lineWidth = Math.max(1.2, s * 0.045);
    ctx.strokeStyle = '#0f172a';
    ctx.stroke();
}

// ── Fixed-Wing Forward-Facing Edge-On Propeller vs. Helicopter Rotors ─────────

/**
 * Fixed-wing aircraft propeller viewed from below/above (planform):
 * The propeller plane is VERTICAL facing forward (-Y), so in planform view it appears
 * EDGE-ON as a crisp horizontal motion-blur disc perpendicular to the fuselage (+/-X)
 * right ahead of a pointed spinner cone — NEVER a horizontal helicopter rotor circle!
 */
function drawForwardProp(ctx, cx, noseY, propRadius, rgb, alpha, spinPhase) {
    ctx.save();
    ctx.translate(cx, noseY);

    const discY = -propRadius * 0.16;

    // 1. Full-diameter soft motion-blur sweep bar (edge-on vertical prop plane)
    ctx.strokeStyle = rgbStr(rgb, 0.34 * alpha);
    ctx.lineWidth = Math.max(1.4, propRadius * 0.18);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-propRadius, discY);
    ctx.lineTo(propRadius, discY);
    ctx.stroke();

    // 2. Animated live blade glints sweeping laterally across the vertical prop plane
    const b1 = Math.sin(spinPhase) * propRadius;
    const b2 = Math.cos(spinPhase) * propRadius;
    ctx.strokeStyle = `rgba(255, 255, 255, ${0.82 * alpha})`;
    ctx.lineWidth = Math.max(1.2, propRadius * 0.13);
    ctx.beginPath();
    ctx.moveTo(0, discY);
    ctx.lineTo(b1, discY);
    ctx.moveTo(0, discY);
    ctx.lineTo(-b1 * 0.85, discY);
    ctx.stroke();

    ctx.strokeStyle = rgbStr(rgb, 0.72 * alpha);
    ctx.lineWidth = Math.max(1.0, propRadius * 0.10);
    ctx.beginPath();
    ctx.moveTo(-b2, discY);
    ctx.lineTo(b2, discY);
    ctx.stroke();

    // 3. Forward pointed spinner cone
    const spW = Math.max(1.3, propRadius * 0.22);
    const spH = Math.max(1.8, propRadius * 0.34);
    ctx.fillStyle = `rgba(255, 255, 255, ${0.90 * alpha})`;
    ctx.beginPath();
    ctx.moveTo(0, discY - spH * 0.55);
    ctx.quadraticCurveTo(spW, discY + spH * 0.15, spW * 0.85, discY + spH * 0.5);
    ctx.lineTo(-spW * 0.85, discY + spH * 0.5);
    ctx.quadraticCurveTo(-spW, discY + spH * 0.15, 0, discY - spH * 0.55);
    ctx.closePath();
    ctx.fill();

    ctx.restore();
}

/**
 * Helicopter side-mounted vertical tail rotor (edge-on along +/-Y beside the tail fin).
 */
function drawSideTailRotor(ctx, cx, cy, r, rgb, alpha, spinPhase) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.strokeStyle = rgbStr(rgb, 0.36 * alpha);
    ctx.lineWidth = Math.max(1.2, r * 0.22);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(0, -r);
    ctx.lineTo(0, r);
    ctx.stroke();

    const sweep = Math.sin(spinPhase) * r;
    ctx.strokeStyle = `rgba(255, 255, 255, ${0.82 * alpha})`;
    ctx.lineWidth = Math.max(1.0, r * 0.15);
    ctx.beginPath();
    ctx.moveTo(0, -sweep);
    ctx.lineTo(0, sweep);
    ctx.stroke();
    ctx.restore();
}

/**
 * Helicopter overhead horizontal main rotor spinning in the X-Y canvas plane.
 */
function drawHeliMainRotor(ctx, s, rgb, alpha, angle) {
    const r = 1.14 * s;
    ctx.save();
    ctx.translate(0, -0.15 * s);
    ctx.rotate(angle);
    ctx.fillStyle = rgbStr(rgb, 0.09 * alpha);
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = rgbStr(rgb, 0.58 * alpha);
    ctx.lineWidth = Math.max(1.3, r * 0.065);
    ctx.lineCap = 'round';
    for (let i = 0; i < 2; i++) {
        const a = i * (Math.PI / 2);
        ctx.beginPath();
        ctx.moveTo(-Math.cos(a) * r, -Math.sin(a) * r);
        ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
        ctx.stroke();
    }
    ctx.fillStyle = `rgba(255,255,255,${0.85 * alpha})`;
    ctx.beginPath();
    ctx.arc(0, 0, s * 0.12, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
}

function drawLightDot(ctx, x, y, radius, rgb, alpha) {
    if (alpha <= 0.01) return;
    const g = ctx.createRadialGradient(x, y, 0, x, y, radius);
    g.addColorStop(0.0, `rgba(255,255,255,${Math.min(1, alpha)})`);
    g.addColorStop(0.28, rgbStr(rgb, Math.min(1, alpha * 0.92)));
    g.addColorStop(1.0, rgbStr(rgb, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
}

function drawBrightCore(ctx, s, alpha, frac) {
    ctx.shadowBlur = 0;
    ctx.fillStyle = `rgba(255,255,255,${0.76 * alpha})`;
    ctx.beginPath();
    ctx.arc(0, 0, s * frac, 0, Math.PI * 2);
    ctx.fill();
}
