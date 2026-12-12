import * as THREE from '../vendor/three.module.min.js';
import { SkyDomeSystem } from './skyDome.js';
import {
    BRIGHT_STARS,
    CONSTELLATION_LINES,
    computeSlantScale,
    projectAircraftSample,
    projectSkyAzElev,
    raDecToAzElev,
} from './skyCatalog.js';
import { altitudeToRgb, drawPlanformAircraft, rgbStr } from './planformCraft.js';

const KNOTS_TO_MPS = 0.514444;
const FPM_TO_MPS = 0.00508;
// Render slightly in the past so we interpolate smoothly between real known ADS-B fixes (zero snaps!)
const RENDER_DELAY_SEC = 1.85;
const MAX_HISTORY_SEC = 180.0;

const PLANET_TINTS = {
    Venus: '255,244,214',
    Jupiter: '245,226,184',
    Mars: '234,134,92',
    Saturn: '234,218,162',
    Mercury: '204,196,180',
};

function lerpAngleDeg(a, b, t) {
    const diff = ((b - a + 540) % 360) - 180;
    return ((a + diff * t) % 360 + 360) % 360;
}

function lerpAngleRad(a, b, t) {
    let diff = b - a;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    return a + diff * t;
}

// Deterministic faint background star catalog (J2000 RA/Dec) for subtle depth between constellations
const FAINT_STARS = (() => {
    let seed = 918273;
    const rand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 4294967296;
    };
    const arr = [];
    for (let i = 0; i < 360; i++) {
        const ra = rand() * 360;
        const dec = Math.asin(2 * rand() - 1) * (180 / Math.PI);
        const mag = 2.6 + Math.pow(rand(), 1.6) * 2.2;
        arr.push({ ra, dec, mag, phase: rand() * Math.PI * 2 });
    }
    return arr;
})();

class CeilingProjectorApp {
    constructor() {
        this.stageEl = document.getElementById('stage');
        this.glCanvas = document.getElementById('gl-canvas');
        this.skyCanvas = document.getElementById('sky-canvas');
        this.ctx = this.skyCanvas.getContext('2d');
        this.vignetteEl = document.getElementById('vignette-mask');
        this.toastEl = document.getElementById('toast');
        this.addressBarEl = document.getElementById('address-bar');
        this.addressFormEl = document.getElementById('address-form');
        this.addressInputEl = document.getElementById('address-input');
        this.addressHomeBtn = document.getElementById('address-home-btn');
        this._lastViewpointKey = '';

        // Background WebGL renderer for Full Photorealistic Atmospheric Sky & Volumetric Clouds
        this.renderer = new THREE.WebGLRenderer({
            canvas: this.glCanvas,
            antialias: true,
            alpha: false,
            powerPreference: 'high-performance',
        });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 1.05;
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        this.renderer.setClearColor(0x000000, 1);

        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(96, window.innerWidth / Math.max(1, window.innerHeight), 10, 40000);
        this.camera.position.set(0, 0, 0);
        this.camera.up.set(0, 0, -1);
        this.camera.lookAt(0, 1000, 0);
        this.skyDome = new SkyDomeSystem(this.scene);
        // Hide WebGL point stars since High-DPI 2D sky canvas draws true J2000 stars, constellations & planets!
        this.skyDome.stars.visible = false;

        this.tracks = new Map();
        this.latestSky = null;
        this.projectorCfg = {
            visual_style: 'skylight',
            projection_mode: 'sky',
            sky_mode: 'true_black',
            labels: 'detailed',
            north_offset_deg: 0,
            fov_deg: 96,
            max_range_miles: 25,
            scale_boost: 1.0,
            trail_seconds: 45,
            show_constellations: true,
            show_dest_arc: true,
            show_spotlight: true,
            mirror_x: false,
            mirror_y: false,
            keystone_x: 0,
            keystone_y: 0,
            edge_feather: 0.12,
            contrails: true,
            contrail_min_alt_ft: 24000,
            show_stars_in_black_mode: true,
            calibration_grid: false,
            brightness: 1.0,
        };

        this.w = window.innerWidth;
        this.h = window.innerHeight;
        this.dpr = 1;
        this._prevTimeMs = performance.now();
        this._elapsed = 0;
        this._toastTimer = null;
        this._cursorTimer = null;

        this._bindEvents();
        this._handleResize();
        this._connectStream();
        requestAnimationFrame((ts) => this._animate(ts));
    }

    _bindEvents() {
        window.addEventListener('resize', () => this._handleResize());

        const wakeCursor = () => {
            document.body.classList.remove('cursor-hidden');
            clearTimeout(this._cursorTimer);
            this._cursorTimer = setTimeout(() => document.body.classList.add('cursor-hidden'), 2500);
        };
        window.addEventListener('mousemove', wakeCursor, { passive: true });
        wakeCursor();

        window.addEventListener('dblclick', () => this._toggleFullscreen());

        if (this.addressFormEl) {
            this.addressFormEl.addEventListener('submit', async (ev) => {
                ev.preventDefault();
                const q = this.addressInputEl.value.trim();
                if (!q) return;
                this._showToast(`Locating ${q}...`, 3000);
                this._setAddressBarVisible(false);
                try {
                    const res = await fetch('/api/viewpoint', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ mode: 'address', address: q }),
                    });
                    const data = await res.json();
                    if (!data.ok) this._showToast(data.error || 'Address not found', 3500);
                } catch {
                    this._showToast('Address lookup failed', 3000);
                }
            });
        }
        if (this.addressHomeBtn) {
            this.addressHomeBtn.addEventListener('click', async () => {
                this._setAddressBarVisible(false);
                await fetch('/api/viewpoint', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ mode: 'home' }),
                }).catch(() => {});
            });
        }

        window.addEventListener('keydown', (e) => {
            if (document.activeElement === this.addressInputEl) {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    this._setAddressBarVisible(false);
                }
                return;
            }
            const k = e.key.toLowerCase();
            if (k === 'a') {
                e.preventDefault();
                this._setAddressBarVisible(!this.addressBarEl?.classList.contains('visible'));
            } else if (k === 'escape' && this.addressBarEl?.classList.contains('visible')) {
                this._setAddressBarVisible(false);
            } else if (k === 'f') {
                this._toggleFullscreen();
            } else if (k === 'v') {
                const next = this.projectorCfg.visual_style === 'skylight' ? 'photoreal' : 'skylight';
                this._pushProjectorPatch(
                    { visual_style: next },
                    next === 'skylight' ? 'Style: Skylight Luminous' : 'Style: Photorealistic Airframe'
                );
            } else if (k === 'p') {
                const next = this.projectorCfg.projection_mode === 'map' ? 'sky' : 'map';
                this._pushProjectorPatch(
                    { projection_mode: next },
                    next === 'sky' ? 'Projection: Look-Up Sky Dome' : 'Projection: Top-Down Radar Map'
                );
            } else if (k === 'b') {
                const next = this.projectorCfg.sky_mode === 'full_sky' ? 'true_black' : 'full_sky';
                this._pushProjectorPatch(
                    { sky_mode: next },
                    next === 'true_black' ? 'True-Black Ceiling Mode' : 'Atmospheric Sky & Clouds'
                );
            } else if (k === 'l') {
                const order = ['off', 'subtle', 'detailed'];
                const next = order[(order.indexOf(this.projectorCfg.labels) + 1) % order.length];
                this._pushProjectorPatch({ labels: next }, `Labels: ${next.toUpperCase()}`);
            } else if (k === 'c') {
                const next = !this.projectorCfg.calibration_grid;
                this._pushProjectorPatch({ calibration_grid: next }, next ? 'Compass & Rings ON' : 'Compass & Rings OFF');
            } else if (k === 't') {
                const order = ['live', 'day', 'sunset', 'twilight', 'night'];
                const cur = this.projectorCfg.time_override || 'live';
                const next = order[(order.indexOf(cur) + 1) % order.length];
                this._pushProjectorPatch({ time_override: next }, `Sky Time: ${next.toUpperCase()}`);
            } else if (k === '[' || k === ']') {
                const delta = k === '[' ? -5 : 5;
                const next = (this.projectorCfg.north_offset_deg + delta + 360) % 360;
                this._pushProjectorPatch({ north_offset_deg: next }, `North Offset: ${next.toFixed(0)}°`);
            } else if (k === 'h') {
                this._showToast(
                    `${window.location.origin}/control · Keys: V Style · P Dome/Map · B Black/Sky · L Labels · A Address · C Grid · F Full`,
                    5200
                );
            }
        });
    }

    _setAddressBarVisible(visible) {
        if (!this.addressBarEl) return;
        this.addressBarEl.classList.toggle('visible', visible);
        if (visible) {
            document.body.classList.remove('cursor-hidden');
            setTimeout(() => {
                this.addressInputEl?.focus();
                this.addressInputEl?.select();
            }, 30);
        } else {
            this.addressInputEl?.blur();
        }
    }

    _toggleFullscreen() {
        if (!document.fullscreenElement) {
            document.documentElement.requestFullscreen?.().catch(() => {});
        } else {
            document.exitFullscreen?.().catch(() => {});
        }
    }

    _showToast(msg, durationMs = 2400) {
        this.toastEl.textContent = msg;
        this.toastEl.classList.add('visible');
        clearTimeout(this._toastTimer);
        this._toastTimer = setTimeout(() => this.toastEl.classList.remove('visible'), durationMs);
    }

    async _pushProjectorPatch(patch, toastMsg) {
        this.projectorCfg = { ...this.projectorCfg, ...patch };
        this._applyOpticalTransforms();
        if (toastMsg) this._showToast(toastMsg);
        try {
            await fetch('/api/config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ projector: patch }),
            });
        } catch {
            // keep local state
        }
    }

    _handleResize() {
        this.w = window.innerWidth;
        this.h = window.innerHeight;
        this.dpr = Math.min(window.devicePixelRatio || 1, 2);

        this.renderer.setSize(this.w, this.h, false);
        this.camera.aspect = this.w / Math.max(this.h, 1);
        this.camera.updateProjectionMatrix();

        this.skyCanvas.width = Math.round(this.w * this.dpr);
        this.skyCanvas.height = Math.round(this.h * this.dpr);
        this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    }

    _connectStream() {
        fetch('/api/sky')
            .then((r) => r.json())
            .then((data) => this._onSkySnapshot(data))
            .catch(() => {});

        const openSse = () => {
            const es = new EventSource('/events');
            es.addEventListener('sky', (ev) => {
                try {
                    this._onSkySnapshot(JSON.parse(ev.data));
                } catch {
                    // ignore malformed
                }
            });
            es.onerror = () => {
                es.close();
                setTimeout(openSse, 3000);
            };
        };
        openSse();
    }

    _onSkySnapshot(snap) {
        this.latestSky = snap;
        if (snap.projector) {
            // Migrate legacy 3D scale_boost (~6.5) smoothly into normalized glyph scale if user hasn't tuned it
            const nextCfg = { ...this.projectorCfg, ...snap.projector };
            this.projectorCfg = nextCfg;
            this._applyOpticalTransforms();
        }

        const obs = snap.observer || {};
        const vp = snap.viewpoint || {};
        const vpKey = `${vp.mode || 'home'}:${Number(obs.lat || 0).toFixed(2)},${Number(obs.lon || 0).toFixed(2)}`;
        if (this._lastViewpointKey && this._lastViewpointKey !== vpKey) {
            this.tracks.clear();
            const label = vp.mode === 'address' ? (vp.label || vp.address || obs.name) : `${obs.name || 'Home'} Sky`;
            const cloudPct = Math.round((snap.weather?.cloud_cover ?? 0) * 100);
            this._showToast(`Sky View: ${label} · ${(snap.astronomy?.sky_phase || '').toUpperCase()} · ${cloudPct}% clouds`, 3600);
        }
        this._lastViewpointKey = vpKey;

        const nowSec = performance.now() * 0.001;
        const seenHex = new Set();

        for (const ac of snap.aircraft || []) {
            const hex = ac.hex;
            seenHex.add(hex);

            const speedMps = (ac.speed || 220) * KNOTS_TO_MPS;
            const hdgRad = (ac.heading || 0) * (Math.PI / 180);
            const vx = Math.sin(hdgRad) * speedMps;
            const vz = Math.cos(hdgRad) * speedMps;
            const vy = (ac.vert_rate || 0) * FPM_TO_MPS;

            // Forward-compensate fix by pos_age so sample represents aircraft position at `nowSec`
            const posAge = Math.max(0, Math.min(15, Number(ac.pos_age) || 0));
            const eastM = ac.east_m + vx * posAge;
            const northM = ac.north_m + vz * posAge;
            const upM = Math.max(30, ac.up_m + vy * posAge);
            const rawPosKey = `${Math.round(ac.east_m)},${Math.round(ac.north_m)}`;

            let tr = this.tracks.get(hex);
            if (!tr) {
                tr = {
                    hex,
                    data: ac,
                    history: [{
                        t: nowSec,
                        eastM,
                        northM,
                        upM,
                        headingDeg: ac.heading || 0,
                        speedMps,
                        vertMps: vy,
                    }],
                    lastRawPosKey: rawPosKey,
                    lastSeenSec: nowSec,
                    lifeAlpha: 0.05,
                    screenAngleSmooth: null,
                };
                this.tracks.set(hex, tr);
            } else {
                tr.data = ac;
                tr.lastSeenSec = nowSec;
                // Only push a new history waypoint when the feeder reports a genuinely new position fix!
                if (rawPosKey !== tr.lastRawPosKey) {
                    tr.lastRawPosKey = rawPosKey;
                    const last = tr.history[tr.history.length - 1];
                    let nextEast = eastM;
                    let nextNorth = northM;

                    // Monotonic guard: prevent minor ADS-B timestamp jitter from reversing along-track progress
                    if (last && speedMps > 15 && nowSec > last.t) {
                        const dx = nextEast - last.eastM;
                        const dz = nextNorth - last.northM;
                        const dist = Math.hypot(dx, dz);
                        if (dist < 1400) {
                            const fwdX = Math.sin(hdgRad);
                            const fwdZ = Math.cos(hdgRad);
                            const along = dx * fwdX + dz * fwdZ;
                            if (along < 0) {
                                nextEast -= fwdX * along;
                                nextNorth -= fwdZ * along;
                            }
                        }
                    }

                    tr.history.push({
                        t: Math.max(nowSec, (last?.t || 0) + 0.05),
                        eastM: nextEast,
                        northM: nextNorth,
                        upM,
                        headingDeg: ac.heading || 0,
                        speedMps,
                        vertMps: vy,
                    });

                    // Trim old trail history
                    const cutoff = nowSec - MAX_HISTORY_SEC;
                    while (tr.history.length > 3 && tr.history[0].t < cutoff) {
                        tr.history.shift();
                    }
                } else {
                    // Update velocity on latest sample while waiting for next position packet
                    const last = tr.history[tr.history.length - 1];
                    if (last) {
                        last.headingDeg = ac.heading || last.headingDeg;
                        last.speedMps = speedMps;
                        last.vertMps = vy;
                    }
                }
            }
        }

        // Remove stale tracks after fade-out
        for (const [hex, tr] of this.tracks.entries()) {
            if (!seenHex.has(hex) && nowSec - tr.lastSeenSec > 16.0 && tr.lifeAlpha <= 0.02) {
                this.tracks.delete(hex);
            }
        }
    }

    _sampleTrack(tr, renderTimeSec) {
        const h = tr.history;
        if (!h.length) return null;
        if (renderTimeSec <= h[0].t) {
            return { ...h[0] };
        }
        const last = h[h.length - 1];
        if (renderTimeSec >= last.t) {
            // Smooth dead-reckoning tail when renderTimeSec advances past latest fix
            const dt = Math.min(14.0, renderTimeSec - last.t);
            const hRad = last.headingDeg * (Math.PI / 180);
            return {
                eastM: last.eastM + Math.sin(hRad) * last.speedMps * dt,
                northM: last.northM + Math.cos(hRad) * last.speedMps * dt,
                upM: Math.max(30, last.upM + last.vertMps * dt),
                headingDeg: last.headingDeg,
            };
        }
        // Binary/linear search surrounding fixes and interpolate smoothly in ground space!
        for (let i = h.length - 1; i >= 1; i--) {
            const a = h[i - 1];
            const b = h[i];
            if (renderTimeSec >= a.t && renderTimeSec <= b.t) {
                const span = Math.max(0.001, b.t - a.t);
                const f = (renderTimeSec - a.t) / span;
                return {
                    eastM: a.eastM + (b.eastM - a.eastM) * f,
                    northM: a.northM + (b.northM - a.northM) * f,
                    upM: a.upM + (b.upM - a.upM) * f,
                    headingDeg: lerpAngleDeg(a.headingDeg, b.headingDeg, f),
                };
            }
        }
        return { ...last };
    }

    _applyOpticalTransforms() {
        const cfg = this.projectorCfg;

        // WebGL sky dome camera alignment (used when sky_mode == 'full_sky')
        const fov = THREE.MathUtils.clamp(cfg.fov_deg || 96, 40, 145);
        if (Math.abs(this.camera.fov - fov) > 0.05) {
            this.camera.fov = fov;
            this.camera.updateProjectionMatrix();
        }
        const northRad = THREE.MathUtils.degToRad(cfg.north_offset_deg || 0);
        this.camera.up.set(-Math.sin(northRad), 0, -Math.cos(northRad));
        this.camera.lookAt(0, 1000, 0);

        // Hardware keystone & mirror transform
        const sx = cfg.mirror_x ? -1 : 1;
        const sy = cfg.mirror_y ? -1 : 1;
        const kx = (cfg.keystone_x || 0) * 35;
        const ky = (cfg.keystone_y || 0) * 35;
        this.stageEl.style.transform = `perspective(1200px) rotateY(${kx}deg) rotateX(${ky}deg) scale(${sx}, ${sy})`;

        const feather = THREE.MathUtils.clamp(cfg.edge_feather ?? 0.12, 0, 0.5);
        if (feather <= 0.005) {
            this.vignetteEl.style.background = 'none';
        } else {
            const innerStop = Math.round((1.0 - feather * 1.35) * 74);
            const outerStop = Math.round((1.0 - feather * 0.2) * 100);
            this.vignetteEl.style.background =
                `radial-gradient(ellipse at center, rgba(0,0,0,0) ${innerStop}%, rgba(0,0,0,1) ${outerStop}%)`;
        }
    }

    _animate(nowMs) {
        requestAnimationFrame((ts) => this._animate(ts));

        const dt = Math.min(0.1, Math.max(0.001, (nowMs - this._prevTimeMs) * 0.001));
        this._prevTimeMs = nowMs;
        this._elapsed += dt;

        const cfg = this.projectorCfg;
        const astronomy = this.latestSky?.astronomy;
        const weather = this.latestSky?.weather;
        const trueBlack = cfg.sky_mode === 'true_black';

        // 1. Render WebGL atmospheric sky & volumetric clouds (or clear to pure black)
        this.skyDome.update(this._elapsed, astronomy, weather, cfg);
        this.skyDome.stars.visible = false;
        this.glCanvas.style.visibility = trueBlack ? 'hidden' : 'visible';
        if (!trueBlack) {
            this.renderer.render(this.scene, this.camera);
        }

        // 2. Render distortion-free Celestial Layer, Trails, Aircraft & Typography on High-DPI 2D Canvas
        const ctx = this.ctx;
        ctx.clearRect(0, 0, this.w, this.h);

        const projOpts = {
            cx: this.w * 0.5,
            cy: this.h * 0.5,
            fieldRadiusPx: Math.min(this.w, this.h) * 0.47,
            northOffsetDeg: cfg.north_offset_deg || 0,
            // Note: stageEl CSS transform already handles mirror_x / mirror_y if set?
            // WAIT: CSS scale(-1, 1) flips text backwards! Handle mirrorX/mirrorY cleanly in projection math
            // so text labels ALWAYS read upright and never mirror-inverted!
            mirrorX: Boolean(cfg.mirror_x),
            mirrorY: Boolean(cfg.mirror_y),
            fovDeg: cfg.fov_deg || 96,
            maxRangeMiles: cfg.max_range_miles || 25,
        };
        // Keep stageEl strictly for keystone (no CSS mirror flip so typography never mirrors backwards!)
        const kx = (cfg.keystone_x || 0) * 35;
        const ky = (cfg.keystone_y || 0) * 35;
        this.stageEl.style.transform = `perspective(1200px) rotateY(${kx}deg) rotateX(${ky}deg)`;

        const brightness = cfg.brightness ?? 1.0;
        const sunElev = astronomy?.sun_elevation_deg ?? -25.0;
        const nightIntensity = trueBlack ? 1.0 : THREE.MathUtils.clamp((-sunElev + 10.0) / 22.0, 0.0, 1.0);

        if (cfg.projection_mode !== 'map') {
            this._drawCelestialSky(ctx, astronomy, cfg, projOpts, brightness, nightIntensity, trueBlack);
        }

        if (cfg.calibration_grid) {
            this._drawCompassAndRings(ctx, cfg, projOpts, brightness);
        }

        this._drawAllAircraft(ctx, dt, nowMs * 0.001, cfg, projOpts, brightness, nightIntensity, astronomy, trueBlack);
    }

    _drawCelestialSky(ctx, astronomy, cfg, projOpts, brightness, nightIntensity, trueBlack) {
        if (!astronomy) return;
        const starVis = trueBlack
            ? (cfg.show_stars_in_black_mode !== false ? 0.92 : 0.0)
            : nightIntensity * 0.95;

        const lstDeg = astronomy.lst_deg ?? 0;
        const latDeg = astronomy.obs_lat ?? 37.3;
        const skyLabels = [];

        if (starVis > 0.02) {
            // Faint background stars
            for (const fs of FAINT_STARS) {
                const { azDeg, elevDeg } = raDecToAzElev(fs.ra, fs.dec, lstDeg, latDeg);
                if (elevDeg < 2) continue;
                const pt = projectSkyAzElev(azDeg, elevDeg, projOpts);
                if (pt.rFrac > 1.25) continue;
                const tw = 0.72 + 0.28 * Math.sin(this._elapsed * 2.1 + fs.phase);
                const a = Math.max(0, (5.0 - fs.mag) / 3.4) * 0.42 * starVis * brightness * tw;
                ctx.fillStyle = `rgba(205,220,255,${a})`;
                ctx.beginPath();
                ctx.arc(pt.x, pt.y, Math.max(0.6, 1.7 - fs.mag * 0.22), 0, Math.PI * 2);
                ctx.fill();
            }

            // Bright catalog stars & Constellation asterism lines
            const starScreen = new Map();
            for (const s of BRIGHT_STARS) {
                const { azDeg, elevDeg } = raDecToAzElev(s.ra, s.dec, lstDeg, latDeg);
                if (elevDeg < 1) continue;
                const pt = projectSkyAzElev(azDeg, elevDeg, projOpts);
                starScreen.set(s.id, { ...pt, star: s, elevDeg });
            }

            if (cfg.show_constellations !== false) {
                ctx.save();
                ctx.strokeStyle = `rgba(145, 172, 225, ${0.16 * starVis * brightness})`;
                ctx.lineWidth = 1.0;
                for (const [idA, idB] of CONSTELLATION_LINES) {
                    const a = starScreen.get(idA);
                    const b = starScreen.get(idB);
                    if (a && b && a.rFrac < 1.22 && b.rFrac < 1.22) {
                        ctx.beginPath();
                        ctx.moveTo(a.x, a.y);
                        ctx.lineTo(b.x, b.y);
                        ctx.stroke();
                    }
                }
                ctx.restore();
            }

            for (const item of starScreen.values()) {
                if (item.rFrac > 1.22) continue;
                const s = item.star;
                const radius = Math.max(0.9, 2.7 - s.mag * 0.58);
                const tw = 0.80 + 0.20 * Math.sin(this._elapsed * 2.6 + s.ra);
                const a = Math.min(1, Math.max(0.18, (3.2 - s.mag) / 3.2)) * starVis * brightness * tw;

                ctx.save();
                if (s.mag < 0.7) {
                    ctx.shadowColor = `rgba(${s.col},${a})`;
                    ctx.shadowBlur = radius * 3.2;
                }
                ctx.fillStyle = `rgba(${s.col},${a})`;
                ctx.beginPath();
                ctx.arc(item.x, item.y, radius, 0, Math.PI * 2);
                ctx.fill();
                ctx.restore();

                if (cfg.show_constellations !== false && s.name && s.mag < 1.35) {
                    skyLabels.push({
                        x: item.x,
                        y: item.y,
                        r: radius,
                        text: s.name,
                        color: `rgba(174, 186, 208, ${0.52 * starVis * brightness})`,
                        priority: s.mag,
                    });
                }
            }

            // Naked-eye Planets (Venus, Jupiter, Mars, Saturn, Mercury)
            for (const pl of astronomy.planets || []) {
                if (pl.elev < 1.5) continue;
                const pt = projectSkyAzElev(pl.az, pl.elev, projOpts);
                if (pt.rFrac > 1.22) continue;
                const col = PLANET_TINTS[pl.name] || '235,228,210';
                const radius = Math.max(1.8, Math.min(4.2, 3.1 - (pl.mag ?? 0) * 0.48));
                const a = Math.min(1, 0.95 * starVis * brightness);

                ctx.save();
                ctx.shadowColor = `rgba(${col},${a})`;
                ctx.shadowBlur = radius * 2.8;
                ctx.fillStyle = `rgba(${col},${a})`;
                ctx.beginPath();
                ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
                ctx.fill();
                ctx.restore();

                skyLabels.push({
                    x: pt.x,
                    y: pt.y,
                    r: radius,
                    text: pl.name,
                    color: `rgba(${col}, ${0.76 * starVis * brightness})`,
                    priority: (pl.mag ?? 0) - 2,
                });
            }
        }

        // Phase-accurate Moon (drawn on 2D layer in True-Black mode so Moon phase is visible cleanly!)
        if (trueBlack && (astronomy.moon_elevation_deg ?? -10) > 0) {
            const mp = projectSkyAzElev(astronomy.moon_azimuth_deg, astronomy.moon_elevation_deg, projOpts);
            if (mp.rFrac <= 1.2) {
                this._drawMoon2D(
                    ctx,
                    mp.x,
                    mp.y,
                    9.5,
                    astronomy.moon_illumination ?? 0.5,
                    Boolean(astronomy.moon_waning),
                    brightness
                );
            }
        }

        // Non-overlapping celestial labels
        if (skyLabels.length) {
            skyLabels.sort((a, b) => a.priority - b.priority);
            const placed = [];
            ctx.save();
            ctx.font = '300 10px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
            ctx.textBaseline = 'middle';
            for (const lbl of skyLabels) {
                const tw = ctx.measureText(lbl.text).width + 4;
                const box = { x: lbl.x + lbl.r + 6, y: lbl.y - 6, w: tw, h: 12 };
                if (box.x < 8 || box.x + box.w > this.w - 8 || box.y < 8 || box.y + box.h > this.h - 8) continue;
                if (placed.some((p) => !(box.x + box.w < p.x || p.x + p.w < box.x || box.y + box.h < p.y || p.y + p.h < box.y))) {
                    continue;
                }
                placed.push(box);
                ctx.fillStyle = lbl.color;
                ctx.fillText(lbl.text, box.x, lbl.y);
            }
            ctx.restore();
        }
    }

    _drawMoon2D(ctx, x, y, r, illum, waning, brightness) {
        if (illum < 0.015) return; // virtually invisible at exact New Moon
        ctx.save();
        const glow = ctx.createRadialGradient(x, y, 0, x, y, r * 2.8);
        glow.addColorStop(0, `rgba(220,230,248,${0.32 * illum * brightness})`);
        glow.addColorStop(1, 'rgba(220,230,248,0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(x, y, r * 2.8, 0, Math.PI * 2);
        ctx.fill();

        // Subtle earthshine disc
        ctx.fillStyle = `rgba(54,64,84,${0.42 * brightness})`;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();

        // Crescent / Gibbous sunlit limb + elliptical phase terminator
        ctx.translate(x, y);
        ctx.scale(waning ? -1 : 1, 1);
        const rx = r * (1 - 2 * illum);
        ctx.beginPath();
        ctx.arc(0, 0, r, -Math.PI / 2, Math.PI / 2, false);
        ctx.ellipse(0, 0, Math.abs(rx), r, 0, Math.PI / 2, -Math.PI / 2, rx > 0);
        ctx.closePath();
        ctx.fillStyle = `rgba(234,240,252,${0.95 * brightness})`;
        ctx.fill();
        ctx.restore();
    }

    _drawAllAircraft(ctx, dt, nowSec, cfg, projOpts, brightness, nightIntensity, astronomy, trueBlack) {
        const renderSec = nowSec - RENDER_DELAY_SEC;
        const mode = cfg.projection_mode || 'sky';
        const style = cfg.visual_style || 'skylight';
        // Normalize user scale_boost across legacy (6.5) vs normalized (1.0) values gracefully
        const rawBoost = cfg.scale_boost ?? 1.0;
        const normBoost = rawBoost > 3.2 ? rawBoost / 6.0 : rawBoost;
        const baseSizePx = Math.max(9, Math.min(34, 15.5 * normBoost));
        const trailWindowSec = Math.max(0, cfg.trail_seconds ?? 45);

        const visibles = [];

        for (const tr of this.tracks.values()) {
            const ageSinceSeen = nowSec - tr.lastSeenSec;
            const targetAlpha = ageSinceSeen > 10.0 ? Math.max(0, 1 - (ageSinceSeen - 10.0) / 6.0) : 1.0;
            tr.lifeAlpha += (targetAlpha - tr.lifeAlpha) * Math.min(1, dt * 3.0);
            if (tr.lifeAlpha < 0.02) continue;

            const sample = this._sampleTrack(tr, renderSec);
            if (!sample) continue;

            const projected = projectAircraftSample(
                sample.eastM,
                sample.northM,
                sample.upM,
                sample.headingDeg,
                mode,
                projOpts
            );

            // Smoothly fade near the outer margin of the projection circle
            const edgeFade = 1.0 - THREE.MathUtils.smoothstep(projected.rFrac, 0.96, 1.24);
            const alpha = tr.lifeAlpha * edgeFade * brightness;
            if (alpha < 0.02) continue;

            if (tr.screenAngleSmooth == null) {
                tr.screenAngleSmooth = projected.screenAngleRad;
            } else {
                tr.screenAngleSmooth = lerpAngleRad(tr.screenAngleSmooth, projected.screenAngleRad, Math.min(1, dt * 6.0));
            }

            const slantScale = mode === 'map' ? 1.0 : computeSlantScale(projected.sky.slantM);
            const emergency = ['7500', '7600', '7700'].includes(tr.data.squawk);
            const rgb = altitudeToRgb(tr.data.altitude, emergency);

            visibles.push({
                tr,
                sample,
                projected,
                screenAngleRad: tr.screenAngleSmooth,
                slantScale,
                alpha,
                rgb,
                emergency,
            });
        }

        // Sort highest-elevation / closest first
        visibles.sort((a, b) => b.projected.sky.elevDeg - a.projected.sky.elevDeg);

        // 1. Draw Destination Great-Circle Arcs & Comet / Contrail Trails underneath aircraft
        for (const v of visibles) {
            if (cfg.show_dest_arc !== false && v.tr.data.dest_bearing != null) {
                this._drawDestinationArc(ctx, v, mode, projOpts);
            }
            if (trailWindowSec > 0) {
                this._drawTrajectoryTrail(ctx, v, renderSec, trailWindowSec, mode, projOpts, style, cfg, baseSizePx, astronomy, trueBlack);
            }
        }

        // 2. Draw Distortion-Free Aircraft Planforms / Glyphs
        for (const v of visibles) {
            const res = drawPlanformAircraft(ctx, {
                x: v.projected.x,
                y: v.projected.y,
                screenAngleRad: v.screenAngleRad,
                ac: v.tr.data,
                baseSizePx,
                slantScale: v.slantScale,
                alpha: v.alpha,
                elapsedSec: this._elapsed,
                style,
                nightIntensity,
            });
            v.radiusPx = res.radiusPx;
        }

        // 3. Draw Non-Overlapping Hairline-Leader Typography
        if (cfg.labels && cfg.labels !== 'off') {
            this._drawFlightLabels(ctx, visibles, cfg.labels);
        }

        // 4. Optional Corner Spotlight Detail Banner for the highest-overhead flight
        if (cfg.show_spotlight !== false && cfg.labels === 'detailed' && visibles.length > 0) {
            this._drawSpotlightBanner(ctx, visibles[0]);
        }
    }

    _drawDestinationArc(ctx, v, mode, projOpts) {
        const destAz = v.tr.data.dest_bearing;
        if (destAz == null) return;

        const pts = [{ x: v.projected.x, y: v.projected.y }];
        if (mode === 'sky') {
            const steps = 10;
            for (let i = 1; i <= steps; i++) {
                const f = i / steps;
                const az = lerpAngleDeg(v.projected.sky.azDeg, destAz, f);
                const elev = v.projected.sky.elevDeg * (1 - f * f * 0.85);
                pts.push(projectSkyAzElev(az, elev, projOpts));
            }
        } else {
            const rad = (destAz - (projOpts.northOffsetDeg || 0)) * (Math.PI / 180);
            let dx = Math.sin(rad) * projOpts.fieldRadiusPx * 0.24;
            let dy = -Math.cos(rad) * projOpts.fieldRadiusPx * 0.24;
            if (projOpts.mirrorX) dx = -dx;
            if (projOpts.mirrorY) dy = -dy;
            pts.push({ x: v.projected.x + dx, y: v.projected.y + dy });
        }

        ctx.save();
        ctx.lineCap = 'round';
        for (let i = 1; i < pts.length; i++) {
            const f = i / (pts.length - 1);
            ctx.strokeStyle = rgbStr(v.rgb, (0.30 - f * 0.25) * v.alpha);
            ctx.lineWidth = 1.3 - f * 0.5;
            ctx.setLineDash(f > 0.55 ? [2, 5] : []);
            ctx.beginPath();
            ctx.moveTo(pts[i - 1].x, pts[i - 1].y);
            ctx.lineTo(pts[i].x, pts[i].y);
            ctx.stroke();
        }
        ctx.restore();
    }

    _drawTrajectoryTrail(ctx, v, renderSec, windowSec, mode, projOpts, style, cfg, baseSizePx, astronomy, trueBlack) {
        const hist = v.tr.history;
        if (hist.length < 1) return;

        // Sample smooth points backward along the aircraft's recorded history
        const steps = 14;
        const pts = [];
        const oldestT = hist[0].t;
        const startT = Math.max(oldestT, renderSec - windowSec);
        if (renderSec - startT < 0.4) return;

        for (let i = 0; i <= steps; i++) {
            const t = startT + ((renderSec - startT) * i) / steps;
            const s = this._sampleTrack(v.tr, t);
            if (!s) continue;
            const p = projectAircraftSample(s.eastM, s.northM, s.upM, s.headingDeg, mode, projOpts);
            pts.push({ x: p.x, y: p.y, frac: (t - startT) / Math.max(0.5, windowSec) });
        }
        if (pts.length < 2) return;

        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        const isPhotorealContrail =
            style === 'photoreal' && cfg.contrails !== false && (v.tr.data.altitude || 0) >= (cfg.contrail_min_alt_ft || 24000);

        if (isPhotorealContrail) {
            // Soft billowing dual vapor contrail tint
            const sunElev = astronomy?.sun_elevation_deg ?? -20;
            const vaporRgb = !trueBlack && sunElev > -3 && sunElev < 14
                ? [255, 198, 152] // golden-hour sunset contrail
                : [228, 238, 255];

            for (let i = 1; i < pts.length; i++) {
                const a = pts[i - 1];
                const b = pts[i];
                const f = b.frac; // 0 at oldest tail -> 1 at aircraft engine
                const width = (1.6 + (1 - f) * 7.5) * (baseSizePx / 15);
                ctx.strokeStyle = rgbStr(vaporRgb, 0.34 * f * f * v.alpha);
                ctx.lineWidth = width;
                ctx.beginPath();
                ctx.moveTo(a.x, a.y);
                ctx.lineTo(b.x, b.y);
                ctx.stroke();
            }
        } else if (style === 'skylight') {
            // Tapering altitude-colored Skylight comet trail
            for (let i = 1; i < pts.length; i++) {
                const a = pts[i - 1];
                const b = pts[i];
                const f = b.frac;
                ctx.strokeStyle = rgbStr(v.rgb, 0.54 * f * v.alpha);
                ctx.lineWidth = 0.7 + 2.3 * f * (baseSizePx / 15);
                ctx.beginPath();
                ctx.moveTo(a.x, a.y);
                ctx.lineTo(b.x, b.y);
                ctx.stroke();
            }
        }
        ctx.restore();
    }

    _drawFlightLabels(ctx, visibles, labelMode) {
        const placed = [];
        const maxLabels = Math.min(visibles.length, 10);

        for (let idx = 0; idx < maxLabels; idx++) {
            const v = visibles[idx];
            const d = v.tr.data;
            const prominence = 0.72 + 0.28 * (1 - idx / Math.max(1, maxLabels));
            const a = v.alpha * prominence;
            if (a < 0.06) continue;

            const lines = [];
            lines.push({ text: d.callsign || d.hex, title: true });

            const routeCodes = d.origin_iata && d.dest_iata ? `${d.origin_iata} → ${d.dest_iata}` : '';
            const routeCities = d.origin_name && d.dest_name ? `${d.origin_name} → ${d.dest_name}` : '';
            const altStr = d.altitude >= 18000 ? `FL${Math.round(d.altitude / 100)}` : `${(d.altitude || 0).toLocaleString()} ft`;

            if (labelMode === 'subtle') {
                if (routeCodes) lines.push({ text: routeCodes, route: true });
            } else {
                const sub1 = [d.aircraft_type, altStr, `${Math.round(d.speed || 0)} kt`].filter(Boolean).join('   ');
                if (sub1) lines.push({ text: sub1 });
                if (routeCities || routeCodes) {
                    const distBit = d.miles_to_go > 2 ? ` · ${d.miles_to_go.toLocaleString()} mi` : '';
                    lines.push({ text: (routeCities || routeCodes) + distBit, route: true });
                }
            }

            // Measure label block
            const lh = 15;
            let blockW = 0;
            for (const ln of lines) {
                ctx.font = ln.title
                    ? '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
                    : '400 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                blockW = Math.max(blockW, ctx.measureText(ln.text).width + 8);
            }
            const blockH = lines.length * lh + 2;
            const gap = (v.radiusPx || 14) * 0.85 + 11;

            const candidates = [
                { x: v.projected.x + gap, y: v.projected.y - gap - blockH },
                { x: v.projected.x + gap, y: v.projected.y + gap },
                { x: v.projected.x - gap - blockW, y: v.projected.y - gap - blockH },
                { x: v.projected.x - gap - blockW, y: v.projected.y + gap },
            ];

            const onScreen = (b) => b.x >= 8 && b.x + b.w <= this.w - 8 && b.y >= 8 && b.y + b.h <= this.h - 8;
            const hits = (b) => placed.some((p) => !(b.x + b.w + 4 < p.x || p.x + p.w + 4 < b.x || b.y + b.h + 4 < p.y || p.y + p.h + 4 < b.y));

            let chosen = null;
            for (const c of candidates) {
                const box = { x: c.x, y: c.y, w: blockW, h: blockH };
                if (onScreen(box) && !hits(box)) {
                    chosen = box;
                    break;
                }
            }
            if (!chosen) {
                chosen = {
                    x: Math.max(8, Math.min(this.w - 8 - blockW, candidates[0].x)),
                    y: Math.max(8, Math.min(this.h - 8 - blockH, candidates[0].y)),
                    w: blockW,
                    h: blockH,
                };
            }
            placed.push(chosen);

            // Hairline leader line from aircraft glyph to label edge
            const anchorX = chosen.x + blockW * 0.5 < v.projected.x ? chosen.x + blockW - 2 : chosen.x - 2;
            const anchorY = Math.max(chosen.y + 4, Math.min(v.projected.y, chosen.y + blockH - 4));

            ctx.save();
            ctx.strokeStyle = `rgba(186, 200, 224, ${0.26 * a})`;
            ctx.lineWidth = 1.0;
            ctx.beginPath();
            ctx.moveTo(v.projected.x, v.projected.y);
            ctx.lineTo(anchorX, anchorY);
            ctx.stroke();

            ctx.textBaseline = 'top';
            ctx.shadowColor = 'rgba(0, 0, 0, 0.92)';
            ctx.shadowBlur = 5;

            let ty = chosen.y;
            for (const ln of lines) {
                if (ln.title) {
                    ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                    ctx.fillStyle = `rgba(246, 248, 255, ${a})`;
                } else if (ln.route) {
                    ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                    ctx.fillStyle = `rgba(142, 210, 255, ${0.92 * a})`;
                } else {
                    ctx.font = '400 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                    ctx.fillStyle = `rgba(188, 198, 218, ${0.84 * a})`;
                }
                ctx.fillText(ln.text, chosen.x, ty);
                ty += lh;
            }
            ctx.restore();
        }
    }

    _drawSpotlightBanner(ctx, topVisible) {
        const d = topVisible.tr.data;
        const a = topVisible.alpha;
        if (a < 0.1) return;

        const x = 36;
        const y = this.h - 68;
        const altStr = d.altitude >= 18000 ? `FL${Math.round(d.altitude / 100)}` : `${(d.altitude || 0).toLocaleString()} ft`;
        const routePart = d.origin_name && d.dest_name
            ? `${d.origin_iata} (${d.origin_name}) → ${d.dest_iata} (${d.dest_name})`
            : (d.origin_iata && d.dest_iata ? `${d.origin_iata} → ${d.dest_iata}` : '');

        const details = [
            d.airline,
            d.aircraft_type,
            altStr,
            `${Math.round(d.speed || 0)} kt`,
            routePart,
            d.miles_to_go > 2 ? `${d.miles_to_go.toLocaleString()} mi to go` : '',
        ].filter(Boolean).join('   ·   ');

        ctx.save();
        ctx.shadowColor = 'rgba(0, 0, 0, 0.92)';
        ctx.shadowBlur = 8;
        ctx.font = '300 30px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        ctx.fillStyle = `rgba(245, 247, 255, ${0.95 * a})`;
        ctx.fillText(d.callsign || d.hex, x, y);

        ctx.font = '400 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        ctx.fillStyle = `rgba(182, 196, 220, ${0.82 * a})`;
        ctx.fillText(details, x, y + 24);
        ctx.restore();
    }

    _drawCompassAndRings(ctx, cfg, projOpts, brightness) {
        const { cx, cy, fieldRadiusPx, northOffsetDeg, mirrorX, mirrorY } = projOpts;
        ctx.save();
        ctx.strokeStyle = `rgba(120, 165, 220, ${0.22 * brightness})`;
        ctx.fillStyle = `rgba(155, 190, 235, ${0.70 * brightness})`;
        ctx.lineWidth = 1.1;

        const rings = cfg.projection_mode === 'map'
            ? [[0.33, `${Math.round(projOpts.maxRangeMiles * 0.33)} mi`], [0.66, `${Math.round(projOpts.maxRangeMiles * 0.66)} mi`], [1.0, `${Math.round(projOpts.maxRangeMiles)} mi`]]
            : [[0.33, '60°'], [0.66, '30°'], [1.0, 'Horizon']];

        for (const [frac, label] of rings) {
            ctx.beginPath();
            ctx.arc(cx, cy, fieldRadiusPx * frac, 0, Math.PI * 2);
            ctx.stroke();
            ctx.font = '500 11px ui-monospace, monospace';
            ctx.fillText(label, cx + 6, cy - fieldRadiusPx * frac + 14);
        }

        const cardinals = [
            ['N', 0, '#ff5c77'],
            ['E', 90, '#7dd3fc'],
            ['S', 180, '#7dd3fc'],
            ['W', 270, '#7dd3fc'],
        ];
        for (const [lbl, deg, col] of cardinals) {
            const theta = (deg - northOffsetDeg) * (Math.PI / 180);
            let dx = Math.sin(theta) * fieldRadiusPx;
            let dy = -Math.cos(theta) * fieldRadiusPx;
            if (mirrorX) dx = -dx;
            if (mirrorY) dy = -dy;

            ctx.strokeStyle = col;
            ctx.globalAlpha = 0.45 * brightness;
            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.lineTo(cx + dx, cy + dy);
            ctx.stroke();

            ctx.globalAlpha = 0.92 * brightness;
            ctx.fillStyle = col;
            ctx.font = '600 16px -apple-system, BlinkMacSystemFont, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(lbl, cx + dx * 1.055, cy + dy * 1.055);
        }
        ctx.restore();
    }
}

window.addEventListener('DOMContentLoaded', () => {
    window.__skyProjector = new CeilingProjectorApp();
});
