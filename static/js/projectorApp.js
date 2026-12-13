import * as THREE from '../vendor/three.module.min.js';
import { classifyAirframe } from './aircraftFactory.js';
import { SkyDomeSystem } from './skyDome.js';
import {
    BRIGHT_STARS,
    CONSTELLATION_LINES,
    computeSlantScale,
    enuToSkyAngles,
    projectMapMeters,
    projectSkyAzElev,
    raDecToAzElev,
} from './skyCatalog.js';
import { altitudeToRgb, drawPlanformAircraft, rgbStr } from './planformCraft.js';

const KNOTS_TO_MPS = 0.514444;
const FPM_TO_MPS = 0.00508;
const MI_TO_M = 1609.344;
const DEG_TO_RAD = Math.PI / 180;

// Skylight past-time interpolation delay: render slightly behind real time (just over the ~2s poll cadence)
// so aircraft interpolate linearly between surrounding real GPS fixes instead of snapping on extrapolation!
const RENDER_DELAY_SEC = 2.15;
const MAX_EXTRAPOLATION_SEC = 10.0;
const STALE_SEC = 22.0;
const MAX_HISTORY_SEC = 190.0;
const HIT_RADIUS_PX = 56;

const PLANET_TINTS = {
    Venus: '255,244,214',
    Jupiter: '245,226,184',
    Mars: '234,134,92',
    Saturn: '234,218,162',
    Mercury: '204,196,180',
};

const STICKY_STR_FIELDS = [
    'callsign',
    'aircraft_type',
    'category',
    'registration',
    'airline',
    'origin_iata',
    'origin_name',
    'dest_iata',
    'dest_name',
];

const STICKY_NUM_FIELDS = ['origin_lat', 'origin_lon', 'dest_lat', 'dest_lon', 'dest_bearing', 'miles_to_go'];

function lerpAngleDeg(a, b, t) {
    const diff = ((b - a + 540) % 360) - 180;
    return ((a + diff * t) % 360 + 360) % 360;
}

function angleDiffDeg(a, b) {
    return Math.abs((((a - b) % 360) + 540) % 360 - 180);
}

function shortestArcEaseRad(prev, target, rate) {
    const arc = ((target - prev + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    return prev + arc * rate;
}

function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v;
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
        this.skyDome.stars.visible = false;

        // Skylight animation engine state
        this.tracks = new Map();
        this.hoveredHex = null;
        this.selectedHex = null;
        this.lastPickables = [];
        this._sourceDownAtSec = null;

        this.latestSky = null;
        this.projectorCfg = {
            visual_style: 'skylight',
            projection_mode: 'map',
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
            this._cursorTimer = setTimeout(() => document.body.classList.add('cursor-hidden'), 1800);
        };

        window.addEventListener('mousemove', (e) => {
            wakeCursor();
            const hit = this._findNearestPickable(e.clientX, e.clientY);
            this.hoveredHex = hit ? hit.hex : null;
        }, { passive: true });
        wakeCursor();

        this.skyCanvas.addEventListener('click', (e) => {
            const hit = this._findNearestPickable(e.clientX, e.clientY);
            if (!hit) {
                this.selectedHex = null;
            } else {
                this.selectedHex = this.selectedHex === hit.hex ? null : hit.hex;
            }
        });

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
            } else if (k === 'escape') {
                if (this.addressBarEl?.classList.contains('visible')) {
                    this._setAddressBarVisible(false);
                } else {
                    this.selectedHex = null;
                }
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
                    next === 'map' ? 'Projection: Flat Sky Plan (Straight Paths)' : 'Projection: Look-Up Sky Dome'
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
                    `${window.location.origin}/control · Keys: V Style · P Flat/Dome · B Black/Sky · L Labels · A Address · C Grid · F Full`,
                    5200
                );
            }
        });
    }

    _findNearestPickable(clientX, clientY) {
        let best = null;
        let bestDist = HIT_RADIUS_PX;
        for (const p of this.lastPickables) {
            const d = Math.hypot(p.x - clientX, p.y - clientY);
            if (d < bestDist) {
                best = p;
                bestDist = d;
            }
        }
        return best;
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

    _setSourceHealthy(ok) {
        if (ok) {
            this._sourceDownAtSec = null;
        } else if (this._sourceDownAtSec === null) {
            this._sourceDownAtSec = performance.now() * 0.001;
        }
    }

    _connectStream() {
        fetch('/api/sky')
            .then((r) => r.json())
            .then((data) => {
                this._setSourceHealthy(true);
                this._onSkySnapshot(data);
            })
            .catch(() => {});

        const openSse = () => {
            const es = new EventSource('/events');
            es.addEventListener('sky', (ev) => {
                try {
                    const snap = JSON.parse(ev.data);
                    this._setSourceHealthy(snap.status !== 'WAITING' || (snap.sources && snap.sources.length > 0));
                    this._onSkySnapshot(snap);
                } catch {
                    // ignore malformed
                }
            });
            es.onerror = () => {
                this._setSourceHealthy(false);
                es.close();
                setTimeout(openSse, 3000);
            };
        };
        openSse();
    }

    // ── Skylight Animation Engine: Fix Stamping, Sticky Metadata & Ground-Space Interpolation ──

    _mergeStickyAircraftData(prev, incoming) {
        const merged = { ...prev, ...incoming };
        for (const k of STICKY_STR_FIELDS) {
            if (!incoming[k] && prev[k]) {
                merged[k] = prev[k];
            }
        }
        // Only carry forward cached route numbers when incoming didn't intentionally clear an implausible route
        if (incoming.dest_iata || (!incoming.origin_iata && prev.dest_iata && incoming.dest_lat == null)) {
            for (const k of STICKY_NUM_FIELDS) {
                if (incoming[k] == null && prev[k] != null) {
                    merged[k] = prev[k];
                }
            }
        }
        return merged;
    }

    _onSkySnapshot(snap) {
        this.latestSky = snap;
        if (snap.projector) {
            this.projectorCfg = { ...this.projectorCfg, ...snap.projector };
            this._applyOpticalTransforms();
        }

        const obs = snap.observer || {};
        const vp = snap.viewpoint || {};
        const vpKey = `${vp.mode || 'home'}:${Number(obs.lat || 0).toFixed(2)},${Number(obs.lon || 0).toFixed(2)}`;
        if (this._lastViewpointKey && this._lastViewpointKey !== vpKey) {
            this.tracks.clear();
            this.selectedHex = null;
            this.hoveredHex = null;
            const label = vp.mode === 'address' ? (vp.label || vp.address || obs.name) : `${obs.name || 'Home'} Sky`;
            const cloudPct = Math.round((snap.weather?.cloud_cover ?? 0) * 100);
            this._showToast(`Sky View: ${label} · ${(snap.astronomy?.sky_phase || '').toUpperCase()} · ${cloudPct}% clouds`, 3600);
        }
        this._lastViewpointKey = vpKey;

        const nowSec = performance.now() * 0.001;
        const renderSec = nowSec - RENDER_DELAY_SEC;

        for (const ac of snap.aircraft || []) {
            const hex = ac.hex;
            const posAge = Math.max(0, Math.min(15, Number(ac.pos_age) || 0));
            const fixTimeSec = nowSec - posAge;
            const trackDeg = Number.isFinite(ac.heading) ? ac.heading : undefined;
            const gsKt = Number.isFinite(ac.speed) ? ac.speed : undefined;
            const altFt = ac.altitude ?? 10000;
            // Real, un-extrapolated GPS ground fix (never push velocity-extrapolated points into history!)
            const rawPosKey = `${Math.round(ac.east_m)},${Math.round(ac.north_m)},${Math.round(altFt)}`;

            let tr = this.tracks.get(hex);
            if (!tr) {
                const family = classifyAirframe(ac.aircraft_type, altFt, gsKt, ac.category);
                tr = {
                    hex,
                    data: ac,
                    lockedFamily: family,
                    lockedTypeKey: `${ac.aircraft_type || ''}|${ac.category || ''}`,
                    history: [{
                        t: fixTimeSec,
                        eastM: ac.east_m,
                        northM: ac.north_m,
                        upM: ac.up_m,
                        altFt,
                        trackDeg,
                        gsKt,
                    }],
                    lastRawPosKey: rawPosKey,
                    lastSeenSec: nowSec,
                    life: 0.0,
                    headingSmoothRad: null,
                    hoverScale: 1.0,
                    resEastM: 0.0,
                    resNorthM: 0.0,
                };
                this.tracks.set(hex, tr);
            } else {
                tr.data = this._mergeStickyAircraftData(tr.data, ac);
                tr.lastSeenSec = nowSec;

                // Only re-evaluate airframe glyph class if non-empty ICAO type or category actually arrived/changed!
                const nextTypeKey = `${tr.data.aircraft_type || ''}|${tr.data.category || ''}`;
                if (nextTypeKey !== tr.lockedTypeKey && (tr.data.aircraft_type || tr.data.category)) {
                    tr.lockedTypeKey = nextTypeKey;
                    tr.lockedFamily = classifyAirframe(
                        tr.data.aircraft_type,
                        tr.data.altitude,
                        tr.data.speed,
                        tr.data.category
                    );
                }

                // Dedup identical fixes (matches cpaczek/skylight renderer.ts update())
                if (rawPosKey !== tr.lastRawPosKey) {
                    const prevSample = this._sampleTrackRaw(tr, renderSec);
                    tr.lastRawPosKey = rawPosKey;
                    const last = tr.history[tr.history.length - 1];
                    const stampedT = Math.max(fixTimeSec, (last ? last.t + 0.05 : fixTimeSec));

                    tr.history.push({
                        t: stampedT,
                        eastM: ac.east_m,
                        northM: ac.north_m,
                        upM: ac.up_m,
                        altFt,
                        trackDeg: trackDeg ?? last?.trackDeg,
                        gsKt: gsKt ?? last?.gsKt,
                    });

                    // If renderSec was dead-reckoning across a long remote gap (e.g. 8s adsb.lol),
                    // absorb any lateral turn offset into an exponentially decaying residual so frame-to-frame jump is 0.00px!
                    if (prevSample) {
                        const nextSample = this._sampleTrackRaw(tr, renderSec);
                        if (nextSample) {
                            const dE = (prevSample.eastM + tr.resEastM) - nextSample.eastM;
                            const dN = (prevSample.northM + tr.resNorthM) - nextSample.northM;
                            const mag = Math.hypot(dE, dN);
                            if (mag > 0.5 && mag < 1200) {
                                tr.resEastM = dE;
                                tr.resNorthM = dN;
                            } else {
                                tr.resEastM = 0;
                                tr.resNorthM = 0;
                            }
                        }
                    }

                    const cutoff = nowSec - MAX_HISTORY_SEC;
                    while (tr.history.length > 3 && tr.history[0].t < cutoff) {
                        tr.history.shift();
                    }
                } else {
                    const last = tr.history[tr.history.length - 1];
                    if (last) {
                        if (trackDeg != null) last.trackDeg = trackDeg;
                        if (gsKt != null) last.gsKt = gsKt;
                    }
                }
            }
        }
    }

    /**
     * Skylight sampleAt(): interpolate ground fix (+ altitude) at past render time `tt`.
     */
    _sampleTrackRaw(tr, tt) {
        const h = tr.history;
        if (!h.length) return null;
        if (tt <= h[0].t) {
            return {
                eastM: h[0].eastM,
                northM: h[0].northM,
                upM: h[0].upM,
                altFt: h[0].altFt,
                trackDeg: h[0].trackDeg,
            };
        }
        const lastS = h[h.length - 1];
        if (tt >= lastS.t) {
            const dt = Math.min(MAX_EXTRAPOLATION_SEC, tt - lastS.t);
            let eastM = lastS.eastM;
            let northM = lastS.northM;
            if (lastS.trackDeg != null && lastS.gsKt != null && lastS.gsKt > 0) {
                const dist = lastS.gsKt * KNOTS_TO_MPS * dt;
                const rad = lastS.trackDeg * DEG_TO_RAD;
                eastM += dist * Math.sin(rad);
                northM += dist * Math.cos(rad);
            }
            const vr = tr.data.vert_rate || 0;
            return {
                eastM,
                northM,
                upM: Math.max(30, lastS.upM + vr * FPM_TO_MPS * dt),
                altFt: Math.max(0, lastS.altFt + (vr / 60) * dt),
                trackDeg: lastS.trackDeg,
            };
        }
        for (let i = h.length - 1; i > 0; i--) {
            const a = h[i - 1];
            const b = h[i];
            if (a.t <= tt && tt <= b.t) {
                const f = (tt - a.t) / Math.max(0.01, b.t - a.t);
                return {
                    eastM: a.eastM + (b.eastM - a.eastM) * f,
                    northM: a.northM + (b.northM - a.northM) * f,
                    upM: a.upM + (b.upM - a.upM) * f,
                    altFt: a.altFt + (b.altFt - a.altFt) * f,
                    trackDeg: (a.trackDeg != null && b.trackDeg != null)
                        ? lerpAngleDeg(a.trackDeg, b.trackDeg, f)
                        : (b.trackDeg ?? a.trackDeg),
                };
            }
        }
        return {
            eastM: lastS.eastM,
            northM: lastS.northM,
            upM: lastS.upM,
            altFt: lastS.altFt,
            trackDeg: lastS.trackDeg,
        };
    }

    _sampleTrack(tr, tt) {
        const raw = this._sampleTrackRaw(tr, tt);
        if (!raw) return null;
        return {
            ...raw,
            eastM: raw.eastM + tr.resEastM,
            northM: raw.northM + tr.resNorthM,
        };
    }

    _projectSamplePoint(eastM, northM, upM, fallbackAzDeg, mode, projOpts) {
        const sky = enuToSkyAngles(eastM, northM, upM, fallbackAzDeg || 0);
        const pt = mode === 'map'
            ? projectMapMeters(eastM, northM, projOpts)
            : projectSkyAzElev(sky.azDeg, sky.elevDeg, projOpts);
        return { x: pt.x, y: pt.y, rFrac: pt.rFrac, sky };
    }

    /**
     * Skylight screenHeading(): use transponder-smoothed ground track first by projecting
     * a dead-reckoned point through the same transform so slow aircraft never spin on fix noise (#61).
     */
    _computeScreenHeading(tr, sample, tt, mode, projOpts) {
        const track = sample.trackDeg ?? tr.data.heading;
        if (track != null && Number.isFinite(track)) {
            const dist = 120 * KNOTS_TO_MPS;
            const rad = track * DEG_TO_RAD;
            const p0 = this._projectSamplePoint(sample.eastM, sample.northM, sample.upM, track, mode, projOpts);
            const p1 = this._projectSamplePoint(
                sample.eastM + dist * Math.sin(rad),
                sample.northM + dist * Math.cos(rad),
                sample.upM,
                track,
                mode,
                projOpts
            );
            return Math.atan2(p1.y - p0.y, p1.x - p0.x);
        }
        const a = this._sampleTrack(tr, tt - 0.4);
        const b = this._sampleTrack(tr, tt + 0.4);
        if (a && b) {
            const pa = this._projectSamplePoint(a.eastM, a.northM, a.upM, 0, mode, projOpts);
            const pb = this._projectSamplePoint(b.eastM, b.northM, b.upM, 0, mode, projOpts);
            if (Math.hypot(pb.x - pa.x, pb.y - pa.y) > 2) {
                return Math.atan2(pb.y - pa.y, pb.x - pa.x);
            }
        }
        return -Math.PI / 2;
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

        // Keep stageEl strictly for keystone (mirrorX/mirrorY happen in projection math so text never mirrors backwards!)
        const kx = (cfg.keystone_x || 0) * 35;
        const ky = (cfg.keystone_y || 0) * 35;
        this.stageEl.style.transform = `perspective(1200px) rotateY(${kx}deg) rotateX(${ky}deg)`;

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

        // 1. Render WebGL atmospheric sky & volumetric clouds (when sky_mode == 'full_sky')
        this.skyDome.update(this._elapsed, astronomy, weather, cfg);
        this.skyDome.stars.visible = false;
        this.glCanvas.style.visibility = trueBlack ? 'hidden' : 'visible';
        if (!trueBlack) {
            this.renderer.render(this.scene, this.camera);
        }

        // 2. Render Skylight Celestial Layer, Straight/Dome Trails, Aircraft & Typography on High-DPI 2D Canvas
        const ctx = this.ctx;
        ctx.clearRect(0, 0, this.w, this.h);

        const projOpts = {
            cx: this.w * 0.5,
            cy: this.h * 0.5,
            fieldRadiusPx: Math.min(this.w, this.h) * 0.47,
            northOffsetDeg: cfg.north_offset_deg || 0,
            mirrorX: Boolean(cfg.mirror_x),
            mirrorY: Boolean(cfg.mirror_y),
            fovDeg: cfg.fov_deg || 96,
            maxRangeMiles: cfg.max_range_miles || 25,
        };

        const brightness = cfg.brightness ?? 1.0;
        const sunElev = astronomy?.sun_elevation_deg ?? -25.0;
        const nightIntensity = trueBlack ? 1.0 : THREE.MathUtils.clamp((-sunElev + 10.0) / 22.0, 0.0, 1.0);

        // Skylight draws stars, constellations, planets & moon across the ceiling in BOTH 'map' and 'sky' modes!
        this._drawCelestialSky(ctx, astronomy, cfg, projOpts, brightness, nightIntensity, trueBlack);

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

            const starScreen = new Map();
            for (const s of BRIGHT_STARS) {
                const { azDeg, elevDeg } = raDecToAzElev(s.ra, s.dec, lstDeg, latDeg);
                if (elevDeg < 1) continue;
                const pt = projectSkyAzElev(azDeg, elevDeg, projOpts);
                starScreen.set(s.id, { ...pt, star: s, elevDeg });
            }

            if (cfg.show_constellations !== false) {
                ctx.save();
                ctx.strokeStyle = `rgba(145, 172, 225, ${0.15 * starVis * brightness})`;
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
                const radius = Math.max(0.8, 2.6 - s.mag * 0.62);
                const tw = 0.78 + 0.22 * Math.sin(this._elapsed * 2.8 + s.ra);
                const a = Math.min(1, Math.max(0.18, (3.1 - s.mag) / 3.1)) * starVis * brightness * tw;

                ctx.save();
                if (s.mag < 0.65) {
                    ctx.shadowColor = `rgba(${s.col},${a})`;
                    ctx.shadowBlur = radius * 3.0;
                }
                ctx.fillStyle = `rgba(${s.col},${a})`;
                ctx.beginPath();
                ctx.arc(item.x, item.y, radius, 0, Math.PI * 2);
                ctx.fill();
                ctx.restore();

                if (cfg.show_constellations !== false && s.name && s.mag < 0.95) {
                    skyLabels.push({
                        x: item.x,
                        y: item.y,
                        r: radius,
                        text: s.name,
                        color: `rgba(174, 186, 208, ${0.50 * starVis * brightness})`,
                        priority: s.mag,
                    });
                }
            }

            for (const pl of astronomy.planets || []) {
                if (pl.elev < 1.5) continue;
                const pt = projectSkyAzElev(pl.az, pl.elev, projOpts);
                if (pt.rFrac > 1.22) continue;
                const col = PLANET_TINTS[pl.name] || '235,228,210';
                const radius = Math.max(1.6, Math.min(4.0, 3.0 - (pl.mag ?? 0) * 0.5));
                const a = Math.min(1, 0.95 * starVis * brightness);

                ctx.save();
                if ((pl.mag ?? 1) < 0.6) {
                    ctx.shadowColor = `rgba(${col},${a})`;
                    ctx.shadowBlur = radius * 2.6;
                }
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
                    color: `rgba(${col}, ${0.74 * starVis * brightness})`,
                    priority: (pl.mag ?? 0) - 2,
                });
            }
        }

        if (trueBlack && (astronomy.moon_elevation_deg ?? -10) > 0) {
            const mp = projectSkyAzElev(astronomy.moon_azimuth_deg, astronomy.moon_elevation_deg, projOpts);
            if (mp.rFrac <= 1.2) {
                this._drawMoon2D(
                    ctx,
                    mp.x,
                    mp.y,
                    8.5,
                    astronomy.moon_illumination ?? 0.5,
                    Boolean(astronomy.moon_waning),
                    brightness
                );
            }
        }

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
        if (illum < 0.015) return;
        ctx.save();
        const glow = ctx.createRadialGradient(x, y, 0, x, y, r * 2.6);
        glow.addColorStop(0, `rgba(220,228,245,${0.34 * illum * brightness})`);
        glow.addColorStop(1, 'rgba(220,228,245,0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(x, y, r * 2.6, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = `rgba(60,70,88,${0.48 * brightness})`;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();

        ctx.translate(x, y);
        ctx.scale(waning ? -1 : 1, 1);
        const rx = r * (1 - 2 * illum);
        ctx.beginPath();
        ctx.arc(0, 0, r, -Math.PI / 2, Math.PI / 2, false);
        ctx.ellipse(0, 0, Math.abs(rx), r, 0, Math.PI / 2, -Math.PI / 2, rx > 0);
        ctx.closePath();
        ctx.fillStyle = `rgba(232,238,250,${0.95 * brightness})`;
        ctx.fill();
        ctx.restore();
    }

    _drawAllAircraft(ctx, dt, nowSec, cfg, projOpts, brightness, nightIntensity, astronomy, trueBlack) {
        const renderSec = nowSec - RENDER_DELAY_SEC;
        const mode = cfg.projection_mode || 'map';
        const style = cfg.visual_style || 'skylight';
        const maxRangeMi = cfg.max_range_miles || 25;
        const rawBoost = cfg.scale_boost ?? 1.0;
        const normBoost = rawBoost > 3.2 ? rawBoost / 6.0 : rawBoost;
        const baseSizePx = Math.max(10, Math.min(34, 17.5 * normBoost));
        const trailWindowSec = Math.max(0, cfg.trail_seconds ?? 45);
        const residualDecay = Math.exp(-dt * 3.8);

        const visibles = [];

        for (const [hex, tr] of this.tracks.entries()) {
            // Decay any post-gap turn residual smoothly to zero
            tr.resEastM *= residualDecay;
            tr.resNorthM *= residualDecay;
            if (Math.abs(tr.resEastM) < 0.05) tr.resEastM = 0;
            if (Math.abs(tr.resNorthM) < 0.05) tr.resNorthM = 0;

            let stale = nowSec - tr.lastSeenSec;
            // Skylight outage guard (#24): hold staleness when stream briefly drops so planes don't vanish & respawn
            if (this._sourceDownAtSec !== null) {
                const downFor = nowSec - this._sourceDownAtSec;
                stale = Math.max(0, stale - downFor);
                if (nowSec - tr.lastSeenSec > 90.0) {
                    this.tracks.delete(hex);
                    continue;
                }
            }
            if (stale > STALE_SEC) {
                this.tracks.delete(hex);
                if (this.selectedHex === hex) this.selectedHex = null;
                continue;
            }

            // Smooth spawn fade-in & stale fade-out (matches cpaczek/skylight renderer.ts)
            const targetLife = stale > STALE_SEC * 0.55 ? 0.0 : 1.0;
            tr.life += (targetLife - tr.life) * Math.min(1, dt * 3.5);
            if (tr.life < 0.015) continue;

            const sample = this._sampleTrack(tr, renderSec);
            if (!sample) continue;

            const rangeMi = Math.hypot(sample.eastM, sample.northM) / MI_TO_M;
            if (rangeMi > maxRangeMi * 1.12) continue;

            const projected = this._projectSamplePoint(
                sample.eastM,
                sample.northM,
                sample.upM,
                sample.trackDeg ?? tr.data.heading,
                mode,
                projOpts
            );

            const edgeFade = mode === 'sky'
                ? clamp01(projected.sky.elevDeg / 6.0) * clamp01((maxRangeMi * 1.06 - rangeMi) / (maxRangeMi * 0.16))
                : clamp01((maxRangeMi * 1.06 - rangeMi) / (maxRangeMi * 0.16));

            const alpha = clamp01(edgeFade) * tr.life * brightness;
            if (alpha < 0.02) continue;

            const rawHeadingRad = this._computeScreenHeading(tr, sample, renderSec, mode, projOpts);
            if (tr.headingSmoothRad == null) {
                tr.headingSmoothRad = rawHeadingRad;
            } else {
                tr.headingSmoothRad = shortestArcEaseRad(tr.headingSmoothRad, rawHeadingRad, Math.min(1, dt * 6.0));
            }

            const isActive = hex === this.hoveredHex || hex === this.selectedHex;
            const targetHover = isActive ? 1.45 : 1.0;
            tr.hoverScale += (targetHover - tr.hoverScale) * Math.min(1, dt * 8.0);

            const slantScale = mode === 'map' ? 1.0 : computeSlantScale(projected.sky.slantM);
            const emergency = ['7500', '7600', '7700'].includes(tr.data.squawk);
            const rgb = altitudeToRgb(sample.altFt, emergency);

            visibles.push({
                tr,
                sample,
                projected,
                rangeMi,
                screenAngleRad: tr.headingSmoothRad,
                slantScale,
                hoverScale: tr.hoverScale,
                isActive,
                alpha,
                rgb,
                emergency,
            });
        }

        // Paint farthest first so nearest aircraft paint crisply on top (Skylight painter's order)
        visibles.sort((a, b) => b.rangeMi - a.rangeMi);

        this.lastPickables = visibles.map((v) => ({
            hex: v.tr.hex,
            x: v.projected.x,
            y: v.projected.y,
        }));

        // 1. Plausible Destination Rays & Real-Fix Polyline Comet Trails underneath aircraft
        for (const v of visibles) {
            if (cfg.show_dest_arc !== false && v.tr.data.dest_bearing != null) {
                this._drawDestinationArc(ctx, v, mode, projOpts);
            }
            if (trailWindowSec > 0) {
                this._drawTrajectoryTrail(ctx, v, renderSec, trailWindowSec, mode, projOpts, style, cfg, baseSizePx, astronomy, trueBlack);
            }
        }

        // 2. Distortion-Free Aircraft Glyphs / Planforms
        for (const v of visibles) {
            const res = drawPlanformAircraft(ctx, {
                x: v.projected.x,
                y: v.projected.y,
                screenAngleRad: v.screenAngleRad,
                ac: v.tr.data,
                lockedFamily: v.tr.lockedFamily,
                baseSizePx,
                slantScale: v.slantScale,
                hoverScale: v.hoverScale,
                isActive: v.isActive,
                alpha: v.alpha,
                elapsedSec: this._elapsed,
                style,
                nightIntensity,
            });
            v.radiusPx = res.radiusPx;
        }

        // Nearest first for label priority & spotlight banner
        const byNear = [...visibles].reverse();

        // 3. Non-Overlapping Hairline-Leader Typography
        if (cfg.labels && cfg.labels !== 'off') {
            this._drawFlightLabels(ctx, byNear, cfg.labels);
        }

        // 4. Spotlight Detail Banner (pins selected/hovered aircraft, or nearest overhead flight)
        const spotlightTarget = byNear.find((v) => v.tr.hex === this.selectedHex)
            || byNear.find((v) => v.tr.hex === this.hoveredHex)
            || (cfg.show_spotlight !== false && cfg.labels === 'detailed' ? byNear[0] : null);
        if (spotlightTarget) {
            this._drawSpotlightBanner(ctx, spotlightTarget);
        }
    }

    /**
     * Skylight "window to elsewhere": faint tapering vector toward destination.
     * - Rejects directionally implausible routes (e.g. >78° off current heading) so lines NEVER loop backward.
     * - In 'map' mode: crisp straight ray along true destination great-circle bearing.
     * - In 'sky' mode: true 3D forward ray stepped in ground meters (never polar lerpAzimuth spiral hooks!).
     */
    _drawDestinationArc(ctx, v, mode, projOpts) {
        const destAz = v.tr.data.dest_bearing;
        if (destAz == null) return;

        const curTrack = v.sample.trackDeg ?? v.tr.data.heading;
        if (curTrack != null && Number.isFinite(curTrack) && angleDiffDeg(curTrack, destAz) > 78) {
            return;
        }

        const brgRad = destAz * DEG_TO_RAD;
        const pts = [{ x: v.projected.x, y: v.projected.y }];

        if (mode === 'map') {
            const ahead = projectMapMeters(
                v.sample.eastM + Math.sin(brgRad) * 15000,
                v.sample.northM + Math.cos(brgRad) * 15000,
                projOpts
            );
            const dx = ahead.x - v.projected.x;
            const dy = ahead.y - v.projected.y;
            const len = Math.hypot(dx, dy) || 1;
            const rayPx = Math.min(this.w, this.h) * 0.20;
            const steps = 8;
            for (let i = 1; i <= steps; i++) {
                const f = i / steps;
                pts.push({
                    x: v.projected.x + (dx / len) * rayPx * f,
                    y: v.projected.y + (dy / len) * rayPx * f,
                });
            }
        } else {
            // Step forward along the true 3D ray in ENU space and project onto the hemisphere
            const steps = 8;
            const maxAheadM = 36000;
            for (let i = 1; i <= steps; i++) {
                const d = (maxAheadM * i) / steps;
                const p = this._projectSamplePoint(
                    v.sample.eastM + Math.sin(brgRad) * d,
                    v.sample.northM + Math.cos(brgRad) * d,
                    v.sample.upM,
                    destAz,
                    'sky',
                    projOpts
                );
                pts.push({ x: p.x, y: p.y });
            }
        }

        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        for (let i = 1; i < pts.length; i++) {
            const f = i / (pts.length - 1);
            ctx.strokeStyle = rgbStr(v.rgb, (0.32 - f * 0.26) * v.alpha);
            ctx.lineWidth = 1.35 - f * 0.5;
            ctx.setLineDash(f > 0.58 ? [2, 5] : []);
            ctx.beginPath();
            ctx.moveTo(pts[i - 1].x, pts[i - 1].y);
            ctx.lineTo(pts[i].x, pts[i].y);
            ctx.stroke();
        }
        ctx.restore();
    }

    /**
     * Skylight drawTrail(): build the comet polyline directly from real recorded GPS fixes
     * within `windowSec`, starting at the interpolated tail entry and ending at current `v.projected`.
     * Straight flights render with laser-straight trails; turns render only real flight curvature!
     */
    _drawTrajectoryTrail(ctx, v, renderSec, windowSec, mode, projOpts, style, cfg, baseSizePx, astronomy, trueBlack) {
        const hist = v.tr.history;
        if (hist.length < 1) return;

        const tailStartT = renderSec - windowSec;
        const pts = [];

        // Smoothly anchored tail start if history spans back past tailStartT
        if (hist[0].t <= tailStartT) {
            const tailSample = this._sampleTrack(v.tr, tailStartT);
            if (tailSample) {
                const tp = this._projectSamplePoint(tailSample.eastM, tailSample.northM, tailSample.upM, tailSample.trackDeg, mode, projOpts);
                pts.push({ x: tp.x, y: tp.y, age: 1.0 });
            }
        }

        // All real un-extrapolated GPS fixes inside (tailStartT, renderSec]
        for (const s of hist) {
            if (s.t <= tailStartT || s.t >= renderSec) continue;
            const p = this._projectSamplePoint(
                s.eastM + v.tr.resEastM,
                s.northM + v.tr.resNorthM,
                s.upM,
                s.trackDeg,
                mode,
                projOpts
            );
            pts.push({
                x: p.x,
                y: p.y,
                age: clamp01((renderSec - s.t) / Math.max(0.5, windowSec)),
            });
        }

        // Connect cleanly to current live interpolated aircraft head
        pts.push({ x: v.projected.x, y: v.projected.y, age: 0.0 });
        if (pts.length < 2) return;

        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        const isPhotorealContrail =
            style === 'photoreal' && cfg.contrails !== false && (v.tr.data.altitude || 0) >= (cfg.contrail_min_alt_ft || 24000);

        if (isPhotorealContrail) {
            const sunElev = astronomy?.sun_elevation_deg ?? -20;
            const vaporRgb = !trueBlack && sunElev > -3 && sunElev < 14
                ? [255, 198, 152]
                : [228, 238, 255];

            for (let i = 1; i < pts.length; i++) {
                const a = pts[i - 1];
                const b = pts[i];
                const f = 1.0 - b.age;
                const width = (1.6 + (1 - f) * 7.2) * (baseSizePx / 16);
                ctx.strokeStyle = rgbStr(vaporRgb, 0.34 * f * f * v.alpha);
                ctx.lineWidth = width;
                ctx.beginPath();
                ctx.moveTo(a.x, a.y);
                ctx.lineTo(b.x, b.y);
                ctx.stroke();
            }
        } else if (style === 'skylight') {
            const trailRgb = v.isActive ? [255, 255, 255] : v.rgb;
            for (let i = 1; i < pts.length; i++) {
                const a = pts[i - 1];
                const b = pts[i];
                const f = 1.0 - b.age;
                ctx.strokeStyle = rgbStr(trailRgb, 0.55 * f * v.alpha);
                ctx.lineWidth = 0.7 + 2.2 * f * (baseSizePx / 15);
                ctx.beginPath();
                ctx.moveTo(a.x, a.y);
                ctx.lineTo(b.x, b.y);
                ctx.stroke();
            }
        }
        ctx.restore();
    }

    _drawFlightLabels(ctx, nearestFirst, labelMode) {
        const placed = [];
        const maxLabels = Math.min(nearestFirst.length, 10);

        for (let idx = 0; idx < maxLabels; idx++) {
            const v = nearestFirst[idx];
            const d = v.tr.data;
            const prominence = v.isActive ? 1.0 : (0.70 + 0.30 * (1 - idx / Math.max(1, maxLabels)));
            const a = v.alpha * prominence;
            if (a < 0.05) continue;

            const lines = [];
            lines.push({ text: d.callsign || d.hex, title: true });

            const routeCodes = d.origin_iata && d.dest_iata ? `${d.origin_iata} → ${d.dest_iata}` : '';
            const routeCities = d.origin_name && d.dest_name ? `${d.origin_name} → ${d.dest_name}` : '';
            const altFt = Math.round(v.sample.altFt || d.altitude || 0);
            const altStr = altFt >= 18000 ? `FL${Math.round(altFt / 100)}` : `${altFt.toLocaleString()} ft`;

            if (labelMode === 'subtle' && !v.isActive) {
                if (routeCodes) lines.push({ text: routeCodes, route: true });
            } else {
                const sub1 = [d.aircraft_type, altStr, `${Math.round(d.speed || 0)} kt`].filter(Boolean).join('   ');
                if (sub1) lines.push({ text: sub1 });
                if (routeCodes || routeCities) {
                    const baseRoute = (routeCodes && routeCities)
                        ? `${routeCodes} · ${routeCities}`
                        : (routeCodes || routeCities);
                    const distBit = d.miles_to_go > 2 ? ` · ${d.miles_to_go.toLocaleString()} mi` : '';
                    lines.push({ text: baseRoute + distBit, route: true });
                }
            }

            const lh = 16;
            let blockW = 0;
            for (const ln of lines) {
                ctx.font = ln.title
                    ? '500 13.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
                    : '400 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                blockW = Math.max(blockW, ctx.measureText(ln.text).width + 8);
            }
            const blockH = lines.length * lh + 2;
            const gap = (v.radiusPx || 14) * 0.8 + 10;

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
                let b = { x: candidates[0].x, y: candidates[0].y, w: blockW, h: blockH };
                for (let k = 0; k < 8 && (hits(b) || !onScreen(b)); k++) {
                    b = { ...b, y: b.y + lh + 2 };
                }
                chosen = {
                    x: Math.max(8, Math.min(this.w - 8 - blockW, b.x)),
                    y: Math.max(8, Math.min(this.h - 8 - blockH, b.y)),
                    w: blockW,
                    h: blockH,
                };
            }
            placed.push(chosen);

            const anchorX = chosen.x + blockW * 0.5 < v.projected.x ? chosen.x + blockW - 2 : chosen.x - 2;
            const anchorY = Math.max(chosen.y + 4, Math.min(v.projected.y, chosen.y + blockH - 4));

            ctx.save();
            ctx.strokeStyle = v.isActive
                ? `rgba(240, 246, 255, ${0.55 * a})`
                : `rgba(174, 186, 208, ${0.25 * a})`;
            ctx.lineWidth = v.isActive ? 1.3 : 1.0;
            if (v.isActive) ctx.setLineDash([3, 4]);
            ctx.beginPath();
            ctx.moveTo(v.projected.x, v.projected.y);
            ctx.lineTo(anchorX, anchorY);
            ctx.stroke();
            ctx.setLineDash([]);

            ctx.textBaseline = 'top';
            ctx.shadowColor = 'rgba(0, 0, 0, 0.92)';
            ctx.shadowBlur = 6;

            let ty = chosen.y;
            for (const ln of lines) {
                if (ln.title) {
                    ctx.font = '500 13.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                    ctx.fillStyle = `rgba(246, 248, 255, ${a})`;
                } else if (ln.route) {
                    ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                    ctx.fillStyle = `rgba(154, 212, 255, ${0.92 * a})`;
                } else {
                    ctx.font = '400 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                    ctx.fillStyle = `rgba(182, 192, 212, ${0.84 * a})`;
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

        const x = 38;
        const y = this.h - 72;
        const altFt = Math.round(topVisible.sample.altFt || d.altitude || 0);
        const altStr = altFt >= 18000 ? `FL${Math.round(altFt / 100)}` : `${altFt.toLocaleString()} ft`;
        const routePart = d.origin_name && d.dest_name
            ? `${d.origin_iata} (${d.origin_name}) → ${d.dest_iata} (${d.dest_name})`
            : (d.origin_iata && d.dest_iata ? `${d.origin_iata} → ${d.dest_iata}` : '');

        const details = [
            d.airline,
            d.aircraft_type,
            d.registration,
            altStr,
            `${Math.round(d.speed || 0)} kt`,
            routePart,
            d.miles_to_go > 2 ? `${d.miles_to_go.toLocaleString()} mi to go` : '',
        ].filter(Boolean).join('   ·   ');

        ctx.save();
        ctx.shadowColor = 'rgba(0, 0, 0, 0.92)';
        ctx.shadowBlur = 9;
        ctx.font = '300 32px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        ctx.fillStyle = `rgba(245, 247, 255, ${0.96 * a})`;
        ctx.fillText(d.callsign || d.hex, x, y);

        ctx.font = '400 13.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        ctx.fillStyle = `rgba(180, 194, 218, ${0.84 * a})`;
        ctx.fillText(details, x, y + 25);
        ctx.restore();
    }

    _drawCompassAndRings(ctx, cfg, projOpts, brightness) {
        const { cx, cy, fieldRadiusPx, northOffsetDeg, mirrorX, mirrorY } = projOpts;
        ctx.save();
        ctx.strokeStyle = `rgba(120, 165, 220, ${0.22 * brightness})`;
        ctx.fillStyle = `rgba(155, 190, 235, ${0.70 * brightness})`;
        ctx.lineWidth = 1.0;

        const rings = cfg.projection_mode !== 'sky'
            ? [
                [0.33, `${Math.round(projOpts.maxRangeMiles * 0.33)} mi`],
                [0.66, `${Math.round(projOpts.maxRangeMiles * 0.66)} mi`],
                [1.0, `${Math.round(projOpts.maxRangeMiles)} mi`],
            ]
            : [[0.33, '60°'], [0.66, '30°'], [1.0, 'Horizon']];

        for (const [frac, label] of rings) {
            ctx.beginPath();
            ctx.setLineDash(frac === 0.66 ? [] : [2, 7]);
            ctx.arc(cx, cy, fieldRadiusPx * frac, 0, Math.PI * 2);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.font = '500 11px ui-monospace, monospace';
            ctx.fillText(label, cx + 6, cy - fieldRadiusPx * frac + 14);
        }

        // Zenith / center mark
        ctx.beginPath();
        ctx.arc(cx, cy, 2, 0, Math.PI * 2);
        ctx.fill();

        const cardinals = [
            ['N', 0, '#ff5c77'],
            ['E', 90, '#94a3b8'],
            ['S', 180, '#94a3b8'],
            ['W', 270, '#94a3b8'],
        ];
        for (const [lbl, deg, col] of cardinals) {
            const theta = (deg - northOffsetDeg) * DEG_TO_RAD;
            let dx = Math.sin(theta) * fieldRadiusPx;
            let dy = -Math.cos(theta) * fieldRadiusPx;
            if (mirrorX) dx = -dx;
            if (mirrorY) dy = -dy;

            ctx.strokeStyle = col;
            ctx.globalAlpha = 0.28 * brightness;
            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.lineTo(cx + dx, cy + dy);
            ctx.stroke();

            ctx.globalAlpha = 0.78 * brightness;
            ctx.fillStyle = col;
            ctx.font = '400 13px -apple-system, BlinkMacSystemFont, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(lbl, cx + dx * 1.045, cy + dy * 1.045);
        }
        ctx.restore();
    }
}

window.addEventListener('DOMContentLoaded', () => {
    window.__skyProjector = new CeilingProjectorApp();
});
