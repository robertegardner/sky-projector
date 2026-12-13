/**
 * Skylight X-Ray Luminous Aircraft Glyph Renderer (faithful to cpaczek/skylight aircraftGlyph.ts & skylight.png).
 *
 * Uses Skylight's signature negative-space X-ray stencil cutouts (where wing-box and turbine
 * nacelles carve crisp dark architectural ribs inside the glowing altitude-tinted silhouette,
 * accented by a pinpoint white transponder core), with forward-facing edge-on propellers on
 * fixed-wing aircraft and horizontal main rotors exclusively on helicopters.
 *
 * Note: Photorealistic mode ('photoreal') is rendered in true 3D PBR WebGL via OrthographicCamera
 * (aircraftFactory.js), NOT flat 2D Canvas clipart!
 */

import { classifyAirframe } from './aircraftFactory.js';

export const FAMILY_SCALE = {
    glider: 0.58,
    prop: 0.64,
    heli: 0.82,
    bizjet: 0.86,
    turboprop: 0.88,
    narrowbody: 1.00,
    widebody: 1.30,
    heavy4: 1.46,
};

// Skylight warm-low to cool-high altitude ramp (exact cpaczek/skylight stops)
const ALT_COLOR_STOPS = [
    [0, [255, 138, 61]],      // warm amber (ground / pattern)
    [4000, [255, 198, 92]],   // gold
    [10000, [120, 224, 196]], // teal
    [20000, [110, 178, 255]], // sky blue
    [30000, [150, 150, 255]], // periwinkle
    [40000, [232, 236, 255]], // near-white
];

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
 * Compute glyph visual radius in pixels (used for both 2D Skylight glyphs & label leader gaps).
 */
export function computeGlyphRadiusPx(ac, lockedFamily, baseSizePx, slantScale = 1.0, hoverScale = 1.0) {
    const family = lockedFamily || classifyAirframe(ac.aircraft_type, ac.altitude, ac.speed, ac.category);
    return baseSizePx * (FAMILY_SCALE[family] || 1.0) * slantScale * hoverScale;
}

/**
 * Draw an authentic Skylight X-Ray luminous glyph centered at (x, y).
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
    } = opts;

    const family = lockedFamily || classifyAirframe(ac.aircraft_type, ac.altitude, ac.speed, ac.category);
    const emergency = ['7500', '7600', '7700'].includes(ac.squawk);
    const baseRgb = altitudeToRgb(ac.altitude, emergency);
    const rgb = (!emergency && isActive) ? [255, 255, 255] : baseRgb;
    const s = baseSizePx * (FAMILY_SCALE[family] || 1.0) * slantScale * hoverScale;
    const seed = hexPhaseSeed(ac.hex);

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(screenAngleRad + Math.PI / 2);

    // Restrained soft radial halo so silhouette reads as crisp X-ray architecture (skylight.png)
    const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, s * 1.7);
    halo.addColorStop(0, rgbStr(rgb, 0.16 * alpha));
    halo.addColorStop(1, rgbStr(rgb, 0));
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, s * 1.7, 0, Math.PI * 2);
    ctx.fill();

    drawSkylightXrayGlyph(ctx, family, s, rgb, alpha, elapsedSec, seed);

    ctx.restore();
    return { family, rgb, radiusPx: s };
}

function drawSkylightXrayGlyph(ctx, family, s, rgb, alpha, t, seed) {
    ctx.shadowColor = rgbStr(rgb, 0.85 * alpha);
    ctx.shadowBlur = s * 0.70;
    ctx.fillStyle = rgbStr(rgb, Math.min(1, alpha * 1.08));

    if (family === 'widebody') {
        traceSkylightJetStencil(ctx, s, { fw: 0.22, nose: -1.16, tail: 1.06, span: 1.16, straight: false });
        addStencilNacellesAndFill(ctx, s, rgb, alpha, [0.42, 0.66]);
        drawCore(ctx, s, alpha, 0.10);
    } else if (family === 'heavy4') {
        traceSkylightJetStencil(ctx, s, { fw: 0.22, nose: -1.20, tail: 1.08, span: 1.20, straight: false });
        addStencilNacellesAndFill(ctx, s, rgb, alpha, [0.32, 0.52, 0.70, 0.90]);
        drawCore(ctx, s, alpha, 0.10);
    } else if (family === 'bizjet') {
        traceSkylightJetStencil(ctx, s, { fw: 0.18, nose: -1.02, tail: 0.96, span: 0.98, straight: false });
        ctx.fill();
        // Symmetric rear-fuselage nacelles on both left & right sides
        for (const sign of [-1, 1]) {
            ctx.beginPath();
            ctx.ellipse(sign * 0.17 * s, 0.48 * s, 0.055 * s, 0.115 * s, 0, 0, Math.PI * 2);
            ctx.fill();
        }
        drawCore(ctx, s, alpha, 0.085);
    } else if (family === 'turboprop') {
        traceSkylightJetStencil(ctx, s, { fw: 0.20, nose: -1.0, tail: 0.96, span: 1.04, straight: true });
        ctx.fill();
        // Twin forward turboprop nacelles + forward-facing edge-on propellers
        for (const sign of [-1, 1]) {
            ctx.beginPath();
            ctx.roundRect(sign * 0.48 * s - 0.055 * s, -0.14 * s, 0.11 * s, 0.30 * s, 0.05 * s);
            ctx.fill();
        }
        ctx.shadowBlur = 0;
        drawForwardProp(ctx, -0.48 * s, -0.16 * s, 0.23 * s, rgb, alpha, t * 14 + seed);
        drawForwardProp(ctx, 0.48 * s, -0.16 * s, 0.23 * s, rgb, alpha, -t * 14 + seed + 1.1);
        drawCore(ctx, s, alpha, 0.09);
    } else if (family === 'prop') {
        traceSkylightLightBody(ctx, s);
        ctx.fill();
        ctx.shadowBlur = 0;
        drawForwardProp(ctx, 0, -0.88 * s, 0.30 * s, rgb, alpha, t * 17 + seed);
        drawCore(ctx, s, alpha, 0.075);
    } else if (family === 'glider') {
        traceSkylightGliderBody(ctx, s);
        ctx.fill();
        drawCore(ctx, s, alpha, 0.07);
    } else if (family === 'heli') {
        traceSkylightHeliBody(ctx, s);
        ctx.fill();
        ctx.shadowBlur = 0;
        drawSideTailRotor(ctx, 0.075 * s, 1.13 * s, 0.18 * s, rgb, alpha, t * 19 + seed);
        drawHeliMainRotor(ctx, s, rgb, alpha, t * 6.0 + seed);
    } else {
        // Default airliner / regional jet (B737, A320, E175, A220) — exact cpaczek/skylight stencil!
        traceSkylightJetStencil(ctx, s, { fw: 0.20, nose: -1.06, tail: 0.98, span: 1.05, straight: false });
        addStencilNacellesAndFill(ctx, s, rgb, alpha, [0.46]);
        drawCore(ctx, s, alpha, 0.10);
    }
}

/**
 * Exact cpaczek/skylight jetBody() path: CW capsule fuselage + CCW swept wings & tailplane
 * produces the crisp X-ray wing-box negative-space rib seen in skylight.png!
 */
function traceSkylightJetStencil(ctx, s, o) {
    const sweep = o.straight ? 0.18 : 0.54;
    ctx.beginPath();
    ctx.roundRect((-o.fw * s) / 2, o.nose * s, o.fw * s, (o.tail - o.nose) * s, (o.fw * s) / 2);

    // Main wings
    ctx.moveTo(-0.09 * s, -0.02 * s);
    ctx.lineTo(-o.span * s, sweep * s);
    ctx.lineTo(-(o.span - 0.10) * s, (sweep + 0.06) * s);
    ctx.lineTo(-0.09 * s, 0.30 * s);
    ctx.lineTo(0.09 * s, 0.30 * s);
    ctx.lineTo((o.span - 0.10) * s, (sweep + 0.06) * s);
    ctx.lineTo(o.span * s, sweep * s);
    ctx.lineTo(0.09 * s, -0.02 * s);
    ctx.closePath();

    // Tailplane
    const ty = o.tail - 0.24;
    ctx.moveTo(-0.08 * s, ty * s);
    ctx.lineTo(-0.44 * s, (ty + 0.23) * s);
    ctx.lineTo(-0.37 * s, (ty + 0.27) * s);
    ctx.lineTo(-0.08 * s, (ty + 0.12) * s);
    ctx.lineTo(0.08 * s, (ty + 0.12) * s);
    ctx.lineTo(0.37 * s, (ty + 0.27) * s);
    ctx.lineTo(0.44 * s, (ty + 0.23) * s);
    ctx.lineTo(0.08 * s, ty * s);
    ctx.closePath();
}

function addStencilNacellesAndFill(ctx, s, rgb, alpha, xs) {
    for (const ex of xs) {
        for (const sign of [-1, 1]) {
            ctx.moveTo(sign * ex * s + 0.07 * s, 0.24 * s);
            ctx.ellipse(sign * ex * s, 0.24 * s, 0.07 * s, 0.13 * s, 0, 0, Math.PI * 2);
        }
    }
    ctx.fillStyle = rgbStr(rgb, Math.min(1, alpha * 1.08));
    ctx.fill();
}

function traceSkylightLightBody(ctx, s) {
    ctx.beginPath();
    ctx.roundRect(-0.11 * s, -0.85 * s, 0.22 * s, 1.70 * s, 0.11 * s);
    ctx.moveTo(-0.10 * s, -0.34 * s);
    ctx.lineTo(-1.0 * s, -0.18 * s);
    ctx.lineTo(-1.0 * s, -0.02 * s);
    ctx.lineTo(-0.10 * s, -0.08 * s);
    ctx.lineTo(0.10 * s, -0.08 * s);
    ctx.lineTo(1.0 * s, -0.02 * s);
    ctx.lineTo(1.0 * s, -0.18 * s);
    ctx.lineTo(0.10 * s, -0.34 * s);
    ctx.closePath();

    ctx.moveTo(-0.09 * s, 0.60 * s);
    ctx.lineTo(-0.42 * s, 0.78 * s);
    ctx.lineTo(-0.42 * s, 0.88 * s);
    ctx.lineTo(-0.09 * s, 0.74 * s);
    ctx.lineTo(0.09 * s, 0.74 * s);
    ctx.lineTo(0.42 * s, 0.88 * s);
    ctx.lineTo(0.42 * s, 0.78 * s);
    ctx.lineTo(0.09 * s, 0.60 * s);
    ctx.closePath();
}

function traceSkylightGliderBody(ctx, s) {
    ctx.beginPath();
    ctx.roundRect(-0.07 * s, -0.92 * s, 0.14 * s, 1.70 * s, 0.07 * s);
    ctx.moveTo(-0.06 * s, -0.18 * s);
    ctx.lineTo(-1.55 * s, -0.02 * s);
    ctx.lineTo(-1.55 * s, 0.05 * s);
    ctx.lineTo(-0.06 * s, 0.02 * s);
    ctx.lineTo(0.06 * s, 0.02 * s);
    ctx.lineTo(1.55 * s, 0.05 * s);
    ctx.lineTo(1.55 * s, -0.02 * s);
    ctx.lineTo(0.06 * s, -0.18 * s);
    ctx.closePath();

    ctx.moveTo(-0.06 * s, 0.66 * s);
    ctx.lineTo(-0.38 * s, 0.72 * s);
    ctx.lineTo(-0.38 * s, 0.80 * s);
    ctx.lineTo(-0.06 * s, 0.76 * s);
    ctx.lineTo(0.06 * s, 0.76 * s);
    ctx.lineTo(0.38 * s, 0.80 * s);
    ctx.lineTo(0.38 * s, 0.72 * s);
    ctx.lineTo(0.06 * s, 0.66 * s);
    ctx.closePath();
}

function traceSkylightHeliBody(ctx, s) {
    ctx.beginPath();
    ctx.ellipse(0, -0.15 * s, 0.34 * s, 0.55 * s, 0, 0, Math.PI * 2);
    ctx.moveTo(-0.065 * s, 0.30 * s);
    ctx.lineTo(0.065 * s, 0.30 * s);
    ctx.lineTo(0.045 * s, 1.12 * s);
    ctx.lineTo(-0.045 * s, 1.12 * s);
    ctx.closePath();
    ctx.moveTo(-0.045 * s, 1.00 * s);
    ctx.lineTo(-0.22 * s, 1.22 * s);
    ctx.lineTo(-0.045 * s, 1.22 * s);
    ctx.closePath();
}

function drawForwardProp(ctx, cx, noseY, propRadius, rgb, alpha, spinPhase) {
    ctx.save();
    ctx.translate(cx, noseY);
    const discY = -propRadius * 0.16;

    ctx.strokeStyle = rgbStr(rgb, 0.34 * alpha);
    ctx.lineWidth = Math.max(1.3, propRadius * 0.17);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-propRadius, discY);
    ctx.lineTo(propRadius, discY);
    ctx.stroke();

    const b1 = Math.sin(spinPhase) * propRadius;
    const b2 = Math.cos(spinPhase) * propRadius;
    ctx.strokeStyle = `rgba(255, 255, 255, ${0.82 * alpha})`;
    ctx.lineWidth = Math.max(1.1, propRadius * 0.12);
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

    const spW = Math.max(1.2, propRadius * 0.20);
    const spH = Math.max(1.7, propRadius * 0.32);
    ctx.fillStyle = `rgba(255, 255, 255, ${0.88 * alpha})`;
    ctx.beginPath();
    ctx.moveTo(0, discY - spH * 0.55);
    ctx.quadraticCurveTo(spW, discY + spH * 0.15, spW * 0.85, discY + spH * 0.5);
    ctx.lineTo(-spW * 0.85, discY + spH * 0.5);
    ctx.quadraticCurveTo(-spW, discY + spH * 0.15, 0, discY - spH * 0.55);
    ctx.closePath();
    ctx.fill();

    ctx.restore();
}

function drawSideTailRotor(ctx, cx, cy, r, rgb, alpha, spinPhase) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.strokeStyle = rgbStr(rgb, 0.36 * alpha);
    ctx.lineWidth = Math.max(1.2, r * 0.20);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(0, -r);
    ctx.lineTo(0, r);
    ctx.stroke();

    const sweep = Math.sin(spinPhase) * r;
    ctx.strokeStyle = `rgba(255, 255, 255, ${0.82 * alpha})`;
    ctx.lineWidth = Math.max(1.0, r * 0.14);
    ctx.beginPath();
    ctx.moveTo(0, -sweep);
    ctx.lineTo(0, sweep);
    ctx.stroke();
    ctx.restore();
}

function drawHeliMainRotor(ctx, s, rgb, alpha, spin) {
    const r = 1.15 * s;
    ctx.save();
    ctx.translate(0, -0.15 * s);
    ctx.rotate(spin);
    ctx.fillStyle = rgbStr(rgb, 0.08 * alpha);
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = rgbStr(rgb, 0.55 * alpha);
    ctx.lineWidth = Math.max(1.2, r * 0.06);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-r, 0);
    ctx.lineTo(r, 0);
    ctx.stroke();

    ctx.fillStyle = `rgba(255, 255, 255, ${0.85 * alpha})`;
    ctx.beginPath();
    ctx.arc(0, 0, s * 0.12, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
}

function drawCore(ctx, s, alpha, rFrac) {
    ctx.shadowBlur = 0;
    ctx.fillStyle = `rgba(255, 255, 255, ${0.75 * alpha})`;
    ctx.beginPath();
    ctx.arc(0, 0, s * rFrac, 0, Math.PI * 2);
    ctx.fill();
}
