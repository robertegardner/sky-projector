/**
 * High-DPI distortion-free 2D planform aircraft renderer supporting TWO visual styles:
 *   1. 'skylight'  — Altitude-graded luminous swept-wing glyphs with soft radial glow,
 *                    spinning props/rotors, and bright core (inspired by cpaczek/skylight).
 *   2. 'photoreal' — Shaded metallic/livery underside airframes with airline belly colors,
 *                    turbofans, flap fairings, blinking nav/beacon/strobe lights, and landing beams.
 *
 * Local coordinate space: aircraft centered at (0, 0), nose pointing UP (-Y), wings along +/-X.
 */

import { classifyAirframe } from './aircraftFactory.js';
import { resolveLiveryKey } from './liveries.js';

export const FAMILY_SCALE = {
    prop: 0.66,
    heli: 0.84,
    bizjet: 0.84,
    turboprop: 0.90,
    narrowbody: 1.02,
    widebody: 1.32,
    heavy4: 1.48,
};

// Warm-low to cool-high altitude palette tuned for deep black & twilight ceilings
const ALT_COLOR_STOPS = [
    [0, [255, 138, 61]],      // warm amber (pattern / approach)
    [4500, [255, 198, 92]],   // gold
    [11000, [118, 226, 196]], // luminous mint-teal
    [21000, [110, 180, 255]], // sky blue
    [31000, [156, 154, 255]], // periwinkle
    [40000, [234, 238, 255]], // high-cruise ice white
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
    if (emergency) return [255, 72, 72];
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
    return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha})`;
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
        baseSizePx,
        slantScale,
        alpha = 1,
        elapsedSec = 0,
        style = 'skylight',
        nightIntensity = 1,
    } = opts;

    const family = classifyAirframe(ac.aircraft_type, ac.altitude, ac.speed);
    const emergency = ['7500', '7600', '7700'].includes(ac.squawk);
    const rgb = altitudeToRgb(ac.altitude, emergency);
    const s = baseSizePx * (FAMILY_SCALE[family] || 1.0) * slantScale;
    const seed = hexPhaseSeed(ac.hex);

    ctx.save();
    ctx.translate(x, y);
    // Rotate so local -Y points along screenAngleRad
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
    // Soft ambient glow halo
    const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, s * 1.75);
    halo.addColorStop(0, rgbStr(rgb, 0.20 * alpha));
    halo.addColorStop(0.55, rgbStr(rgb, 0.06 * alpha));
    halo.addColorStop(1, rgbStr(rgb, 0));
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, s * 1.75, 0, Math.PI * 2);
    ctx.fill();

    ctx.shadowColor = rgbStr(rgb, 0.85 * alpha);
    ctx.shadowBlur = s * 0.65;
    ctx.fillStyle = rgbStr(rgb, Math.min(1, alpha * 1.05));

    if (family === 'widebody') {
        traceSweptJet(ctx, s, { fw: 0.21, nose: -1.16, tail: 1.06, span: 1.16, sweep: 0.52, engines: [0.44] });
        ctx.fill();
        drawBrightCore(ctx, s, alpha, 0.10);
    } else if (family === 'heavy4') {
        traceSweptJet(ctx, s, { fw: 0.23, nose: -1.22, tail: 1.10, span: 1.22, sweep: 0.55, engines: [0.36, 0.72] });
        ctx.fill();
        drawBrightCore(ctx, s, alpha, 0.105);
    } else if (family === 'bizjet') {
        traceBizjet(ctx, s);
        ctx.fill();
        drawBrightCore(ctx, s, alpha, 0.085);
    } else if (family === 'turboprop') {
        traceSweptJet(ctx, s, { fw: 0.19, nose: -1.0, tail: 0.96, span: 1.06, sweep: 0.16, engines: [] });
        ctx.fill();
        ctx.shadowBlur = 0;
        drawSpinningProp(ctx, -0.48 * s, 0.14 * s, 0.26 * s, rgb, alpha, t * 9 + seed, 4);
        drawSpinningProp(ctx, 0.48 * s, 0.14 * s, 0.26 * s, rgb, alpha, -t * 9 + seed, 4);
        drawBrightCore(ctx, s, alpha, 0.085);
    } else if (family === 'prop') {
        traceLightGa(ctx, s);
        ctx.fill();
        ctx.shadowBlur = 0;
        drawSpinningProp(ctx, 0, -0.94 * s, 0.34 * s, rgb, alpha, t * 12 + seed, 3);
    } else if (family === 'heli') {
        traceHelicopter(ctx, s);
        ctx.fill();
        ctx.shadowBlur = 0;
        drawSpinningProp(ctx, 0.05 * s, 1.16 * s, 0.22 * s, rgb, alpha, t * 17 + seed, 2);
        drawHeliMainRotor(ctx, s, rgb, alpha, t * 6.5 + seed);
    } else {
        traceSweptJet(ctx, s, { fw: 0.19, nose: -1.06, tail: 0.98, span: 1.05, sweep: 0.50, engines: [0.44] });
        ctx.fill();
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
    if (altFt < 10500 && family !== 'heli') {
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

    // Subtle soft drop-glow so dark liveries pop cleanly on dark ceilings
    ctx.shadowColor = 'rgba(180, 210, 255, 0.25)';
    ctx.shadowBlur = s * 0.35;

    let wingtipX = 1.05 * s;
    let wingtipY = 0.50 * s;
    let tailY = 0.98 * s;

    if (family === 'heli') {
        wingtipX = 0.42 * s;
        wingtipY = -0.1 * s;
        tailY = 1.18 * s;
        ctx.fillStyle = pal.belly;
        traceHelicopter(ctx, s);
        ctx.fill();
        ctx.shadowBlur = 0;
        drawHeliMainRotor(ctx, s, [220, 232, 248], alpha, t * 7.0 + seed);
        drawSpinningProp(ctx, 0.05 * s, 1.16 * s, 0.22 * s, [220, 232, 248], alpha, t * 18 + seed, 2);
    } else if (family === 'prop') {
        wingtipX = 1.0 * s;
        wingtipY = -0.10 * s;
        tailY = 0.86 * s;
        drawShadedAirlinerParts(ctx, s, pal, {
            fw: 0.20, nose: -0.88, tail: 0.86, span: 1.0, sweep: -0.08, straight: true, engines: [],
        });
        ctx.shadowBlur = 0;
        drawSpinningProp(ctx, 0, -0.95 * s, 0.34 * s, [226, 234, 248], alpha, t * 13 + seed, 3);
    } else if (family === 'turboprop') {
        wingtipX = 1.06 * s;
        wingtipY = 0.22 * s;
        tailY = 0.96 * s;
        drawShadedAirlinerParts(ctx, s, pal, {
            fw: 0.20, nose: -1.0, tail: 0.96, span: 1.06, sweep: 0.16, straight: true, engines: [0.48],
        });
        ctx.shadowBlur = 0;
        drawSpinningProp(ctx, -0.48 * s, 0.02 * s, 0.26 * s, [226, 234, 248], alpha, t * 10 + seed, 4);
        drawSpinningProp(ctx, 0.48 * s, 0.02 * s, 0.26 * s, [226, 234, 248], alpha, -t * 10 + seed, 4);
    } else if (family === 'bizjet') {
        wingtipX = 0.98 * s;
        wingtipY = 0.44 * s;
        tailY = 0.96 * s;
        drawShadedAirlinerParts(ctx, s, pal, {
            fw: 0.17, nose: -1.02, tail: 0.96, span: 0.98, sweep: 0.42, rearEngines: true, engines: [],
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
        wingtipY = 0.56 * s;
        tailY = 1.12 * s;
        drawShadedAirlinerParts(ctx, s, pal, {
            fw: 0.24, nose: -1.22, tail: 1.12, span: 1.22, sweep: 0.55, engines: [0.36, 0.72],
        });
    } else {
        drawShadedAirlinerParts(ctx, s, pal, {
            fw: 0.19, nose: -1.06, tail: 0.98, span: 1.05, sweep: 0.50, engines: [0.44],
        });
    }

    ctx.shadowBlur = 0;

    // 2. Realistic Aviation Navigation, Beacon & Twin-Burst Strobe Lights
    const lightBoost = 0.65 + 0.55 * nightIntensity;
    const phaseT = t + (seed / (Math.PI * 2)) * 2.3;

    // Port (left, -X) RED & Starboard (right, +X) GREEN steady nav lights + Aft WHITE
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

    ctx.restore();
}

function drawShadedAirlinerParts(ctx, s, pal, o) {
    // Swept main wings with metallic leading edge
    ctx.fillStyle = pal.wing;
    ctx.beginPath();
    ctx.moveTo(-0.08 * s, -0.06 * s);
    ctx.lineTo(-o.span * s, o.sweep * s);
    ctx.lineTo(-(o.span - 0.08) * s, (o.sweep + 0.10) * s);
    ctx.lineTo(-0.08 * s, 0.30 * s);
    ctx.lineTo(0.08 * s, 0.30 * s);
    ctx.lineTo((o.span - 0.08) * s, (o.sweep + 0.10) * s);
    ctx.lineTo(o.span * s, o.sweep * s);
    ctx.lineTo(0.08 * s, -0.06 * s);
    ctx.closePath();
    ctx.fill();

    // Accent winglets at wingtips
    if (!o.straight) {
        ctx.fillStyle = pal.accent;
        for (const sign of [-1, 1]) {
            ctx.beginPath();
            ctx.ellipse(sign * o.span * s, (o.sweep + 0.04) * s, 0.03 * s, 0.08 * s, 0, 0, Math.PI * 2);
            ctx.fill();
        }
    }

    // Underwing turbofan nacelles
    for (const ex of o.engines || []) {
        for (const sign of [-1, 1]) {
            const ey = (0.12 + ex * 0.26) * s;
            ctx.fillStyle = pal.tail;
            ctx.beginPath();
            ctx.roundRect(sign * ex * s - 0.065 * s, ey - 0.14 * s, 0.13 * s, 0.26 * s, 0.05 * s);
            ctx.fill();
            // Metallic intake ring
            ctx.fillStyle = '#e2e8f0';
            ctx.fillRect(sign * ex * s - 0.055 * s, ey - 0.14 * s, 0.11 * s, 0.035 * s);
        }
    }

    // Rear fuselage-mounted engines for bizjets / CRJs
    if (o.rearEngines) {
        for (const sign of [-1, 1]) {
            ctx.fillStyle = pal.tail;
            ctx.beginPath();
            ctx.roundRect(sign * 0.17 * s - 0.045 * s, 0.44 * s, 0.09 * s, 0.20 * s, 0.04 * s);
            ctx.fill();
        }
    }

    // Tailplane (horizontal stabilizer) in airline tail color
    const ty = o.tail - 0.26;
    ctx.fillStyle = pal.tail;
    ctx.beginPath();
    ctx.moveTo(-0.07 * s, ty * s);
    ctx.lineTo(-0.44 * s, (ty + 0.22) * s);
    ctx.lineTo(-0.38 * s, (ty + 0.28) * s);
    ctx.lineTo(-0.07 * s, (ty + 0.14) * s);
    ctx.lineTo(0.07 * s, (ty + 0.14) * s);
    ctx.lineTo(0.38 * s, (ty + 0.28) * s);
    ctx.lineTo(0.44 * s, (ty + 0.22) * s);
    ctx.lineTo(0.07 * s, ty * s);
    ctx.closePath();
    ctx.fill();

    // 3D cylindrical shaded fuselage (tapered nose & tailcone)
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
    ctx.fillStyle = '#0f172a';
    ctx.beginPath();
    ctx.arc(0, (o.nose + 0.18) * s, halfW * 0.58, Math.PI * 1.12, Math.PI * 1.88);
    ctx.lineWidth = Math.max(1.2, s * 0.045);
    ctx.strokeStyle = '#0f172a';
    ctx.stroke();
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

// ── Shared Vector Airframe Path Helpers ───────────────────────────────────────

function traceSweptJet(ctx, s, o) {
    const halfW = (o.fw * s) / 2;
    ctx.beginPath();
    // Sculpted pointed nose + fuselage + tapered tail
    ctx.moveTo(0, o.nose * s);
    ctx.quadraticCurveTo(halfW, (o.nose + 0.20) * s, halfW, (o.nose + 0.34) * s);
    ctx.lineTo(halfW, (o.tail - 0.26) * s);
    ctx.quadraticCurveTo(halfW * 0.5, o.tail * s, 0, o.tail * s);
    ctx.quadraticCurveTo(-halfW * 0.5, o.tail * s, -halfW, (o.tail - 0.26) * s);
    ctx.lineTo(-halfW, (o.nose + 0.34) * s);
    ctx.quadraticCurveTo(-halfW, (o.nose + 0.20) * s, 0, o.nose * s);
    ctx.closePath();

    // Swept wings
    ctx.moveTo(-0.08 * s, -0.04 * s);
    ctx.lineTo(-o.span * s, o.sweep * s);
    ctx.lineTo(-(o.span - 0.09) * s, (o.sweep + 0.07) * s);
    ctx.lineTo(-0.08 * s, 0.29 * s);
    ctx.lineTo(0.08 * s, 0.29 * s);
    ctx.lineTo((o.span - 0.09) * s, (o.sweep + 0.07) * s);
    ctx.lineTo(o.span * s, o.sweep * s);
    ctx.lineTo(0.08 * s, -0.04 * s);
    ctx.closePath();

    // Tailplane
    const ty = o.tail - 0.24;
    ctx.moveTo(-0.07 * s, ty * s);
    ctx.lineTo(-0.43 * s, (ty + 0.22) * s);
    ctx.lineTo(-0.36 * s, (ty + 0.27) * s);
    ctx.lineTo(-0.07 * s, (ty + 0.12) * s);
    ctx.lineTo(0.07 * s, (ty + 0.12) * s);
    ctx.lineTo(0.36 * s, (ty + 0.27) * s);
    ctx.lineTo(0.43 * s, (ty + 0.22) * s);
    ctx.lineTo(0.07 * s, ty * s);
    ctx.closePath();

    // Engine nacelles
    for (const ex of o.engines || []) {
        for (const sign of [-1, 1]) {
            const ey = (0.14 + ex * 0.22) * s;
            ctx.moveTo(sign * ex * s + 0.065 * s, ey);
            ctx.ellipse(sign * ex * s, ey, 0.065 * s, 0.125 * s, 0, 0, Math.PI * 2);
        }
    }
}

function traceBizjet(ctx, s) {
    traceSweptJet(ctx, s, { fw: 0.17, nose: -1.02, tail: 0.96, span: 0.98, sweep: 0.44, engines: [] });
    for (const sign of [-1, 1]) {
        ctx.moveTo(sign * 0.16 * s + 0.05 * s, 0.52 * s);
        ctx.ellipse(sign * 0.16 * s, 0.52 * s, 0.05 * s, 0.11 * s, 0, 0, Math.PI * 2);
    }
}

function traceLightGa(ctx, s) {
    ctx.beginPath();
    ctx.roundRect(-0.105 * s, -0.86 * s, 0.21 * s, 1.72 * s, 0.105 * s);
    // Straight high wings
    ctx.moveTo(-0.10 * s, -0.32 * s);
    ctx.lineTo(-1.0 * s, -0.18 * s);
    ctx.lineTo(-1.0 * s, -0.02 * s);
    ctx.lineTo(-0.10 * s, -0.08 * s);
    ctx.lineTo(0.10 * s, -0.08 * s);
    ctx.lineTo(1.0 * s, -0.02 * s);
    ctx.lineTo(1.0 * s, -0.18 * s);
    ctx.lineTo(0.10 * s, -0.32 * s);
    ctx.closePath();
    // Tailplane
    ctx.moveTo(-0.08 * s, 0.60 * s);
    ctx.lineTo(-0.41 * s, 0.78 * s);
    ctx.lineTo(-0.41 * s, 0.87 * s);
    ctx.lineTo(-0.08 * s, 0.74 * s);
    ctx.lineTo(0.08 * s, 0.74 * s);
    ctx.lineTo(0.41 * s, 0.87 * s);
    ctx.lineTo(0.41 * s, 0.78 * s);
    ctx.lineTo(0.08 * s, 0.60 * s);
    ctx.closePath();
}

function traceHelicopter(ctx, s) {
    ctx.beginPath();
    ctx.ellipse(0, -0.15 * s, 0.33 * s, 0.54 * s, 0, 0, Math.PI * 2);
    ctx.moveTo(-0.065 * s, 0.30 * s);
    ctx.lineTo(-0.045 * s, 1.12 * s);
    ctx.lineTo(0.045 * s, 1.12 * s);
    ctx.lineTo(0.065 * s, 0.30 * s);
    ctx.closePath();
    ctx.moveTo(-0.045 * s, 1.00 * s);
    ctx.lineTo(-0.21 * s, 1.22 * s);
    ctx.lineTo(-0.045 * s, 1.22 * s);
    ctx.closePath();
}

function drawSpinningProp(ctx, cx, cy, r, rgb, alpha, angle, blades = 4) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle);
    ctx.fillStyle = rgbStr(rgb, 0.14 * alpha);
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = rgbStr(rgb, 0.72 * alpha);
    ctx.lineWidth = Math.max(1.0, r * 0.16);
    ctx.lineCap = 'round';
    for (let i = 0; i < blades; i++) {
        const a = (i / blades) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
        ctx.stroke();
    }
    ctx.fillStyle = `rgba(255,255,255,${0.75 * alpha})`;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.14, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
}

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

function drawBrightCore(ctx, s, alpha, frac) {
    ctx.shadowBlur = 0;
    ctx.fillStyle = `rgba(255,255,255,${0.78 * alpha})`;
    ctx.beginPath();
    ctx.arc(0, 0, s * frac, 0, Math.PI * 2);
    ctx.fill();
}
