/**
 * Verbatim Canvas 2D port of cpaczek/skylight's display renderer (MIT License, Copyright (c) 2026 cpaczek)
 * Adapted to consume Sky Projector's live /api/sky & /events telemetry stream directly in any browser.
 *
 * Includes Skylight's exact:
 *   - Pure #000000 ceiling field, 1-mile dotted range rings (#3A4256), N/E/S/W compass, true-scale airport runways
 *   - Past-time ground-space fix interpolation, real-fix polyline comet trails, and destination rays
 *   - Exact aircraftGlyph.ts silhouettes (jetBody, fillAndEngines, lightBody, gliderBody, heliBody, propDisc, mainRotor)
 *   - Exact Inter/system-ui typography with destination local time & miles-to-go
 */

import { classifyAirframe } from './aircraftFactory.js';
import { formatAircraftType, inferAirlineName } from './aircraftMeta.js';
import { BRIGHT_STARS, CONSTELLATION_LINES, raDecToAzElev } from './skyCatalog.js';

const DEG = Math.PI / 180;
const FT_TO_M = 0.3048;
const KT_TO_MS = 0.514444;
const MI_TO_M = 1609.344;
const RENDER_DELAY_MS = 2150;

const PLANET_COLORS = {
    Venus: '255,244,214',
    Jupiter: '245,226,184',
    Mars: '232,131,90',
    Saturn: '232,217,160',
    Mercury: '200,192,176',
};

const ALT_STOPS = [
    [0, [255, 138, 61]],
    [4000, [255, 198, 92]],
    [10000, [120, 224, 196]],
    [20000, [110, 178, 255]],
    [30000, [150, 150, 255]],
    [40000, [232, 236, 255]],
];

const GLYPH_SCALE = {
    prop: 0.62,
    glider: 0.58,
    turboprop: 0.86,
    bizjet: 0.90,
    narrowbody: 1.0,
    widebody: 1.3,
    heavy4: 1.46,
    heli: 0.82,
};

function clamp01(x) {
    return x < 0 ? 0 : x > 1 ? 1 : x;
}

function rgba(c, a) {
    return `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
}

function altRamp(alt) {
    if (alt <= ALT_STOPS[0][0]) return ALT_STOPS[0][1];
    for (let i = 1; i < ALT_STOPS.length; i++) {
        if (alt <= ALT_STOPS[i][0]) {
            const [a0, c0] = ALT_STOPS[i - 1];
            const [a1, c1] = ALT_STOPS[i];
            const f = (alt - a0) / (a1 - a0);
            return [
                c0[0] + (c1[0] - c0[0]) * f,
                c0[1] + (c1[1] - c0[1]) * f,
                c0[2] + (c1[2] - c0[2]) * f,
            ];
        }
    }
    return ALT_STOPS[ALT_STOPS.length - 1][1];
}

function hexSeed(hex = '') {
    let n = 0;
    for (let i = 0; i < hex.length; i++) n = (n * 31 + hex.charCodeAt(i)) % 360;
    return (n / 360) * Math.PI * 2;
}

function llToMeters(lat, lon, lat0, lon0) {
    return {
        east: (lon - lon0) * Math.cos(lat0 * DEG) * 111320,
        north: (lat - lat0) * 110540,
    };
}

function pxPerMeter(w, h, radiusMiles) {
    return Math.min(w, h) / 2 / (Math.max(0.5, radiusMiles) * MI_TO_M);
}

function project(m, o) {
    const t = (o.rotationDeg || 0) * DEG;
    const cos = Math.cos(t);
    const sin = Math.sin(t);
    let x = m.east * cos - m.north * sin;
    let y = m.east * sin + m.north * cos;
    if (o.mirrorX) x = -x;
    if (o.mirrorY) y = -y;
    return {
        x: o.screenW / 2 + x * o.pxPerM,
        y: o.screenH / 2 - y * o.pxPerM,
    };
}

function projectSkyPoint(azDeg, elevDeg, o, horizonRadiusM) {
    const e = Math.max(0, Math.min(90, elevDeg));
    const r = (1 - e / 90) * horizonRadiusM;
    const a = azDeg * DEG;
    return project({ east: Math.sin(a) * r, north: Math.cos(a) * r }, o);
}

function deadReckon(m, trackDeg, gsKt, dtSec) {
    if (trackDeg == null || gsKt == null || gsKt <= 0) return m;
    const dist = gsKt * KT_TO_MS * dtSec;
    const t = trackDeg * DEG;
    return {
        east: m.east + dist * Math.sin(t),
        north: m.north + dist * Math.cos(t),
    };
}

function localTimeAtLon(lon) {
    const now = new Date();
    const utcMin = now.getUTCHours() * 60 + now.getUTCMinutes();
    let m = Math.round(utcMin + Math.round(lon / 15) * 60) % 1440;
    if (m < 0) m += 1440;
    const hh = Math.floor(m / 60);
    const mm = Math.floor(m % 60);
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export class VerbatimSkylightRenderer {
    constructor(canvas, opts = {}) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: false });
        this.tracks = new Map();
        this.latestSnap = null;
        this._lastVpKey = '';
        this.w = 0;
        this.h = 0;
        this.dpr = 1;
        this.prevFrame = 0;
        this.frameT = 0;
        this.raf = 0;

        // Default to cpaczek/skylight's authentic ceiling parameters
        this.settings = {
            radiusMiles: opts.radiusMiles ?? 6.0,
            glyphSizePx: opts.glyphSizePx ?? 22,
            trailSeconds: opts.trailSeconds ?? 45,
            rotationDeg: opts.rotationDeg ?? 0,
            mirrorX: opts.mirrorX ?? true,
            mirrorY: opts.mirrorY ?? false,
            projectionMode: opts.projectionMode ?? 'map',
            rangeRings: opts.rangeRings ?? true,
            compass: opts.compass ?? true,
            showAirport: opts.showAirport ?? true,
            showDestArc: opts.showDestArc ?? true,
            showStars: opts.showStars ?? true,
            locationDisplay: opts.locationDisplay ?? 'iata', // 'iata' | 'name'
            brightness: opts.brightness ?? 1.0,
            followServerRadius: opts.followServerRadius ?? false,
        };

        this.resize();
    }

    setSettings(patch) {
        this.settings = { ...this.settings, ...patch };
    }

    resize() {
        this.dpr = Math.min(window.devicePixelRatio || 1, 2);
        this.w = this.canvas.clientWidth || window.innerWidth;
        this.h = this.canvas.clientHeight || window.innerHeight;
        this.canvas.width = Math.round(this.w * this.dpr);
        this.canvas.height = Math.round(this.h * this.dpr);
        this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    }

    start() {
        const loop = (now) => {
            this.raf = requestAnimationFrame(loop);
            this.draw(now);
        };
        this.raf = requestAnimationFrame(loop);
    }

    stop() {
        cancelAnimationFrame(this.raf);
    }

    ingestSnapshot(snap) {
        if (!snap) return;
        this.latestSnap = snap;
        const obs = snap.observer || {};
        const vp = snap.viewpoint || {};
        const vpKey = `${vp.mode || 'home'}:${Number(obs.lat || 0).toFixed(2)},${Number(obs.lon || 0).toFixed(2)}`;
        if (this._lastVpKey && this._lastVpKey !== vpKey) {
            this.tracks.clear();
        }
        this._lastVpKey = vpKey;

        if (this.settings.followServerRadius && snap.projector) {
            this.settings.radiusMiles = snap.projector.max_range_miles || 6;
            this.settings.rotationDeg = snap.projector.north_offset_deg || 0;
            this.settings.mirrorX = Boolean(snap.projector.mirror_x);
            this.settings.mirrorY = Boolean(snap.projector.mirror_y);
            this.settings.trailSeconds = snap.projector.trail_seconds ?? 45;
            this.settings.brightness = snap.projector.brightness ?? 1.0;
        }

        const nowMs = performance.now();
        for (const ac of snap.aircraft || []) {
            const posAgeMs = Math.max(0, Math.min(15000, (Number(ac.pos_age) || 0) * 1000));
            const fixT = nowMs - posAgeMs;
            const m = { east: ac.east_m, north: ac.north_m };
            const altFt = ac.altitude ?? 0;

            let tr = this.tracks.get(ac.hex);
            if (!tr) {
                tr = {
                    ac,
                    family: classifyAirframe(ac.aircraft_type, altFt, ac.speed, ac.category),
                    history: [{ t: fixT, m, altFt, track: ac.heading, gs: ac.speed }],
                    lastSeen: nowMs,
                    life: 0,
                    headingSmooth: null,
                };
                this.tracks.set(ac.hex, tr);
            } else {
                // Sticky merge enriched fields
                tr.ac = {
                    ...tr.ac,
                    ...ac,
                    aircraft_type: ac.aircraft_type || tr.ac.aircraft_type,
                    category: ac.category || tr.ac.category,
                    airline: ac.airline || tr.ac.airline,
                    origin_iata: ac.origin_iata || tr.ac.origin_iata,
                    origin_name: ac.origin_name || tr.ac.origin_name,
                    dest_iata: ac.dest_iata || tr.ac.dest_iata,
                    dest_name: ac.dest_name || tr.ac.dest_name,
                    dest_lat: ac.dest_lat ?? tr.ac.dest_lat,
                    dest_lon: ac.dest_lon ?? tr.ac.dest_lon,
                    dest_bearing: ac.dest_bearing ?? tr.ac.dest_bearing,
                    miles_to_go: ac.miles_to_go ?? tr.ac.miles_to_go,
                };
                if (tr.ac.aircraft_type || tr.ac.category) {
                    tr.family = classifyAirframe(tr.ac.aircraft_type, altFt, ac.speed, tr.ac.category);
                }
                tr.lastSeen = nowMs;
                const last = tr.history[tr.history.length - 1];
                if (
                    !last ||
                    Math.round(last.m.east) !== Math.round(m.east) ||
                    Math.round(last.m.north) !== Math.round(m.north) ||
                    Math.round(last.altFt) !== Math.round(altFt)
                ) {
                    tr.history.push({
                        t: Math.max(fixT, (last ? last.t + 50 : fixT)),
                        m,
                        altFt,
                        track: ac.heading,
                        gs: ac.speed,
                    });
                }
            }
        }
    }

    _sampleAt(tr, tt) {
        const h = tr.history;
        if (!h.length) return null;
        if (tt <= h[0].t) return { m: h[0].m, altFt: h[0].altFt };
        const lastS = h[h.length - 1];
        if (tt >= lastS.t) {
            const dt = Math.min((tt - lastS.t) / 1000, 8.0);
            const m = deadReckon(lastS.m, lastS.track, lastS.gs, dt);
            const vr = tr.ac.vert_rate || 0;
            return { m, altFt: lastS.altFt + (vr / 60) * dt };
        }
        for (let i = h.length - 1; i > 0; i--) {
            if (h[i - 1].t <= tt && tt <= h[i].t) {
                const a = h[i - 1];
                const b = h[i];
                const f = (tt - a.t) / Math.max(1, b.t - a.t);
                return {
                    m: {
                        east: a.m.east + (b.m.east - a.m.east) * f,
                        north: a.m.north + (b.m.north - a.m.north) * f,
                    },
                    altFt: a.altFt + (b.altFt - a.altFt) * f,
                };
            }
        }
        return { m: lastS.m, altFt: lastS.altFt };
    }

    _toPoint(sample, proj, hM, fallbackAz = 0) {
        if (this.settings.projectionMode === 'map') {
            return project(sample.m, proj);
        }
        const groundM = Math.hypot(sample.m.east, sample.m.north);
        const h = Math.max(0, sample.altFt) * FT_TO_M;
        const elev = groundM < 0.5 ? 89.5 : Math.atan2(h, groundM) * (180 / Math.PI);
        const az = groundM < 0.5 ? fallbackAz : ((Math.atan2(sample.m.east, sample.m.north) * (180 / Math.PI)) % 360 + 360) % 360;
        return projectSkyPoint(az, elev, proj, hM);
    }

    _screenHeading(tr, sample, proj, hM) {
        const track = tr.ac.heading ?? tr.history[tr.history.length - 1]?.track;
        if (sample && track != null) {
            const ahead = deadReckon(sample.m, track, 120, 1);
            const p0 = this._toPoint(sample, proj, hM, track);
            const p1 = this._toPoint({ m: ahead, altFt: sample.altFt }, proj, hM, track);
            return Math.atan2(p1.y - p0.y, p1.x - p0.x);
        }
        return -Math.PI / 2;
    }

    draw(now) {
        if ((this.canvas.clientWidth || window.innerWidth) !== this.w || (this.canvas.clientHeight || window.innerHeight) !== this.h) {
            this.resize();
        }
        const ctx = this.ctx;
        const frameDt = this.prevFrame ? Math.min(0.1, (now - this.prevFrame) / 1000) : 0.016;
        this.prevFrame = now;
        this.frameT = now / 1000;

        const cfg = this.settings;
        const b = cfg.brightness;

        // Pure black Skylight field
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, this.w, this.h);

        const radiusMi = Math.max(1.0, cfg.radiusMiles);
        const hM = radiusMi * MI_TO_M;
        const proj = {
            rotationDeg: cfg.rotationDeg,
            mirrorX: cfg.mirrorX,
            mirrorY: cfg.mirrorY,
            pxPerM: pxPerMeter(this.w, this.h, radiusMi),
            screenW: this.w,
            screenH: this.h,
        };

        if (cfg.showStars && this.latestSnap?.astronomy) {
            this._drawSky(this.latestSnap.astronomy, proj, hM, b);
        }
        this._drawOverlays(proj, hM, radiusMi, b);
        if (cfg.showAirport && this.latestSnap?.airport && this.latestSnap?.observer) {
            this._drawAirport(this.latestSnap.airport, this.latestSnap.observer, proj, hM, b);
        }

        const tt = now - RENDER_DELAY_MS;
        const visible = [];

        for (const [hex, tr] of this.tracks.entries()) {
            const stale = (now - tr.lastSeen) / 1000;
            if (stale > 20) {
                this.tracks.delete(hex);
                continue;
            }
            const keep = Math.max(cfg.trailSeconds, 6) * 1000 + 4000;
            while (tr.history.length > 2 && now - tr.history[0].t > keep) tr.history.shift();

            const target = stale > 10 ? 0 : 1;
            tr.life += (target - tr.life) * Math.min(1, frameDt * 3.5);

            const sample = this._sampleAt(tr, tt);
            if (!sample) continue;

            const rangeMi = Math.hypot(sample.m.east, sample.m.north) / MI_TO_M;
            if (rangeMi > radiusMi * 1.08) continue;

            const p = this._toPoint(sample, proj, hM, tr.ac.heading);
            const headingRaw = this._screenHeading(tr, sample, proj, hM);
            const prevH = tr.headingSmooth ?? headingRaw;
            const arc = ((headingRaw - prevH + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
            const heading = prevH + arc * Math.min(1, frameDt * 6);
            tr.headingSmooth = heading;

            const edgeFade = clamp01((radiusMi - rangeMi) / (radiusMi * 0.14));
            const alpha = clamp01(edgeFade) * tr.life * b;
            if (alpha < 0.02) continue;

            const emergency = ['7500', '7600', '7700'].includes(tr.ac.squawk);
            const color = emergency ? [255, 90, 71] : altRamp(sample.altFt);

            visible.push({ tr, sample, p, heading, rangeMi, alpha, color });
        }

        visible.sort((a, b2) => b2.rangeMi - a.rangeMi);

        if (cfg.showDestArc) {
            for (const v of visible) this._drawDestArc(proj, hM, v);
        }
        for (const v of visible) this._drawTrail(proj, hM, v, tt);
        for (const v of visible) this._drawGlyph(v);

        const byNear = [...visible].reverse();
        this._drawLabels(byNear);
    }

    _drawSky(astronomy, proj, hM, b) {
        const ctx = this.ctx;
        const lstDeg = astronomy.lst_deg ?? 0;
        const latDeg = astronomy.obs_lat ?? 37.3;
        const pts = new Map();

        for (const s of BRIGHT_STARS) {
            const { azDeg, elevDeg } = raDecToAzElev(s.ra, s.dec, lstDeg, latDeg);
            if (elevDeg < 1) continue;
            pts.set(s.id, { p: projectSkyPoint(azDeg, elevDeg, proj, hM), s });
        }

        ctx.save();
        ctx.strokeStyle = `rgba(150,170,220,${0.14 * b})`;
        ctx.lineWidth = 1;
        for (const [a, c] of CONSTELLATION_LINES) {
            const pa = pts.get(a);
            const pc = pts.get(c);
            if (pa && pc) {
                ctx.beginPath();
                ctx.moveTo(pa.p.x, pa.p.y);
                ctx.lineTo(pc.p.x, pc.p.y);
                ctx.stroke();
            }
        }
        ctx.restore();

        const skyLabels = [];
        for (const { p, s } of pts.values()) {
            const size = Math.max(0.6, 2.6 - s.mag * 0.7);
            const tw = 0.78 + 0.22 * Math.sin(this.frameT * 3 + s.ra);
            const a = clamp01((2.8 - s.mag) / 3) * b * tw;
            ctx.beginPath();
            ctx.arc(p.x, p.y, size, 0, Math.PI * 2);
            ctx.fillStyle = `rgba(214,224,255,${a})`;
            if (s.mag < 0.6) {
                ctx.shadowColor = `rgba(200,215,255,${a})`;
                ctx.shadowBlur = size * 3;
            }
            ctx.fill();
            ctx.shadowBlur = 0;
            if (s.mag < 0.35 && s.name) {
                skyLabels.push({ p, name: s.name, color: '#AEB6C6', size, alpha: 0.5 * b });
            }
        }

        if ((astronomy.moon_elevation_deg ?? -10) > -1) {
            const mp = projectSkyPoint(astronomy.moon_azimuth_deg, Math.max(0, astronomy.moon_elevation_deg), proj, hM);
            this._drawMoon(mp, astronomy.moon_illumination ?? 0.5, Boolean(astronomy.moon_waning), b);
        }

        for (const pl of astronomy.planets || []) {
            if (pl.elev < 1) continue;
            const p = projectSkyPoint(pl.az, pl.elev, proj, hM);
            const mag = pl.mag ?? 1;
            const size = Math.max(1.6, Math.min(4, 3 - mag * 0.5));
            const col = PLANET_COLORS[pl.name] || '230,224,205';
            ctx.beginPath();
            ctx.arc(p.x, p.y, size, 0, Math.PI * 2);
            ctx.fillStyle = `rgba(${col},${0.95 * b})`;
            if (mag < 0.5) {
                ctx.shadowColor = `rgba(${col},${b})`;
                ctx.shadowBlur = size * 2.5;
            }
            ctx.fill();
            ctx.shadowBlur = 0;
            skyLabels.push({ p, name: pl.name, color: `rgb(${col})`, size, alpha: 0.7 * b });
        }

        ctx.save();
        ctx.font = '300 10px Inter, system-ui, -apple-system, sans-serif';
        ctx.textBaseline = 'middle';
        for (const l of skyLabels) {
            ctx.globalAlpha = l.alpha;
            ctx.fillStyle = l.color;
            ctx.fillText(l.name, l.p.x + l.size + 5, l.p.y);
        }
        ctx.restore();
    }

    _drawMoon(p, illum, waning, b) {
        if (illum < 0.015) return;
        const ctx = this.ctx;
        const r = 8;
        ctx.save();
        const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r * 2.6);
        g.addColorStop(0, `rgba(220,228,245,${0.35 * b})`);
        g.addColorStop(1, 'rgba(220,228,245,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r * 2.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = `rgba(64,72,90,${0.55 * b})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.translate(p.x, p.y);
        ctx.scale(waning ? -1 : 1, 1);
        const rx = r * (1 - 2 * illum);
        ctx.beginPath();
        ctx.arc(0, 0, r, -Math.PI / 2, Math.PI / 2, false);
        ctx.ellipse(0, 0, Math.abs(rx), r, 0, Math.PI / 2, -Math.PI / 2, rx > 0);
        ctx.closePath();
        ctx.fillStyle = `rgba(232,238,250,${b})`;
        ctx.fill();
        ctx.restore();
    }

    _drawOverlays(proj, hM, radiusMi, b) {
        const ctx = this.ctx;
        const cx = this.w / 2;
        const cy = this.h / 2;

        if (this.settings.rangeRings) {
            ctx.save();
            const stepMi = radiusMi <= 10 ? 1 : (radiusMi <= 20 ? 2 : 5);
            for (let m = stepMi; m <= Math.floor(radiusMi); m += stepMi) {
                const r = m * MI_TO_M * proj.pxPerM;
                ctx.beginPath();
                ctx.arc(cx, cy, r, 0, Math.PI * 2);
                ctx.strokeStyle = rgba([58, 66, 86], 0.5 * b);
                ctx.lineWidth = 1;
                ctx.setLineDash([2, 7]);
                ctx.stroke();
            }
            ctx.setLineDash([]);
            ctx.beginPath();
            ctx.arc(cx, cy, 2, 0, Math.PI * 2);
            ctx.fillStyle = rgba([58, 66, 86], 0.7 * b);
            ctx.fill();
            ctx.restore();
        }

        if (this.settings.compass) {
            ctx.save();
            ctx.font = '300 12px Inter, system-ui, -apple-system, sans-serif';
            ctx.fillStyle = rgba([174, 182, 198], 0.32 * b);
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            const edgeProj = { ...proj, pxPerM: ((Math.min(this.w, this.h) / 2) * 0.965) / 1e6 };
            for (const [label, deg] of [['N', 0], ['E', 90], ['S', 180], ['W', 270]]) {
                const p = project(
                    { east: Math.sin(deg * DEG) * 1e6, north: Math.cos(deg * DEG) * 1e6 },
                    edgeProj
                );
                ctx.fillText(label, p.x, p.y);
            }
            ctx.restore();
        }
    }

    _drawAirport(ap, obs, proj, hM, b) {
        const ctx = this.ctx;
        const rwyRgb = [150, 180, 220];
        let cx = 0;
        let cy = 0;
        let n = 0;

        for (const r of ap.runways || []) {
            const mA = llToMeters(r.le[0], r.le[1], obs.lat, obs.lon);
            const mB = llToMeters(r.he[0], r.he[1], obs.lat, obs.lon);
            const a = this._toPoint({ m: mA, altFt: 0 }, proj, hM);
            const bPt = this._toPoint({ m: mB, altFt: 0 }, proj, hM);
            const wpx = Math.max(2.5, (r.widthFt || 150) * FT_TO_M * proj.pxPerM * 1.4);

            ctx.save();
            ctx.lineCap = 'butt';
            ctx.strokeStyle = rgba(rwyRgb, 0.16 * b);
            ctx.lineWidth = wpx;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(bPt.x, bPt.y);
            ctx.stroke();

            ctx.strokeStyle = rgba([210, 226, 255], 0.22 * b);
            ctx.lineWidth = 1;
            ctx.setLineDash([6, 6]);
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(bPt.x, bPt.y);
            ctx.stroke();
            ctx.restore();

            cx += (a.x + bPt.x) / 2;
            cy += (a.y + bPt.y) / 2;
            n++;
        }

        if (n > 0) {
            cx /= n;
            cy /= n;
            ctx.save();
            ctx.font = '300 13px Inter, system-ui, -apple-system, sans-serif';
            ctx.fillStyle = rgba(rwyRgb, 0.5 * b);
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            try {
                ctx.letterSpacing = '4px';
            } catch {
                // ignore
            }
            ctx.fillText(ap.name, cx, cy);
            try {
                ctx.letterSpacing = '0px';
            } catch {
                // ignore
            }
            ctx.restore();
        }
    }

    _drawDestArc(proj, hM, v) {
        const destAz = v.tr.ac.dest_bearing;
        if (destAz == null) return;
        const curHdg = v.tr.ac.heading;
        if (curHdg != null) {
            const diff = Math.abs((((curHdg - destAz) % 360) + 540) % 360 - 180);
            if (diff > 78) return;
        }
        const ctx = this.ctx;
        const brg = destAz * DEG;
        const ahead = project(
            {
                east: v.sample.m.east + Math.sin(brg) * hM * 0.5,
                north: v.sample.m.north + Math.cos(brg) * hM * 0.5,
            },
            proj
        );
        const dx = ahead.x - v.p.x;
        const dy = ahead.y - v.p.y;
        const len = Math.hypot(dx, dy) || 1;
        const L = Math.min(this.w, this.h) * 0.24;
        const steps = 10;
        const pts = [v.p];
        for (let i = 1; i <= steps; i++) {
            const f = i / steps;
            pts.push({ x: v.p.x + (dx / len) * L * f, y: v.p.y + (dy / len) * L * f });
        }

        ctx.save();
        ctx.lineCap = 'round';
        for (let i = 1; i < pts.length; i++) {
            const f = i / (pts.length - 1);
            ctx.strokeStyle = rgba(v.color, (0.34 - f * 0.28) * v.alpha);
            ctx.lineWidth = 1.4 - f * 0.5;
            ctx.setLineDash(f > 0.6 ? [2, 5] : []);
            ctx.beginPath();
            ctx.moveTo(pts[i - 1].x, pts[i - 1].y);
            ctx.lineTo(pts[i].x, pts[i].y);
            ctx.stroke();
        }
        ctx.restore();
    }

    _drawTrail(proj, hM, v, tt) {
        if (this.settings.trailSeconds <= 0) return;
        const ctx = this.ctx;
        const h = v.tr.history;
        if (h.length < 1) return;
        const windowMs = this.settings.trailSeconds * 1000;
        const pts = [];

        if (h[0].t <= tt - windowMs) {
            const tailS = this._sampleAt(v.tr, tt - windowMs);
            if (tailS) pts.push({ p: this._toPoint(tailS, proj, hM, v.tr.ac.heading), age: 1 });
        }
        for (const s of h) {
            if (s.t <= tt - windowMs || s.t >= tt) continue;
            pts.push({
                p: this._toPoint({ m: s.m, altFt: s.altFt }, proj, hM, v.tr.ac.heading),
                age: (tt - s.t) / windowMs,
            });
        }
        pts.push({ p: v.p, age: 0 });
        if (pts.length < 2) return;

        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        for (let i = 1; i < pts.length; i++) {
            const a = pts[i - 1];
            const b = pts[i];
            const f = 1 - b.age;
            ctx.strokeStyle = rgba(v.color, 0.55 * f * v.alpha);
            ctx.lineWidth = 0.7 + 2.2 * f * (this.settings.glyphSizePx / 14);
            ctx.beginPath();
            ctx.moveTo(a.p.x, a.p.y);
            ctx.lineTo(b.p.x, b.p.y);
            ctx.stroke();
        }
        ctx.restore();
    }

    _drawGlyph(v) {
        const ctx = this.ctx;
        const kind = v.tr.family;
        const s = this.settings.glyphSizePx * (GLYPH_SCALE[kind] || 1.0);
        const color = v.color;
        const alpha = v.alpha;
        const t = this.frameT;
        const seed = hexSeed(v.tr.ac.hex);

        ctx.save();
        ctx.translate(v.p.x, v.p.y);
        ctx.rotate(v.heading + Math.PI / 2);

        const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, s * 1.7);
        halo.addColorStop(0, rgba(color, 0.16 * alpha));
        halo.addColorStop(1, rgba(color, 0));
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(0, 0, s * 1.7, 0, Math.PI * 2);
        ctx.fill();

        // Verbatim cpaczek/skylight aircraftGlyph.ts drawAircraftGlyph()
        ctx.shadowColor = rgba(color, 0.85 * alpha);
        ctx.shadowBlur = s * 0.7;
        ctx.fillStyle = rgba(color, Math.min(1, alpha * 1.08));

        if (kind === 'widebody') {
            this._jetBody(s, { fw: 0.22, nose: -1.16, tail: 1.06, span: 1.16, straight: false });
            this._fillAndEngines(s, color, alpha, [0.42, 0.66]);
            this._core(s, alpha, 0.1);
        } else if (kind === 'heavy4') {
            this._jetBody(s, { fw: 0.22, nose: -1.2, tail: 1.08, span: 1.2, straight: false });
            this._fillAndEngines(s, color, alpha, [0.34 * 0.95, 0.55 * 0.95, 0.74 * 0.95, 0.95 * 0.95]);
            this._core(s, alpha, 0.1);
        } else if (kind === 'turboprop') {
            this._jetBody(s, { fw: 0.2, nose: -1.0, tail: 0.96, span: 1.04, straight: true });
            ctx.fill();
            ctx.shadowBlur = 0;
            this._propDisc(-0.5 * s, 0.18 * s, 0.26 * s, color, alpha, t * 9 + seed, true, 4);
            this._propDisc(0.5 * s, 0.18 * s, 0.26 * s, color, alpha, -t * 9 + seed, true, 4);
            this._core(s, alpha, 0.09);
        } else if (kind === 'prop') {
            this._lightBody(s);
            ctx.fill();
            ctx.shadowBlur = 0;
            this._propDisc(0, -0.95 * s, 0.34 * s, color, alpha, t * 11 + seed, true, 4);
        } else if (kind === 'glider') {
            this._gliderBody(s);
            ctx.fill();
            ctx.shadowBlur = 0;
            this._core(s, alpha, 0.07);
        } else if (kind === 'heli') {
            this._heliBody(s);
            ctx.fill();
            ctx.shadowBlur = 0;
            this._propDisc(0.04 * s, 1.18 * s, 0.22 * s, color, alpha, t * 16 + seed, false, 2);
            this._mainRotor(s, color, alpha, t * 6 + seed);
        } else {
            this._jetBody(s, { fw: 0.2, nose: -1.06, tail: 0.98, span: 1.05, straight: false });
            this._fillAndEngines(s, color, alpha, [0.46]);
            this._core(s, alpha, 0.1);
        }

        ctx.restore();
    }

    _jetBody(s, o) {
        const ctx = this.ctx;
        const sweep = o.straight ? 0.18 : 0.54;
        ctx.beginPath();
        ctx.roundRect((-o.fw * s) / 2, o.nose * s, o.fw * s, (o.tail - o.nose) * s, (o.fw * s) / 2);
        ctx.moveTo(-0.09 * s, -0.02 * s);
        ctx.lineTo(-o.span * s, sweep * s);
        ctx.lineTo(-(o.span - 0.1) * s, (sweep + 0.06) * s);
        ctx.lineTo(-0.09 * s, 0.3 * s);
        ctx.lineTo(0.09 * s, 0.3 * s);
        ctx.lineTo((o.span - 0.1) * s, (sweep + 0.06) * s);
        ctx.lineTo(o.span * s, sweep * s);
        ctx.lineTo(0.09 * s, -0.02 * s);
        ctx.closePath();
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

    _fillAndEngines(s, color, alpha, xs) {
        const ctx = this.ctx;
        for (const ex of xs) {
            for (const sign of [-1, 1]) {
                ctx.moveTo(sign * ex * s + 0.07 * s, 0.24 * s);
                ctx.ellipse(sign * ex * s, 0.24 * s, 0.07 * s, 0.13 * s, 0, 0, Math.PI * 2);
            }
        }
        ctx.fillStyle = rgba(color, Math.min(1, alpha * 1.08));
        ctx.fill();
    }

    _lightBody(s) {
        const ctx = this.ctx;
        ctx.beginPath();
        ctx.roundRect(-0.11 * s, -0.85 * s, 0.22 * s, 1.7 * s, 0.11 * s);
        ctx.moveTo(-0.1 * s, -0.34 * s);
        ctx.lineTo(-1.0 * s, -0.18 * s);
        ctx.lineTo(-1.0 * s, -0.02 * s);
        ctx.lineTo(-0.1 * s, -0.08 * s);
        ctx.lineTo(0.1 * s, -0.08 * s);
        ctx.lineTo(1.0 * s, -0.02 * s);
        ctx.lineTo(1.0 * s, -0.18 * s);
        ctx.lineTo(0.1 * s, -0.34 * s);
        ctx.closePath();
        ctx.moveTo(-0.09 * s, 0.6 * s);
        ctx.lineTo(-0.42 * s, 0.78 * s);
        ctx.lineTo(-0.42 * s, 0.88 * s);
        ctx.lineTo(-0.09 * s, 0.74 * s);
        ctx.lineTo(0.09 * s, 0.74 * s);
        ctx.lineTo(0.42 * s, 0.88 * s);
        ctx.lineTo(0.42 * s, 0.78 * s);
        ctx.lineTo(0.09 * s, 0.6 * s);
        ctx.closePath();
    }

    _gliderBody(s) {
        const ctx = this.ctx;
        ctx.beginPath();
        ctx.roundRect(-0.07 * s, -0.92 * s, 0.14 * s, 1.7 * s, 0.07 * s);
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
        ctx.lineTo(-0.38 * s, 0.8 * s);
        ctx.lineTo(-0.06 * s, 0.76 * s);
        ctx.lineTo(0.06 * s, 0.76 * s);
        ctx.lineTo(0.38 * s, 0.8 * s);
        ctx.lineTo(0.38 * s, 0.72 * s);
        ctx.lineTo(0.06 * s, 0.66 * s);
        ctx.closePath();
    }

    _heliBody(s) {
        const ctx = this.ctx;
        ctx.beginPath();
        ctx.ellipse(0, -0.15 * s, 0.34 * s, 0.55 * s, 0, 0, Math.PI * 2);
        ctx.moveTo(-0.07 * s, 0.3 * s);
        ctx.lineTo(-0.05 * s, 1.12 * s);
        ctx.lineTo(0.05 * s, 1.12 * s);
        ctx.lineTo(0.07 * s, 0.3 * s);
        ctx.closePath();
        ctx.moveTo(-0.05 * s, 1.0 * s);
        ctx.lineTo(-0.22 * s, 1.22 * s);
        ctx.lineTo(-0.05 * s, 1.22 * s);
        ctx.closePath();
    }

    _propDisc(cx, cy, r, color, alpha, spin, hub = true, blades = 4) {
        const ctx = this.ctx;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(spin);
        ctx.fillStyle = rgba(color, 0.14 * alpha);
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = rgba(color, 0.7 * alpha);
        ctx.lineWidth = Math.max(1, r * 0.16);
        ctx.lineCap = 'round';
        for (let i = 0; i < blades; i++) {
            const a = (i / blades) * Math.PI * 2;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
            ctx.stroke();
        }
        if (hub) {
            ctx.fillStyle = rgba([255, 255, 255], 0.7 * alpha);
            ctx.beginPath();
            ctx.arc(0, 0, r * 0.12, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.restore();
    }

    _mainRotor(s, color, alpha, spin) {
        const ctx = this.ctx;
        const r = 1.15 * s;
        ctx.save();
        ctx.translate(0, -0.15 * s);
        ctx.rotate(spin);
        ctx.fillStyle = rgba(color, 0.08 * alpha);
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = rgba(color, 0.55 * alpha);
        ctx.lineWidth = Math.max(1.2, r * 0.06);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(-r, 0);
        ctx.lineTo(r, 0);
        ctx.stroke();
        ctx.fillStyle = rgba([255, 255, 255], 0.85 * alpha);
        ctx.beginPath();
        ctx.arc(0, 0, s * 0.12, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
    }

    _core(s, alpha, r) {
        const ctx = this.ctx;
        ctx.shadowBlur = 0;
        ctx.fillStyle = rgba([255, 255, 255], 0.75 * alpha);
        ctx.beginPath();
        ctx.arc(0, 0, s * r, 0, Math.PI * 2);
        ctx.fill();
    }

    _labelLines(ac, altFt) {
        const lines = [];
        lines.push({ text: ac.callsign || ac.hex, kind: 'title' });

        const sub = [];
        const typeStr = formatAircraftType(ac.aircraft_type);
        if (typeStr) sub.push(typeStr);
        const aRound = Math.round(altFt);
        sub.push(aRound >= 18000 ? `FL${Math.round(aRound / 100)}` : `${aRound.toLocaleString()} ft`);
        if (ac.speed) sub.push(`${Math.round(ac.speed)} kt`);
        if (sub.length) lines.push({ text: sub.join('   '), kind: 'sub' });

        if (ac.origin_iata && ac.dest_iata) {
            const destLabel = ac.dest_name ? `${ac.origin_iata} → ${ac.dest_iata}  ${ac.dest_name}` : `${ac.origin_iata} → ${ac.dest_iata}`;
            lines.push({ text: destLabel, kind: 'sub' });
            const bits = [];
            if (ac.dest_lon != null) bits.push(`${localTimeAtLon(ac.dest_lon)} local`);
            if (ac.miles_to_go > 1) bits.push(`${ac.miles_to_go.toLocaleString()} mi to go`);
            if (bits.length) lines.push({ text: bits.join('   ·   '), kind: 'sub' });
        } else {
            const airline = inferAirlineName(ac.callsign, ac.airline);
            if (airline) lines.push({ text: airline, kind: 'sub' });
        }
        return lines;
    }

    _drawLabels(nearestFirst) {
        const ctx = this.ctx;
        const placed = [];
        const limit = Math.min(nearestFirst.length, 10);
        const lh = 16;

        const collides = (b) => placed.some((p) => (
            b.x - 3 < p.x + p.w && b.x + b.w + 3 > p.x && b.y - 3 < p.y + p.h && b.y + b.h + 3 > p.y
        ));
        const onScreen = (b) => b.x >= 6 && b.x + b.w <= this.w - 6 && b.y >= 6 && b.y + b.h <= this.h - 6;

        for (let i = 0; i < limit; i++) {
            const v = nearestFirst[i];
            const prom = 1 - i / Math.max(1, nearestFirst.length);
            const a = v.alpha * (0.7 + 0.3 * prom);
            if (a < 0.04) continue;

            const lines = this._labelLines(v.tr.ac, v.sample.altFt);
            let w = 0;
            for (const ln of lines) {
                ctx.font = ln.kind === 'title'
                    ? '500 14px Inter, system-ui, -apple-system, sans-serif'
                    : '400 11px Inter, system-ui, -apple-system, sans-serif';
                w = Math.max(w, ctx.measureText(ln.text).width + (ln.kind === 'title' ? 14 : 4));
            }
            const h = lines.length * lh + 4;
            const gap = this.settings.glyphSizePx * 0.7 + 9;

            const candidates = [
                { x: v.p.x + gap, y: v.p.y - gap - h },
                { x: v.p.x + gap, y: v.p.y + gap },
                { x: v.p.x - gap - w, y: v.p.y - gap - h },
                { x: v.p.x - gap - w, y: v.p.y + gap },
            ];
            let box = null;
            for (const c of candidates) {
                const b = { x: c.x, y: c.y, w, h };
                if (onScreen(b) && !collides(b)) {
                    box = b;
                    break;
                }
            }
            if (!box) {
                let b = { x: v.p.x + gap, y: v.p.y - gap - h, w, h };
                for (let k = 0; k < 9 && (collides(b) || !onScreen(b)); k++) {
                    b = { ...b, y: b.y + lh + 2 };
                }
                box = b;
            }
            box.x = Math.max(6, Math.min(box.x, this.w - 6 - w));
            box.y = Math.max(6, Math.min(box.y, this.h - 6 - h));
            placed.push(box);

            const anchorX = box.x + w / 2 < v.p.x ? box.x + w : box.x;
            const anchorY = Math.max(box.y, Math.min(v.p.y, box.y + h));

            ctx.save();
            ctx.strokeStyle = rgba([174, 182, 198], 0.24 * a);
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(v.p.x, v.p.y);
            ctx.lineTo(anchorX, anchorY);
            ctx.stroke();

            ctx.textAlign = 'left';
            ctx.textBaseline = 'top';
            ctx.shadowColor = 'rgba(0,0,0,0.9)';
            ctx.shadowBlur = 6;
            ctx.strokeStyle = `rgba(0,0,0,${a})`;
            ctx.lineWidth = 3;
            ctx.lineJoin = 'round';

            let y = box.y;
            let lastKind = '';
            for (const ln of lines) {
                if (ln.kind === 'title') {
                    ctx.font = '500 14px Inter, system-ui, -apple-system, sans-serif';
                    ctx.fillStyle = rgba([245, 247, 255], a);
                    try { ctx.letterSpacing = '1.5px'; } catch { /* noop */ }
                } else {
                    ctx.font = '400 11px Inter, system-ui, -apple-system, sans-serif';
                    ctx.fillStyle = rgba([174, 182, 198], 0.82 * a);
                    try { ctx.letterSpacing = '0.5px'; } catch { /* noop */ }
                }
                if (lastKind) y += lastKind === 'title' ? lh + 2 : lh;
                ctx.strokeText(ln.text, box.x, y);
                ctx.fillText(ln.text, box.x, y);
                lastKind = ln.kind;
            }
            try { ctx.letterSpacing = '0px'; } catch { /* noop */ }
            ctx.restore();
        }
    }
}
