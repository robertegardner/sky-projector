import * as THREE from '../vendor/three.module.min.js';
import { classifyAirframe, createAircraftModel } from './aircraftFactory.js';
import { formatAircraftType, inferAirlineName } from './aircraftMeta.js';
import { resolveLiveryKey } from './liveries.js';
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
import { altitudeToRgb, computeGlyphRadiusPx, drawPlanformAircraft, rgbStr } from './planformCraft.js';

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
        this.craftCanvas = document.getElementById('craft-canvas');
        this.ctx = this.skyCanvas.getContext('2d');
        this.vignetteEl = document.getElementById('vignette-mask');
        this.toastEl = document.getElementById('toast');
        this.addressBarEl = document.getElementById('address-bar');
        this.addressFormEl = document.getElementById('address-form');
        this.addressInputEl = document.getElementById('address-input');
        this.addressHomeBtn = document.getElementById('address-home-btn');
        this._lastViewpointKey = '';

        // 1. Background WebGL renderer for Full Photorealistic Atmospheric Sky & Volumetric Clouds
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
        this.camera = new THREE.PerspectiveCamera(96, window.innerWidth / Math.max(1, window.innerHeight), 1.2, 42000);
        this.camera.position.set(0, 0, 0);
        this.camera.up.set(0, 0, -1);
        this.camera.lookAt(0, 1000, 0);
        this.skyDome = new SkyDomeSystem(this.scene);
        this.skyDome.stars.visible = false;

        // 3D Runway Spotter World Layer (1:1 meter aircraft, 3D runway tarmac, threshold markings & ALS strobe rabbit)
        this.spotterWorldGroup = new THREE.Group();
        this.spotterWorldGroup.visible = false;
        this.scene.add(this.spotterWorldGroup);
        this.spotterRunwayGroup = new THREE.Group();
        this.spotterWorldGroup.add(this.spotterRunwayGroup);
        this.worldCraftNodes = new Map();
        this._alsRabbitSprites = [];
        this._spotterRunwayKey = '';
        this._spotterLookDir = new THREE.Vector3(1, 0.12, 0).normalize();
        this._spotterFov = 42;
        this._spotterTargetHex = null;
        this._spotterLockSince = 0;
        this._spotterManualOverride = false;
        this._spotterManualAz = 100;
        this._spotterManualEl = 8;
        this._spotterManualFov = null;
        this._spotterDrag = { active: false, moved: false, startX: 0, startY: 0, az0: 0, el0: 0 };

        // 2. Distortion-Free 3D PBR Orthographic Aircraft Renderer (for 'photoreal' mode — zero wide-angle warp!)
        this.craftRenderer = new THREE.WebGLRenderer({
            canvas: this.craftCanvas,
            antialias: true,
            alpha: true,
            powerPreference: 'high-performance',
        });
        this.craftRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        this.craftRenderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.craftRenderer.toneMappingExposure = 1.12;
        this.craftRenderer.outputColorSpace = THREE.SRGBColorSpace;
        this.craftRenderer.setClearColor(0x000000, 0);

        this.craftScene = new THREE.Scene();
        const hw = window.innerWidth * 0.5;
        const hh = window.innerHeight * 0.5;
        this.orthoCamera = new THREE.OrthographicCamera(-hw, hw, hh, -hh, 1, 3000);
        this.orthoCamera.position.set(0, 0, 1000);
        this.orthoCamera.lookAt(0, 0, 0);

        this.craftHemiLight = new THREE.HemisphereLight(0xdce8ff, 0x38465e, 1.25);
        this.craftScene.add(this.craftHemiLight);

        this.craftSunLight = new THREE.DirectionalLight(0xfff4e0, 2.35);
        this.craftSunLight.position.set(400, 350, 520);
        this.craftScene.add(this.craftSunLight);

        this.craftRimLight = new THREE.DirectionalLight(0x9ac5ff, 0.90);
        this.craftRimLight.position.set(-420, -280, -240);
        this.craftScene.add(this.craftRimLight);

        this.craftNodes = new Map();

        // Fixed-Zenith 3D Perspective Camera & Group for Life-Size Ceiling Underbelly Flyover ('flyover' mode)
        this.flyoverCamera = new THREE.PerspectiveCamera(68, window.innerWidth / Math.max(1, window.innerHeight), 1.0, 6000);
        this.flyoverCamera.position.set(0, 0, 0);
        this.flyoverCamera.up.set(0, 0, -1);
        this.flyoverCamera.lookAt(0, 1000, 0);
        this.flyoverGroup = new THREE.Group();
        this.flyoverGroup.visible = false;
        this.craftScene.add(this.flyoverGroup);
        this.flyoverCraftNodes = new Map();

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
            spotter_bearing_deg: 100,
            spotter_auto_track: true,
            spotter_zoom: true,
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

        this.stageEl.addEventListener('mousedown', (e) => {
            if (!this._isSpotterActive() || e.button !== 0) return;
            const curAz = ((Math.atan2(this._spotterLookDir.x, -this._spotterLookDir.z) * (180 / Math.PI)) % 360 + 360) % 360;
            const curEl = Math.asin(THREE.MathUtils.clamp(this._spotterLookDir.y, -0.99, 0.99)) * (180 / Math.PI);
            this._spotterDrag = {
                active: true,
                moved: false,
                startX: e.clientX,
                startY: e.clientY,
                az0: this._spotterManualOverride ? this._spotterManualAz : curAz,
                el0: this._spotterManualOverride ? this._spotterManualEl : curEl,
            };
        });

        window.addEventListener('mousemove', (e) => {
            if (!this._spotterDrag.active) return;
            const dx = e.clientX - this._spotterDrag.startX;
            const dy = e.clientY - this._spotterDrag.startY;
            if (Math.hypot(dx, dy) > 5) {
                this._spotterDrag.moved = true;
                this._spotterManualOverride = true;
                const degPerPx = (this._spotterFov || 42) / Math.max(320, this.h);
                this._spotterManualAz = ((this._spotterDrag.az0 - dx * degPerPx) % 360 + 360) % 360;
                this._spotterManualEl = THREE.MathUtils.clamp(this._spotterDrag.el0 + dy * degPerPx, -6, 87);
            }
        });

        window.addEventListener('mouseup', () => {
            if (this._spotterDrag.active) {
                const wasMoved = this._spotterDrag.moved;
                this._spotterDrag.active = false;
                if (wasMoved) {
                    this._swallowNextClick = true;
                    setTimeout(() => { this._swallowNextClick = false; }, 0);
                }
            }
        });

        this.stageEl.addEventListener('wheel', (e) => {
            if (!this._isSpotterActive()) return;
            e.preventDefault();
            const cur = this._spotterManualFov ?? this._spotterFov ?? 42;
            this._spotterManualFov = THREE.MathUtils.clamp(cur + Math.sign(e.deltaY) * 3.5, 10, 82);
        }, { passive: false });

        this.stageEl.addEventListener('click', (e) => {
            if (this._swallowNextClick) {
                this._swallowNextClick = false;
                return;
            }
            const hit = this._findNearestPickable(e.clientX, e.clientY);
            if (!hit) {
                this.selectedHex = null;
            } else {
                this.selectedHex = this.selectedHex === hit.hex ? null : hit.hex;
                if (this._isSpotterActive() && this.selectedHex) {
                    this._spotterTargetHex = this.selectedHex;
                    this._spotterManualOverride = false;
                }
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
                const order = ['map', 'sky', 'flyover', 'spotter'];
                const cur = this.projectorCfg.projection_mode || 'map';
                const next = order[(order.indexOf(cur) + 1) % order.length];
                const labels = {
                    map: 'Projection: Flat Sky Plan (Straight Paths)',
                    sky: 'Projection: Look-Up Sky Dome',
                    flyover: 'Projection: Life-Size 3D Ceiling Underbelly Flyover',
                    spotter: 'Projection: 3D Horizon Spotter (Monitor View)',
                };
                this._spotterManualOverride = false;
                this._spotterManualFov = null;
                this._pushProjectorPatch({ projection_mode: next }, labels[next]);
            } else if (k === 's') {
                const isFly = this._isFlyoverActive();
                const next = isFly ? 'map' : 'flyover';
                this._pushProjectorPatch(
                    {
                        projection_mode: next,
                        ...(next === 'flyover' ? {
                            visual_style: 'photoreal',
                            sky_mode: 'true_black',
                            min_elevation_deg: 0,
                            trail_seconds: 0,
                            show_spotlight: false,
                        } : {}),
                    },
                    next === 'flyover'
                        ? 'Life-Size 3D Ceiling Flyover ON (Pure Black Ceiling)'
                        : 'Flat Sky Plan Ceiling Mode'
                );
            } else if (e.key === ' ' && this._isSpotterActive()) {
                e.preventDefault();
                this._spotterManualOverride = !this._spotterManualOverride;
                if (!this._spotterManualOverride) this._spotterManualFov = null;
                this._showToast(
                    this._spotterManualOverride ? 'Spotter Free-Look (Drag to pan · Space to Auto-Lock)' : 'Spotter Auto-Lock Engaged',
                    2400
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
                    `${window.location.origin}/control · Keys: S Spotter · V Style · P Mode · B Black/Sky · L Labels · A Address · F Full`,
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

        this.craftRenderer.setSize(this.w, this.h, false);
        this.orthoCamera.left = -this.w * 0.5;
        this.orthoCamera.right = this.w * 0.5;
        this.orthoCamera.top = this.h * 0.5;
        this.orthoCamera.bottom = -this.h * 0.5;
        this.orthoCamera.updateProjectionMatrix();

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
            this._clearAllCraftNodes();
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

    _isSpotterActive() {
        return window.location.pathname === '/spotter' || this.projectorCfg.projection_mode === 'spotter';
    }

    _isFlyoverActive() {
        return !this._isSpotterActive() && this.projectorCfg.projection_mode === 'flyover';
    }

    _applyOpticalTransforms() {
        const cfg = this.projectorCfg;

        if (!this._isSpotterActive()) {
            // WebGL sky dome camera alignment (used when sky_mode == 'full_sky')
            const fov = THREE.MathUtils.clamp(cfg.fov_deg || 96, 40, 145);
            if (Math.abs(this.camera.fov - fov) > 0.05) {
                this.camera.fov = fov;
                this.camera.updateProjectionMatrix();
            }
            this.camera.position.set(0, 0, 0);
            const northRad = THREE.MathUtils.degToRad(cfg.north_offset_deg || 0);
            this.camera.up.set(-Math.sin(northRad), 0, -Math.cos(northRad));
            this.camera.lookAt(0, 1000, 0);
        }

        // Keep stageEl strictly for keystone (mirrorX/mirrorY happen in projection math so text never mirrors backwards!)
        const kx = (cfg.keystone_x || 0) * 35;
        const ky = (cfg.keystone_y || 0) * 35;
        this.stageEl.style.transform = `perspective(1200px) rotateY(${kx}deg) rotateX(${ky}deg)`;

        const feather = this._isSpotterActive() ? 0 : THREE.MathUtils.clamp(cfg.edge_feather ?? 0.12, 0, 0.5);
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

        if (this._isSpotterActive()) {
            this.flyoverGroup.visible = false;
            this._animateSpotter3D(nowMs, dt);
            return;
        }
        if (this.spotterWorldGroup.visible) {
            this.spotterWorldGroup.visible = false;
            this._applyOpticalTransforms();
        }
        if (this._isFlyoverActive()) {
            this._animateCeilingFlyover3D(nowMs, dt);
            return;
        }
        if (this.flyoverGroup.visible) {
            this.flyoverGroup.visible = false;
        }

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
        } else if ((cfg.visual_style || 'skylight') === 'skylight' && trueBlack) {
            // Whisper-quiet dotted concentric range rings & compass ticks (signature skylight.png depth)
            this._drawSkylightWhisperRings(ctx, cfg, projOpts, brightness);
        }

        if (this.latestSky?.airport && this.latestSky?.observer) {
            this._drawAirportRunways(ctx, this.latestSky.airport, this.latestSky.observer, cfg, projOpts, brightness);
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
        const baseSizePx = Math.max(11, Math.min(38, 21.5 * normBoost));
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
                    this._removeCraftNode(hex);
                    continue;
                }
            }
            if (stale > STALE_SEC) {
                this.tracks.delete(hex);
                this._removeCraftNode(hex);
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
            let turnRateRadSec = 0;
            if (tr.headingSmoothRad == null) {
                tr.headingSmoothRad = rawHeadingRad;
            } else {
                const prevH = tr.headingSmoothRad;
                tr.headingSmoothRad = shortestArcEaseRad(prevH, rawHeadingRad, Math.min(1, dt * 6.0));
                const deltaH = ((tr.headingSmoothRad - prevH + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
                turnRateRadSec = deltaH / Math.max(0.004, dt);
            }

            // Smooth 3D roll bank into turns (+/- 25 deg) & climb/descent pitch (+/- 6 deg)
            const targetBank = THREE.MathUtils.clamp(turnRateRadSec * 2.8, -0.44, 0.44);
            tr.bankRad = (tr.bankRad || 0) + (targetBank - (tr.bankRad || 0)) * Math.min(1, dt * 3.0);
            const targetPitch = THREE.MathUtils.clamp(((tr.data.vert_rate || 0) / 2500) * 0.10, -0.10, 0.10);
            tr.pitchRad = (tr.pitchRad || 0) + (targetPitch - (tr.pitchRad || 0)) * Math.min(1, dt * 3.0);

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

        // 2. Distortion-Free Aircraft Rendering:
        //    - 'skylight': Authentic cpaczek/skylight X-Ray Stencil Glyphs on 2D canvas
        //    - 'photoreal': True 3D PBR Sculpted Underside Airframes via WebGL OrthographicCamera
        if (style === 'photoreal') {
            this.craftCanvas.style.visibility = 'visible';
            for (const v of visibles) {
                v.radiusPx = computeGlyphRadiusPx(v.tr.data, v.tr.lockedFamily, baseSizePx, v.slantScale, v.hoverScale) * 1.15;
            }
            this._renderPhotoreal3DAircraft(visibles, dt, baseSizePx, nightIntensity, brightness, astronomy, projOpts);
        } else {
            this.craftCanvas.style.visibility = 'hidden';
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
                });
                v.radiusPx = res.radiusPx;
            }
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

    _clearAllCraftNodes() {
        for (const hex of Array.from(this.craftNodes.keys())) {
            this._removeCraftNode(hex);
        }
        for (const hex of Array.from(this.worldCraftNodes.keys())) {
            this._removeCraftNode(hex);
        }
        for (const hex of Array.from(this.flyoverCraftNodes.keys())) {
            this._removeCraftNode(hex);
        }
    }

    _removeCraftNode(hex) {
        const entry = this.craftNodes.get(hex);
        if (entry) {
            this.craftScene.remove(entry.screenPivot);
            this.craftNodes.delete(hex);
        }
        const wEntry = this.worldCraftNodes.get(hex);
        if (wEntry) {
            this.spotterWorldGroup.remove(wEntry.model.root);
            this.worldCraftNodes.delete(hex);
        }
        const fEntry = this.flyoverCraftNodes.get(hex);
        if (fEntry) {
            this.flyoverGroup.remove(fEntry.model.root);
            this.flyoverCraftNodes.delete(hex);
        }
    }

    _ensureFlyoverCraftNode(tr) {
        const liveryKey = resolveLiveryKey(tr.data.callsign, tr.data.airline, tr.hex);
        const modelKey = `${tr.lockedFamily}|${liveryKey}|${tr.data.aircraft_type || ''}`;
        let entry = this.flyoverCraftNodes.get(tr.hex);
        if (entry && entry.modelKey !== modelKey) {
            this.flyoverGroup.remove(entry.model.root);
            this.flyoverCraftNodes.delete(tr.hex);
            entry = null;
        }
        if (!entry) {
            const model = createAircraftModel(tr.data, tr.lockedFamily);
            this.flyoverGroup.add(model.root);
            entry = { model, modelKey };
            this.flyoverCraftNodes.set(tr.hex, entry);
        }
        return entry;
    }

    _ensureWorldCraftNode(tr) {
        const liveryKey = resolveLiveryKey(tr.data.callsign, tr.data.airline, tr.hex);
        const modelKey = `${tr.lockedFamily}|${liveryKey}|${tr.data.aircraft_type || ''}`;
        let entry = this.worldCraftNodes.get(tr.hex);
        if (entry && entry.modelKey !== modelKey) {
            this.spotterWorldGroup.remove(entry.model.root);
            this.worldCraftNodes.delete(tr.hex);
            entry = null;
        }
        if (!entry) {
            const model = createAircraftModel(tr.data, tr.lockedFamily);
            this.spotterWorldGroup.add(model.root);
            entry = { model, modelKey };
            this.worldCraftNodes.set(tr.hex, entry);
        }
        return entry;
    }

    _ensureCraftNode(tr) {
        const liveryKey = resolveLiveryKey(tr.data.callsign, tr.data.airline, tr.hex);
        const modelKey = `${tr.lockedFamily}|${liveryKey}|${tr.data.aircraft_type || ''}`;
        let entry = this.craftNodes.get(tr.hex);
        if (entry && entry.modelKey !== modelKey) {
            this._removeCraftNode(tr.hex);
            entry = null;
        }
        if (!entry) {
            const model = createAircraftModel(tr.data, tr.lockedFamily);

            // Rigid SO(3) belly-to-camera mount:
            //   attitudePivot (3D roll/pitch in body frame)
            //   -> flipY (PI) -> flipX (-PI/2) -> screenPivot (screen heading & pixel XY)
            // Maps aircraft belly (-Y) -> +Z (facing viewer) and aircraft nose (-Z) -> +Y (screen up at rotZ=0)!
            const attitudePivot = new THREE.Group();
            attitudePivot.add(model.root);

            const flipY = new THREE.Group();
            flipY.rotation.y = Math.PI;
            flipY.add(attitudePivot);

            const flipX = new THREE.Group();
            flipX.rotation.x = -Math.PI / 2;
            flipX.add(flipY);

            const screenPivot = new THREE.Group();
            screenPivot.add(flipX);
            this.craftScene.add(screenPivot);

            entry = { screenPivot, attitudePivot, model, modelKey };
            this.craftNodes.set(tr.hex, entry);
        }
        return entry;
    }

    _renderPhotoreal3DAircraft(visibles, dt, baseSizePx, nightIntensity, brightness, astronomy, projOpts) {
        // Position 3D directional sunlight to match real sky sun/moon azimuth & elevation
        const sunAz = ((astronomy?.sun_azimuth_deg ?? 210) - (projOpts.northOffsetDeg || 0)) * DEG_TO_RAD;
        const sunEl = Math.max(14, Math.abs(astronomy?.sun_elevation_deg ?? 32)) * DEG_TO_RAD;
        let lx = Math.sin(sunAz) * Math.cos(sunEl);
        let ly = Math.cos(sunAz) * Math.cos(sunEl);
        if (projOpts.mirrorX) lx = -lx;
        if (projOpts.mirrorY) ly = -ly;
        const lz = Math.sin(sunEl) * 0.9 + 0.35;
        this.craftSunLight.position.set(lx * 600, ly * 600, lz * 600);

        const dayFactor = 1.0 - nightIntensity;
        this.craftSunLight.intensity = (0.95 + 1.65 * dayFactor) * brightness;
        this.craftHemiLight.intensity = (0.95 + 0.55 * dayFactor) * brightness;
        this.craftRimLight.intensity = (0.95 + 0.25 * nightIntensity) * brightness;

        const activeSet = new Set();
        for (let i = 0; i < visibles.length; i++) {
            const v = visibles[i];
            activeSet.add(v.tr.hex);
            const entry = this._ensureCraftNode(v.tr);
            entry.screenPivot.visible = true;

            // Exact distortion-free screen coordinates in Orthographic pixel space
            const wx = v.projected.x - this.w * 0.5;
            const wy = this.h * 0.5 - v.projected.y;
            const wz = i * 4.0;
            entry.screenPivot.position.set(wx, wy, wz);
            entry.screenPivot.rotation.z = -(v.screenAngleRad + Math.PI * 2 * 0.25);

            // Scale real meters -> screen pixels (with gentle floor so light GA props stay detailed)
            const pxPerM = (baseSizePx * 1.18 * v.slantScale * v.hoverScale) / 18.0;
            const minSpanPx = 18.0 * v.hoverScale;
            const effScale = Math.max(pxPerM, minSpanPx / Math.max(10, entry.model.span || 35));
            entry.screenPivot.scale.setScalar(effScale);

            entry.attitudePivot.rotation.z = -(v.tr.bankRad || 0);
            entry.attitudePivot.rotation.x = v.tr.pitchRad || 0;

            entry.model.updateEffects(dt, this._elapsed, v.sample.altFt, nightIntensity, v.alpha);
        }

        for (const [hex, entry] of this.craftNodes.entries()) {
            if (!activeSet.has(hex)) {
                entry.screenPivot.visible = false;
            }
        }

        this.craftRenderer.render(this.craftScene, this.orthoCamera);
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

            const typeDisplay = formatAircraftType(d.aircraft_type);
            const routeCodes = d.origin_iata && d.dest_iata ? `${d.origin_iata} → ${d.dest_iata}` : '';
            const routeCities = d.origin_name && d.dest_name ? `${d.origin_name} → ${d.dest_name}` : '';
            const altFt = Math.round(v.sample.altFt || d.altitude || 0);
            const altStr = altFt >= 18000 ? `FL${Math.round(altFt / 100)}` : `${altFt.toLocaleString()} ft`;

            if (labelMode === 'subtle' && !v.isActive) {
                if (routeCodes) lines.push({ text: routeCodes, route: true });
            } else {
                const sub1 = [typeDisplay, altStr, `${Math.round(d.speed || 0)} kt`].filter(Boolean).join('   ');
                if (sub1) lines.push({ text: sub1 });
                if (routeCodes || routeCities) {
                    const baseRoute = (routeCodes && routeCities)
                        ? `${routeCodes} · ${routeCities}`
                        : (routeCodes || routeCities);
                    const distBit = d.miles_to_go > 2 ? ` · ${d.miles_to_go.toLocaleString()} mi to go` : '';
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
            const dirX = anchorX - v.projected.x;
            const dirY = anchorY - v.projected.y;
            const dirLen = Math.hypot(dirX, dirY) || 1;
            const startOffset = Math.min(dirLen * 0.6, (v.radiusPx || 14) + 3);
            const startX = v.projected.x + (dirX / dirLen) * startOffset;
            const startY = v.projected.y + (dirY / dirLen) * startOffset;

            ctx.save();
            ctx.strokeStyle = v.isActive
                ? `rgba(240, 246, 255, ${0.55 * a})`
                : `rgba(174, 182, 198, ${0.22 * a})`;
            ctx.lineWidth = v.isActive ? 1.3 : 1.0;
            if (v.isActive) ctx.setLineDash([3, 4]);
            ctx.beginPath();
            ctx.moveTo(startX, startY);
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
                    ctx.fillStyle = `rgba(245, 247, 255, ${a})`;
                } else if (ln.route) {
                    ctx.font = '400 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                    ctx.fillStyle = `rgba(192, 204, 224, ${0.86 * a})`;
                } else {
                    ctx.font = '400 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                    ctx.fillStyle = `rgba(174, 182, 198, ${0.80 * a})`;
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
            inferAirlineName(d.callsign, d.airline),
            formatAircraftType(d.aircraft_type),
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

    _drawAirportRunways(ctx, ap, obs, cfg, projOpts, brightness) {
        const mode = cfg.projection_mode || 'map';
        const pxPerM = projOpts.fieldRadiusPx / Math.max(1000, projOpts.maxRangeMiles * MI_TO_M);
        let cx = 0;
        let cy = 0;
        let n = 0;

        for (const r of ap.runways || []) {
            const eA = (r.le[1] - obs.lon) * Math.cos(obs.lat * DEG_TO_RAD) * 111320;
            const nA = (r.le[0] - obs.lat) * 110540;
            const eB = (r.he[1] - obs.lon) * Math.cos(obs.lat * DEG_TO_RAD) * 111320;
            const nB = (r.he[0] - obs.lat) * 110540;
            const a = this._projectSamplePoint(eA, nA, 15, 0, mode, projOpts);
            const b = this._projectSamplePoint(eB, nB, 15, 0, mode, projOpts);
            const wpx = Math.max(2.5, (r.widthFt || 150) * 0.3048 * pxPerM * 1.4);

            ctx.save();
            ctx.lineCap = 'butt';
            ctx.strokeStyle = `rgba(150, 180, 220, ${0.16 * brightness})`;
            ctx.lineWidth = wpx;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();

            ctx.strokeStyle = `rgba(210, 226, 255, ${0.22 * brightness})`;
            ctx.lineWidth = 1;
            ctx.setLineDash([6, 6]);
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
            ctx.restore();

            cx += (a.x + b.x) * 0.5;
            cy += (a.y + b.y) * 0.5;
            n++;
        }

        if (n > 0) {
            cx /= n;
            cy /= n;
            ctx.save();
            ctx.font = '300 13px Inter, system-ui, -apple-system, sans-serif';
            ctx.fillStyle = `rgba(150, 180, 220, ${0.48 * brightness})`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            try { ctx.letterSpacing = '4px'; } catch { /* noop */ }
            ctx.fillText(ap.name, cx, cy);
            try { ctx.letterSpacing = '0px'; } catch { /* noop */ }
            ctx.restore();
        }
    }

    _drawSkylightWhisperRings(ctx, cfg, projOpts, brightness) {
        const { cx, cy, fieldRadiusPx, northOffsetDeg, mirrorX, mirrorY } = projOpts;
        ctx.save();
        ctx.strokeStyle = `rgba(58, 66, 86, ${0.46 * brightness})`;
        ctx.lineWidth = 1.0;
        ctx.setLineDash([2, 7]);
        const rMi = projOpts.maxRangeMiles || 6;
        const stepMi = rMi <= 10 ? 1 : (rMi <= 20 ? 2 : 5);
        for (let m = stepMi; m <= Math.floor(rMi); m += stepMi) {
            ctx.beginPath();
            ctx.arc(cx, cy, fieldRadiusPx * (m / rMi), 0, Math.PI * 2);
            ctx.stroke();
        }
        ctx.setLineDash([]);

        // Tiny zenith center dot
        ctx.fillStyle = `rgba(58, 66, 86, ${0.65 * brightness})`;
        ctx.beginPath();
        ctx.arc(cx, cy, 2, 0, Math.PI * 2);
        ctx.fill();

        // Whisper-quiet N / E / S / W edge letters (matches skylight.png)
        ctx.font = '300 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        ctx.fillStyle = `rgba(174, 182, 198, ${0.28 * brightness})`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        for (const [lbl, deg] of [['N', 0], ['E', 90], ['S', 180], ['W', 270]]) {
            const theta = (deg - northOffsetDeg) * DEG_TO_RAD;
            let dx = Math.sin(theta) * fieldRadiusPx * 1.025;
            let dy = -Math.cos(theta) * fieldRadiusPx * 1.025;
            if (mirrorX) dx = -dx;
            if (mirrorY) dy = -dy;
            ctx.fillText(lbl, cx + dx, cy + dy);
        }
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

    // ── Fixed-Zenith Life-Size 3D Ceiling Underbelly Flyover Mode ('flyover') ────────────

    _animateCeilingFlyover3D(nowMs, dt) {
        const cfg = this.projectorCfg;
        const astronomy = this.latestSky?.astronomy;
        const weather = this.latestSky?.weather;
        const obsElevFt = this.latestSky?.observer?.elev_ft || 0;
        const trueBlack = cfg.sky_mode === 'true_black';
        const brightness = cfg.brightness ?? 1.0;
        const sunElev = astronomy?.sun_elevation_deg ?? -25.0;
        const nightIntensity = trueBlack ? 1.0 : THREE.MathUtils.clamp((-sunElev + 10.0) / 22.0, 0.0, 1.0);

        // 1. Background: Pure #000000 Black Ceiling (invisible projector border!) or Zenith Overhead Clouds
        this.skyDome.update(this._elapsed, astronomy, weather, cfg);
        this.skyDome.stars.visible = false;
        this.glCanvas.style.visibility = trueBlack ? 'hidden' : 'visible';
        if (!trueBlack) {
            this.renderer.render(this.scene, this.camera);
        }

        // 2. Middle Layer (#sky-canvas): Whisper-faint twinkling stars BEHIND the opaque 3D aircraft!
        const ctx = this.ctx;
        ctx.clearRect(0, 0, this.w, this.h);

        const vFov = THREE.MathUtils.clamp(cfg.fov_deg || 68, 42, 115);
        const projOpts = {
            cx: this.w * 0.5,
            cy: this.h * 0.5,
            fieldRadiusPx: Math.min(this.w, this.h) * 0.47,
            northOffsetDeg: cfg.north_offset_deg || 0,
            mirrorX: Boolean(cfg.mirror_x),
            mirrorY: Boolean(cfg.mirror_y),
            fovDeg: vFov,
            maxRangeMiles: cfg.max_range_miles || 2.2,
        };
        this._drawCelestialSky(ctx, astronomy, cfg, projOpts, brightness, nightIntensity, trueBlack);

        if (cfg.calibration_grid) {
            this._drawCompassAndRings(ctx, cfg, projOpts, brightness);
        }

        // 3. Top Layer (#craft-canvas, alpha: true): Fixed-Zenith 3D Perspective Camera looking STRAIGHT UP (+Y)
        this.craftCanvas.style.visibility = 'visible';
        this.flyoverGroup.visible = true;
        for (const e of this.craftNodes.values()) {
            e.screenPivot.visible = false;
        }

        const aspect = this.w / Math.max(1, this.h);
        if (Math.abs(this.flyoverCamera.fov - vFov) > 0.05 || Math.abs(this.flyoverCamera.aspect - aspect) > 0.001) {
            this.flyoverCamera.fov = vFov;
            this.flyoverCamera.aspect = aspect;
            this.flyoverCamera.updateProjectionMatrix();
        }
        this.flyoverCamera.position.set(0, 0, 0);
        this.flyoverCamera.up.set(0, 0, -1);
        this.flyoverCamera.lookAt(0, 1000, 0);

        // Dramatic ground-bounce + raking underside architectural PBR lighting on pure black ceiling
        this.craftSunLight.position.set(-280, -440, -220);
        this.craftRimLight.position.set(360, -190, 260);
        if (trueBlack) {
            this.craftSunLight.intensity = 2.05 * brightness;
            this.craftRimLight.intensity = 1.10 * brightness;
            this.craftHemiLight.intensity = 0.62 * brightness;
        } else {
            const dayFactor = 1.0 - nightIntensity;
            this.craftSunLight.intensity = (1.65 + 1.15 * dayFactor) * brightness;
            this.craftRimLight.intensity = 0.95 * brightness;
            this.craftHemiLight.intensity = (0.75 + 0.45 * dayFactor) * brightness;
        }

        // Ceiling corridor mapping:
        //   - At ~180 ft (55 m) AGL on short final and scale_boost=1.0, visual height y3 ≈ 56 m,
        //     so a 35.8 m Boeing 737 spans ~45-50% of the ceiling overhead!
        //   - Horizontal ground corridor (~750 m half-width at max_range_miles=2.2) maps across the
        //     ceiling cone so a 140 kt landing jet glides smoothly across your ceiling for ~16-18s
        //     with full 3D perspective foreshortening (nose/gear/headlights entering -> massive belly overhead -> tail/exhaust exiting)!
        const rawBoost = cfg.scale_boost ?? 1.0;
        const scaleMult = THREE.MathUtils.clamp(rawBoost > 3.2 ? rawBoost / 6.0 : rawBoost, 0.4, 2.8);
        const halfVRad = (vFov * 0.5) * DEG_TO_RAD;
        const diagTan = Math.hypot(Math.tan(halfVRad) * aspect, Math.tan(halfVRad));
        const refY = 58.0 / scaleMult;
        const ceilDiagM = refY * diagTan;
        const corridorHalfM = Math.max(420, Math.min(8000, (cfg.max_range_miles || 2.2) * 355));
        const horizScale = ceilDiagM / corridorHalfM;

        const northRad = (cfg.north_offset_deg || 0) * DEG_TO_RAD;
        const cosN = Math.cos(northRad);
        const sinN = Math.sin(northRad);
        const mx = Boolean(cfg.mirror_x);
        const my = Boolean(cfg.mirror_y);

        const nowSec = nowMs * 0.001;
        const renderSec = nowSec - RENDER_DELAY_SEC;
        const activeHexes = new Set();
        const labelTargets = [];

        for (const [hex, tr] of this.tracks.entries()) {
            let stale = nowSec - tr.lastSeenSec;
            if (this._sourceDownAtSec !== null) {
                stale = Math.max(0, stale - (nowSec - this._sourceDownAtSec));
            }
            if (stale > STALE_SEC) {
                this.tracks.delete(hex);
                this._removeCraftNode(hex);
                if (this.selectedHex === hex) this.selectedHex = null;
                continue;
            }

            const sample = this._sampleTrack(tr, renderSec);
            if (!sample) continue;
            const groundDistM = Math.hypot(sample.eastM, sample.northM);
            if (groundDistM > corridorHalfM * 1.45) continue;

            const aglM = Math.max(12, sample.upM);
            const aglFt = aglM / 0.3048;
            const y3 = (56.0 * Math.pow(Math.max(36, aglM) / 56.0, 0.56)) / scaleMult;

            // Rotate & mirror ground meters into ceiling-aligned coordinates (+screenRight, +screenUp)
            let sRight = (sample.eastM * cosN - sample.northM * sinN) * horizScale;
            let sUp = (sample.eastM * sinN + sample.northM * cosN) * horizScale;
            if (mx) sRight = -sRight;
            if (my) sUp = -sUp;

            // Camera at (0,0,0) looking +Y with up=(0,0,-1) has +screenRight = -worldX and +screenUp = -worldZ
            const worldX = -sRight;
            const worldZ = -sUp;

            // Check if within or near the ceiling frustum
            const maxX = y3 * Math.tan(halfVRad) * aspect * 1.38;
            const maxZ = y3 * Math.tan(halfVRad) * 1.38;
            if (Math.abs(worldX) > maxX + 26 || Math.abs(worldZ) > maxZ + 26) continue;

            activeHexes.add(hex);
            const fEntry = this._ensureFlyoverCraftNode(tr);
            fEntry.model.root.visible = true;
            fEntry.model.root.position.set(worldX, y3, worldZ);

            const rawHdg = sample.trackDeg ?? tr.data.heading ?? 0;
            if (tr.flyHdgDeg == null) {
                tr.flyHdgDeg = rawHdg;
            } else {
                const diff = ((rawHdg - tr.flyHdgDeg + 540) % 360) - 180;
                const step = diff * Math.min(1, dt * 4.5);
                tr.flyHdgDeg = (tr.flyHdgDeg + step + 360) % 360;
                const turnRateDps = step / Math.max(0.005, dt);
                const targetBank = THREE.MathUtils.clamp(turnRateDps * 0.018, -0.42, 0.42);
                tr.bankRad = (tr.bankRad || 0) + (targetBank - (tr.bankRad || 0)) * Math.min(1, dt * 3.0);
            }

            // Transform true heading vector through the exact same ceiling rotation & mirror so nose never crabs!
            const hRad = tr.flyHdgDeg * DEG_TO_RAD;
            let hrx = Math.sin(hRad) * cosN - Math.cos(hRad) * sinN;
            let hry = Math.sin(hRad) * sinN + Math.cos(hRad) * cosN;
            if (mx) hrx = -hrx;
            if (my) hry = -hry;
            const yawRad = Math.atan2(hrx, hry);

            // Realistic nose-up approach deck angle (+3° on final glideslope)
            const vr = tr.data.vert_rate || 0;
            let targetPitch = THREE.MathUtils.clamp((vr / 2500) * 0.10, -0.08, 0.10);
            if (aglFt < 3200 && vr <= -80) {
                targetPitch = aglFt < 140 ? 0.075 : 0.048;
            }
            tr.pitchRad = (tr.pitchRad || 0) + (targetPitch - (tr.pitchRad || 0)) * Math.min(1, dt * 2.8);

            const bankSign = (mx !== my) ? 1 : -1;
            fEntry.model.root.rotation.set(tr.pitchRad, yawRad, bankSign * (tr.bankRad || 0), 'YXZ');

            const edgeFrac = Math.max(
                Math.abs(worldX) / Math.max(1, y3 * Math.tan(halfVRad) * aspect),
                Math.abs(worldZ) / Math.max(1, y3 * Math.tan(halfVRad))
            );
            const edgeAlpha = clamp01((1.22 - edgeFrac) / 0.34) * brightness;
            fEntry.model.updateEffects(
                dt,
                this._elapsed,
                sample.altFt || (obsElevFt + aglFt),
                nightIntensity,
                edgeAlpha,
                aglFt,
                true
            );

            labelTargets.push({
                hex,
                tr,
                aglFt,
                y3,
                span: fEntry.model.span || 35.8,
                pos3: fEntry.model.root.position.clone(),
                alpha: edgeAlpha,
            });
        }

        for (const [hex, fEntry] of this.flyoverCraftNodes.entries()) {
            if (!activeHexes.has(hex)) {
                fEntry.model.root.visible = false;
            }
        }

        this.craftRenderer.render(this.craftScene, this.flyoverCamera);

        // 4. Optional subtle ceiling typography tucked beside the wingtip (press L for OFF = pure aircraft-only!)
        this.flyoverCamera.updateMatrixWorld();
        const pickables = [];
        const pxPerRad = (this.h * 0.5) / Math.max(0.1, Math.tan(halfVRad));

        for (const item of labelTargets) {
            const ndc = item.pos3.clone().project(this.flyoverCamera);
            if (ndc.z > 1.0 || ndc.z < -1.0) continue;
            const sx = (ndc.x * 0.5 + 0.5) * this.w;
            const sy = (-ndc.y * 0.5 + 0.5) * this.h;
            pickables.push({ hex: item.hex, x: sx, y: sy });

            if (!cfg.labels || cfg.labels === 'off' || item.alpha < 0.08) continue;

            const slant3 = item.pos3.length();
            const wingRadiusPx = ((item.span * 0.52) / Math.max(18, slant3)) * pxPerRad;
            const ac = item.tr.data;
            const cs = ac.callsign || item.hex;
            const typeName = formatAircraftType(ac.aircraft_type) || ac.aircraft_type || '';
            const altStr = item.aglFt < 18000
                ? `${Math.round(item.aglFt).toLocaleString()} ft`
                : `FL${Math.round(item.aglFt / 100)}`;

            const lx = sx + Math.min(wingRadiusPx * 0.72 + 16, this.w * 0.24);
            const ly = sy + Math.min(wingRadiusPx * 0.42 + 12, this.h * 0.20);
            if (lx < 16 || lx > this.w - 130 || ly < 20 || ly > this.h - 28) continue;

            ctx.save();
            ctx.globalAlpha = 0.78 * item.alpha;
            ctx.shadowColor = 'rgba(0,0,0,0.95)';
            ctx.shadowBlur = 6;
            ctx.font = '500 13px Inter, -apple-system, BlinkMacSystemFont, sans-serif';
            ctx.fillStyle = '#e8eef8';
            ctx.fillText(cs, lx, ly);

            const subParts = [
                typeName,
                altStr,
                ac.speed ? `${Math.round(ac.speed)} kt` : '',
                (cfg.labels === 'detailed' && ac.origin_iata && ac.dest_iata) ? `${ac.origin_iata} → ${ac.dest_iata}` : '',
            ].filter(Boolean);
            ctx.font = '400 11px Inter, -apple-system, BlinkMacSystemFont, sans-serif';
            ctx.fillStyle = 'rgba(168, 182, 204, 0.86)';
            ctx.fillText(subParts.join('  ·  '), lx, ly + 15);
            ctx.restore();
        }
        this.lastPickables = pickables;
    }

    // ── 3D Perspective Runway Spotter Mode (First-Person Approach Threshold View) ─────────

    _syncSpotterRunways(airport, observer) {
        const key = airport && observer
            ? `${airport.icao || airport.name}:${observer.lat.toFixed(4)},${observer.lon.toFixed(4)}`
            : 'none';
        if (this._spotterRunwayKey === key) return;
        this._spotterRunwayKey = key;

        while (this.spotterRunwayGroup.children.length) {
            this.spotterRunwayGroup.remove(this.spotterRunwayGroup.children[0]);
        }
        this._alsRabbitSprites = [];
        if (!airport || !observer || !Array.isArray(airport.runways)) return;

        const cosLat = Math.cos(observer.lat * DEG_TO_RAD);
        const toXZ = (lat, lon) => ({
            x: (lon - observer.lon) * cosLat * 111320,
            z: -(lat - observer.lat) * 110540,
        });

        const asphaltMat = new THREE.MeshStandardMaterial({ color: 0x1a202a, roughness: 0.9, metalness: 0.08 });
        const stripeMat = new THREE.MeshBasicMaterial({ color: 0xdbe4f0 });
        const lightTex = (() => {
            const c = document.createElement('canvas');
            c.width = 64;
            c.height = 64;
            const g = c.getContext('2d');
            const gr = g.createRadialGradient(32, 32, 1, 32, 32, 30);
            gr.addColorStop(0, 'rgba(255,255,255,1)');
            gr.addColorStop(0.22, 'rgba(255,255,255,0.75)');
            gr.addColorStop(1, 'rgba(255,255,255,0)');
            g.fillStyle = gr;
            g.fillRect(0, 0, 64, 64);
            return new THREE.CanvasTexture(c);
        })();

        const makeGroundLight = (hexColor, scale) => {
            const sm = new THREE.SpriteMaterial({
                map: lightTex,
                color: hexColor,
                transparent: true,
                blending: THREE.AdditiveBlending,
                depthWrite: false,
            });
            const sp = new THREE.Sprite(sm);
            sp.scale.set(scale, scale, 1);
            return sp;
        };

        let nearestThresh = null;
        let nearestDist = Infinity;

        for (const rwy of airport.runways) {
            if (!Array.isArray(rwy.le) || !Array.isArray(rwy.he)) continue;
            const a = toXZ(rwy.le[0], rwy.le[1]);
            const b = toXZ(rwy.he[0], rwy.he[1]);
            const dx = b.x - a.x;
            const dz = b.z - a.z;
            const lenM = Math.hypot(dx, dz);
            if (lenM < 120) continue;
            const widthM = Math.max(24, (rwy.widthFt || 150) * 0.3048);
            const yaw = Math.atan2(dx, dz);

            const rwyGroup = new THREE.Group();
            rwyGroup.position.set((a.x + b.x) * 0.5, 0.08, (a.z + b.z) * 0.5);
            rwyGroup.rotation.y = yaw;

            const tarmac = new THREE.Mesh(new THREE.PlaneGeometry(widthM, lenM), asphaltMat);
            tarmac.rotation.x = -Math.PI / 2;
            rwyGroup.add(tarmac);

            // Side edge stripes
            for (const s of [-1, 1]) {
                const edge = new THREE.Mesh(new THREE.PlaneGeometry(0.9, lenM - 16), stripeMat);
                edge.rotation.x = -Math.PI / 2;
                edge.position.set(s * (widthM * 0.47), 0.04, 0);
                rwyGroup.add(edge);
            }

            // Dashed centerline planks
            const dashGeo = new THREE.PlaneGeometry(0.95, 34);
            dashGeo.rotateX(-Math.PI / 2);
            for (let z = -lenM * 0.45; z <= lenM * 0.45; z += 64) {
                const dash = new THREE.Mesh(dashGeo, stripeMat);
                dash.position.set(0, 0.05, z);
                rwyGroup.add(dash);
            }

            // Threshold "piano keys" at both ends
            const keyGeo = new THREE.PlaneGeometry(1.7, 28);
            keyGeo.rotateX(-Math.PI / 2);
            for (const endSign of [-1, 1]) {
                for (let x = -widthM * 0.38; x <= widthM * 0.38; x += 3.8) {
                    if (Math.abs(x) < 2.2) continue;
                    const pk = new THREE.Mesh(keyGeo, stripeMat);
                    pk.position.set(x, 0.06, endSign * (lenM * 0.5 - 24));
                    rwyGroup.add(pk);
                }
            }

            // Runway edge lights
            for (let z = -lenM * 0.48; z <= lenM * 0.48; z += 95) {
                for (const s of [-1, 1]) {
                    const el = makeGroundLight(0xfff1d0, 4.2);
                    el.position.set(s * (widthM * 0.5 + 1.2), 0.7, z);
                    rwyGroup.add(el);
                }
            }

            this.spotterRunwayGroup.add(rwyGroup);

            const dA = Math.hypot(a.x, a.z);
            const dB = Math.hypot(b.x, b.z);
            if (dA < nearestDist) {
                nearestDist = dA;
                nearestThresh = { thresh: a, opp: b, widthM };
            }
            if (dB < nearestDist) {
                nearestDist = dB;
                nearestThresh = { thresh: b, opp: a, widthM };
            }
        }

        // Build 3D ALS Approach Lighting Pier + Sequenced Flashing "Rabbit" + 4-box PAPI for the active threshold
        if (nearestThresh && nearestDist < 4200) {
            const { thresh, opp, widthM } = nearestThresh;
            const rwyVecX = opp.x - thresh.x;
            const rwyVecZ = opp.z - thresh.z;
            const rwyLen = Math.hypot(rwyVecX, rwyVecZ) || 1;
            // Unit vector pointing uprange (from threshold back toward approaching aircraft / spotter)
            const upX = -rwyVecX / rwyLen;
            const upZ = -rwyVecZ / rwyLen;
            const rightX = -upZ;
            const rightZ = upX;

            // Green threshold bar
            for (let lat = -widthM * 0.46; lat <= widthM * 0.46; lat += 4.5) {
                const gl = makeGroundLight(0x22ff88, 5.2);
                gl.position.set(thresh.x + rightX * lat, 0.8, thresh.z + rightZ * lat);
                this.spotterRunwayGroup.add(gl);
            }

            // 4-light PAPI box (2 white, 2 red) 300m downrange on left side of touchdown zone
            for (let p = 0; p < 4; p++) {
                const papi = makeGroundLight(p < 2 ? 0xffffff : 0xff2832, 6.5);
                const lat = -widthM * 0.65 - p * 4.2;
                papi.position.set(
                    thresh.x - upX * 290 + rightX * lat,
                    1.1,
                    thresh.z - upZ * 290 + rightZ * lat
                );
                this.spotterRunwayGroup.add(papi);
            }

            // ALS approach crossbars + sequenced strobe "rabbit" stations from 820m uprange -> threshold
            const stations = 14;
            for (let i = stations; i >= 1; i--) {
                const distM = i * 58;
                const cx = thresh.x + upX * distM;
                const cz = thresh.z + upZ * distM;
                const barCount = (i === 5 || i === 10) ? 5 : 2;
                for (let bIdx = -barCount; bIdx <= barCount; bIdx++) {
                    const steady = makeGroundLight(i <= 3 ? 0xff3b30 : 0xffeed2, 3.6);
                    steady.position.set(cx + rightX * (bIdx * 2.2), 1.0, cz + rightZ * (bIdx * 2.2));
                    steady.material.opacity = 0.72;
                    this.spotterRunwayGroup.add(steady);
                }

                const flasher = makeGroundLight(0xffffff, 11.0);
                flasher.position.set(cx, 1.35, cz);
                flasher.material.opacity = 0.0;
                this.spotterRunwayGroup.add(flasher);
                this._alsRabbitSprites.push({ sprite: flasher, order: stations - i, total: stations });
            }
        }
    }

    _animateSpotter3D(nowMs, dt) {
        const cfg = this.projectorCfg;
        const astronomy = this.latestSky?.astronomy;
        const weather = this.latestSky?.weather;
        const obsElevFt = this.latestSky?.observer?.elev_ft || 0;
        const brightness = cfg.brightness ?? 1.0;
        const sunElev = astronomy?.sun_elevation_deg ?? 18.0;
        const nightIntensity = THREE.MathUtils.clamp((-sunElev + 10.0) / 22.0, 0.0, 1.0);

        this.glCanvas.style.visibility = 'visible';
        this.craftCanvas.style.visibility = 'hidden';
        this.vignetteEl.style.background = 'none';
        this.spotterWorldGroup.visible = true;

        // Atmospheric sky dome + 3D stars
        this.skyDome.update(this._elapsed, astronomy, weather, { ...cfg, sky_mode: 'full_sky' });
        this.skyDome.stars.visible = nightIntensity > 0.05;

        this._syncSpotterRunways(this.latestSky?.airport, this.latestSky?.observer);

        // Animate sequenced ALS "rabbit" strobe wave pulsing toward threshold twice per second
        if (this._alsRabbitSprites.length) {
            const cycle = (this._elapsed * 1.9) % 1.35;
            for (const item of this._alsRabbitSprites) {
                const pos = item.order / Math.max(1, item.total);
                const d = Math.abs(cycle - pos * 0.82);
                const flash = d < 0.075 ? Math.cos((d / 0.075) * Math.PI * 0.5) : 0.0;
                item.sprite.material.opacity = flash * (0.55 + 0.45 * nightIntensity);
            }
        }

        const nowSec = nowMs * 0.001;
        const renderSec = nowSec - RENDER_DELAY_SEC;
        const activeHexes = new Set();
        const worldTargets = [];

        for (const [hex, tr] of this.tracks.entries()) {
            let stale = nowSec - tr.lastSeenSec;
            if (this._sourceDownAtSec !== null) {
                stale = Math.max(0, stale - (nowSec - this._sourceDownAtSec));
            }
            if (stale > STALE_SEC) {
                this.tracks.delete(hex);
                this._removeCraftNode(hex);
                if (this.selectedHex === hex) this.selectedHex = null;
                if (this._spotterTargetHex === hex) this._spotterTargetHex = null;
                continue;
            }

            const sample = this._sampleTrack(tr, renderSec);
            if (!sample) continue;
            const rangeMi = Math.hypot(sample.eastM, sample.northM) / MI_TO_M;
            if (rangeMi > Math.max(12, cfg.max_range_miles || 10)) continue;

            activeHexes.add(hex);
            const wEntry = this._ensureWorldCraftNode(tr);
            const aglM = Math.max(2.2, sample.upM);
            const aglFt = Math.max(10, aglM / 0.3048);

            // Place 3D 1:1 meter aircraft in local ENU world (+X East, +Y Up, -Z North)
            wEntry.model.root.visible = true;
            wEntry.model.root.position.set(sample.eastM, aglM, -sample.northM);

            const rawHdg = sample.trackDeg ?? tr.data.heading ?? 0;
            if (tr.worldHdgDeg == null) {
                tr.worldHdgDeg = rawHdg;
            } else {
                const diff = ((rawHdg - tr.worldHdgDeg + 540) % 360) - 180;
                const step = diff * Math.min(1, dt * 4.5);
                tr.worldHdgDeg = (tr.worldHdgDeg + step + 360) % 360;
                const turnRateDps = step / Math.max(0.005, dt);
                const targetBank = THREE.MathUtils.clamp(turnRateDps * 0.018, -0.45, 0.45);
                tr.bankRad = (tr.bankRad || 0) + (targetBank - (tr.bankRad || 0)) * Math.min(1, dt * 3.0);
            }

            // Realistic nose-up approach deck angle (+2.8° on 3° ILS glideslope, flaring to +5° near touchdown)
            const vr = tr.data.vert_rate || 0;
            let targetPitch = THREE.MathUtils.clamp((vr / 2500) * 0.11, -0.09, 0.12);
            if (aglFt < 3200 && vr <= -80) {
                targetPitch = aglFt < 130 ? 0.085 : 0.050; // +4.8° flare / +2.9° approach pitch
            }
            tr.pitchRad = (tr.pitchRad || 0) + (targetPitch - (tr.pitchRad || 0)) * Math.min(1, dt * 2.8);

            wEntry.model.root.rotation.set(
                tr.pitchRad,
                -tr.worldHdgDeg * DEG_TO_RAD,
                -(tr.bankRad || 0),
                'YXZ'
            );

            wEntry.model.updateEffects(dt, this._elapsed, sample.altFt || (obsElevFt + aglFt), nightIntensity, 1.0, aglFt, true);

            // Compute closing rate toward spotter (m/s; >0 means approaching us!)
            const horizM = Math.hypot(sample.eastM, sample.northM);
            const hdgRad = tr.worldHdgDeg * DEG_TO_RAD;
            const vx = Math.sin(hdgRad) * ((tr.data.speed || 150) * KNOTS_TO_MPS);
            const vz = Math.cos(hdgRad) * ((tr.data.speed || 150) * KNOTS_TO_MPS); // north m/s
            const closingMps = horizM > 5
                ? -(sample.eastM * vx + sample.northM * vz) / horizM
                : (tr.data.speed || 140) * KNOTS_TO_MPS;
            const slantM = Math.hypot(horizM, aglM - 2.4);

            worldTargets.push({
                hex,
                tr,
                sample,
                aglM,
                aglFt,
                horizM,
                slantM,
                rangeMi,
                closingMps,
                span: wEntry.model.span || 35.8,
                pos3: wEntry.model.root.position.clone(),
            });
        }

        for (const [hex, wEntry] of this.worldCraftNodes.entries()) {
            if (!activeHexes.has(hex)) {
                wEntry.model.root.visible = false;
            }
        }

        // Choose best target for Auto-Tracking PTZ Spotter Camera
        let locked = null;
        if (this.selectedHex) {
            locked = worldTargets.find((t) => t.hex === this.selectedHex) || null;
        }
        if (!locked && cfg.spotter_auto_track !== false && worldTargets.length) {
            const scoreTarget = (t) => {
                // Highest priority: low-altitude aircraft approaching or passing directly overhead (< 4,500 ft AGL)
                let s = 12000 / Math.max(180, t.slantM);
                if (t.aglFt < 4500) s *= 2.4;
                if (t.closingMps > 20) {
                    s *= 2.1; // Approaching us on final!
                } else if (t.horizM > 1250 && t.closingMps < -25) {
                    s *= 0.18; // Already landed / rolled >0.8 mi past us -> release lock to next arrival!
                }
                if (t.hex === this._spotterTargetHex) s *= 1.35; // Hysteresis against chatter
                return s;
            };
            const ranked = [...worldTargets].sort((a, b) => scoreTarget(b) - scoreTarget(a));
            locked = ranked[0];
            this._spotterTargetHex = locked ? locked.hex : null;
        }

        // Update 3D perspective camera pose & telephoto zoom ladder
        const camOrigin = new THREE.Vector3(0, 2.4, 0);
        this.camera.position.copy(camOrigin);

        let desiredDir;
        let desiredFov = 46;

        if (this._spotterManualOverride) {
            const azR = this._spotterManualAz * DEG_TO_RAD;
            const elR = this._spotterManualEl * DEG_TO_RAD;
            desiredDir = new THREE.Vector3(
                Math.sin(azR) * Math.cos(elR),
                Math.sin(elR),
                -Math.cos(azR) * Math.cos(elR)
            ).normalize();
            desiredFov = this._spotterManualFov ?? 46;
        } else if (locked) {
            desiredDir = locked.pos3.clone().sub(camOrigin).normalize();
            if (this._spotterManualFov != null) {
                desiredFov = this._spotterManualFov;
            } else if (cfg.spotter_zoom !== false) {
                // Frame the wingspan naturally: ~14° telephoto at 3 mi out, opening smoothly to 64° overhead
                const framedSpanM = Math.max(26, locked.span * 3.1);
                const calcFov = 2 * Math.atan(framedSpanM / Math.max(70, locked.slantM)) * (180 / Math.PI);
                desiredFov = THREE.MathUtils.clamp(calcFov, 13.5, 64.0);
            }
        } else {
            const homeAz = (cfg.spotter_bearing_deg ?? 100) * DEG_TO_RAD;
            const homeEl = 6.5 * DEG_TO_RAD;
            desiredDir = new THREE.Vector3(
                Math.sin(homeAz) * Math.cos(homeEl),
                Math.sin(homeEl),
                -Math.cos(homeAz) * Math.cos(homeEl)
            ).normalize();
            desiredFov = this._spotterManualFov ?? 46;
        }

        const slewRate = this._spotterManualOverride ? 18.0 : 4.6;
        this._spotterLookDir.lerp(desiredDir, 1 - Math.exp(-dt * slewRate)).normalize();
        this._spotterFov += (desiredFov - this._spotterFov) * (1 - Math.exp(-dt * 3.2));

        if (Math.abs(this.camera.fov - this._spotterFov) > 0.02 || Math.abs(this.camera.aspect - this.w / Math.max(1, this.h)) > 0.001) {
            this.camera.fov = this._spotterFov;
            this.camera.aspect = this.w / Math.max(1, this.h);
            this.camera.updateProjectionMatrix();
        }

        // Prevent exact-zenith up-vector singularity when plane passes 89.9° directly overhead
        if (Math.abs(this._spotterLookDir.y) > 0.994) {
            this.camera.up.set(0, 0.25, -1).normalize();
        } else {
            this.camera.up.set(0, 1, 0);
        }
        this.camera.lookAt(
            camOrigin.x + this._spotterLookDir.x * 500,
            camOrigin.y + this._spotterLookDir.y * 500,
            camOrigin.z + this._spotterLookDir.z * 500
        );

        this.renderer.render(this.scene, this.camera);

        // Draw crisp 2D Viewfinder HUD, Reticle Lock-Brackets, Next-Up Strip & Circular Radar Inset
        this._drawSpotterHud(this.ctx, worldTargets, locked, cfg, brightness);
    }

    _drawSpotterHud(ctx, worldTargets, locked, cfg, brightness) {
        ctx.clearRect(0, 0, this.w, this.h);
        this.camera.updateMatrixWorld();

        const pickables = [];
        let lockedScreen = null;

        for (const t of worldTargets) {
            const ndc = t.pos3.clone().project(this.camera);
            if (ndc.z > 1.0 || ndc.z < -1.0) continue;
            const sx = (ndc.x * 0.5 + 0.5) * this.w;
            const sy = (-ndc.y * 0.5 + 0.5) * this.h;
            if (sx < -80 || sx > this.w + 80 || sy < -80 || sy > this.h + 80) continue;

            pickables.push({ hex: t.hex, x: sx, y: sy });

            // Approx apparent pixel radius for reticle bracket sizing
            const halfFovRad = (this.camera.fov * 0.5) * DEG_TO_RAD;
            const pxPerRad = (this.h * 0.5) / Math.max(0.08, Math.tan(halfFovRad));
            const apparentPx = Math.max(22, Math.min(this.w * 0.36, ((t.span * 0.65) / Math.max(40, t.slantM)) * pxPerRad));

            if (locked && t.hex === locked.hex) {
                lockedScreen = { x: sx, y: sy, r: apparentPx };
            } else if (cfg.labels !== 'off') {
                // Subtle callsign tag on background traffic in field of view
                ctx.save();
                ctx.font = '500 11px ui-monospace, SFMono-Regular, Menlo, monospace';
                ctx.fillStyle = `rgba(210, 224, 245, ${0.72 * brightness})`;
                ctx.shadowColor = 'rgba(0,0,0,0.85)';
                ctx.shadowBlur = 4;
                const tag = `${t.tr.data.callsign || t.hex} · ${Math.round(t.aglFt).toLocaleString()} ft`;
                ctx.fillText(tag, sx + apparentPx + 8, sy + 3);
                ctx.restore();
            }
        }
        this.lastPickables = pickables;

        if (cfg.labels === 'off') return;

        // 1. Flight-Deck Noir Viewfinder Corner Lock-Brackets around locked aircraft (matches Skylight Tv.tsx)
        if (lockedScreen) {
            const { x, y, r } = lockedScreen;
            const bw = Math.max(54, r * 2.15);
            const bh = Math.max(38, r * 1.38);
            const x0 = x - bw * 0.5;
            const y0 = y - bh * 0.5;
            const cl = Math.min(18, bw * 0.25);

            ctx.save();
            ctx.strokeStyle = `rgba(232, 244, 255, ${0.68 * brightness})`;
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.moveTo(x0, y0 + cl); ctx.lineTo(x0, y0); ctx.lineTo(x0 + cl, y0);
            ctx.moveTo(x0 + bw - cl, y0); ctx.lineTo(x0 + bw, y0); ctx.lineTo(x0 + bw, y0 + cl);
            ctx.moveTo(x0 + bw, y0 + bh - cl); ctx.lineTo(x0 + bw, y0 + bh); ctx.lineTo(x0 + bw - cl, y0 + bh);
            ctx.moveTo(x0 + cl, y0 + bh); ctx.lineTo(x0, y0 + bh); ctx.lineTo(x0, y0 + bh - cl);
            ctx.stroke();
            ctx.restore();
        }

        // 2. Bottom-left Spotter Telemetry & "NEXT UP" Arrival Card
        const locName = this.latestSky?.observer?.name || 'Runway Threshold';
        const zoomMul = (52 / Math.max(10, this._spotterFov)).toFixed(1);
        const modeBadge = this._spotterManualOverride ? 'FREE-LOOK (SPACE TO AUTO-LOCK)' : 'AUTO-LOCK PURSUIT';

        // Find Next Up inbound aircraft (other than current locked)
        const nextInbound = worldTargets
            .filter((t) => (!locked || t.hex !== locked.hex) && t.closingMps > 22 && t.aglFt < 6500)
            .sort((a, b) => (a.horizM / a.closingMps) - (b.horizM / b.closingMps))[0];

        const padX = 24;
        const cardY = this.h - (nextInbound ? 156 : 126);
        const cardW = Math.min(460, this.w - 48);
        const cardH = nextInbound ? 132 : 104;

        ctx.save();
        ctx.fillStyle = 'rgba(8, 13, 23, 0.72)';
        ctx.strokeStyle = 'rgba(148, 185, 235, 0.24)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(padX, cardY, cardW, cardH, 12);
        ctx.fill();
        ctx.stroke();

        ctx.font = '600 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillStyle = '#38bdf8';
        ctx.fillText(`RUNWAY SPOTTER · ${locName.toUpperCase()}`, padX + 14, cardY + 20);

        ctx.textAlign = 'right';
        ctx.fillStyle = this._spotterManualOverride ? '#fbbf24' : '#4ade80';
        ctx.fillText(`${modeBadge} · ${zoomMul}×`, padX + cardW - 14, cardY + 20);
        ctx.textAlign = 'left';

        if (locked) {
            const ac = locked.tr.data;
            const cs = ac.callsign || locked.hex;
            const airline = inferAirlineName(cs, ac.airline);
            const typeStr = formatAircraftType(ac.aircraft_type) || ac.aircraft_type || 'Jet';

            ctx.font = '700 22px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
            ctx.fillStyle = '#f8fafc';
            ctx.fillText(cs, padX + 14, cardY + 48);

            const csW = ctx.measureText(cs).width;
            ctx.font = '500 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
            ctx.fillStyle = '#cbd5e1';
            ctx.fillText([airline, typeStr].filter(Boolean).join(' · '), padX + 24 + csW, cardY + 47);

            const vrate = ac.vert_rate || 0;
            const vrStr = Math.abs(vrate) >= 80 ? `${vrate > 0 ? '+' : ''}${Math.round(vrate)} fpm` : 'level';
            const gearStr = locked.aglFt < 2600 ? ' · GEAR DOWN' : '';
            const slantMi = (locked.slantM / MI_TO_M).toFixed(2);

            ctx.font = '500 12px ui-monospace, SFMono-Regular, Menlo, monospace';
            ctx.fillStyle = '#93c5fd';
            ctx.fillText(
                `${Math.round(locked.aglFt).toLocaleString()} ft AGL · ${Math.round(ac.speed || 0)} kt · ${vrStr} · ${slantMi} mi${gearStr}`,
                padX + 14,
                cardY + 70
            );

            const routeStr = (ac.origin_iata && ac.dest_iata)
                ? `${ac.origin_name || ac.origin_iata} (${ac.origin_iata}) → ${ac.dest_name || ac.dest_iata} (${ac.dest_iata})`
                : 'Drag to pan · Scroll to zoom · Key S returns to ceiling view';
            ctx.font = '400 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
            ctx.fillStyle = '#94a3b8';
            ctx.fillText(routeStr, padX + 14, cardY + 90);
        } else {
            ctx.font = '600 16px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
            ctx.fillStyle = '#e2e8f0';
            ctx.fillText('Scanning 3° ILS Approach Corridor…', padX + 14, cardY + 52);
            ctx.font = '400 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
            ctx.fillStyle = '#94a3b8';
            ctx.fillText('Waiting for next inbound arrival · Drag to look around · Key S exits Spotter', padX + 14, cardY + 76);
        }

        if (nextInbound) {
            const etaSec = Math.max(1, Math.round(nextInbound.horizM / Math.max(25, nextInbound.closingMps)));
            const etaStr = `${Math.floor(etaSec / 60)}:${String(etaSec % 60).padStart(2, '0')}`;
            const nAc = nextInbound.tr.data;
            const nType = formatAircraftType(nAc.aircraft_type) || nAc.aircraft_type || '';
            ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
            ctx.beginPath();
            ctx.moveTo(padX + 14, cardY + 102);
            ctx.lineTo(padX + cardW - 14, cardY + 102);
            ctx.stroke();

            ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
            ctx.fillStyle = '#fbbf24';
            ctx.fillText(
                `NEXT UP · ${nAc.callsign || nextInbound.hex}${nType ? ' · ' + nType : ''} · overhead in ${etaStr}`,
                padX + 14,
                cardY + 120
            );
        }
        ctx.restore();

        // 3. Bottom-right Circular Approach Radar Inset (with runway lines & live camera FOV wedge)
        if (this.w >= 640) {
            const rad = 64;
            const rcx = this.w - rad - 24;
            const rcy = this.h - rad - 24;
            const radarRangeM = 6.0 * MI_TO_M;

            ctx.save();
            ctx.fillStyle = 'rgba(8, 13, 23, 0.74)';
            ctx.strokeStyle = 'rgba(148, 185, 235, 0.28)';
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            ctx.arc(rcx, rcy, rad, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();

            ctx.beginPath();
            ctx.arc(rcx, rcy, rad * 0.5, 0, Math.PI * 2);
            ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
            ctx.setLineDash([2, 4]);
            ctx.stroke();
            ctx.setLineDash([]);

            // Camera FOV wedge on radar (North = up)
            const camAzRad = Math.atan2(this._spotterLookDir.x, -this._spotterLookDir.z);
            const halfFov = ((this._spotterFov * 0.5) * this.w / Math.max(1, this.h)) * DEG_TO_RAD;
            ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
            ctx.beginPath();
            ctx.moveTo(rcx, rcy);
            ctx.arc(rcx, rcy, rad - 2, camAzRad - Math.PI / 2 - halfFov, camAzRad - Math.PI / 2 + halfFov);
            ctx.closePath();
            ctx.fill();

            // Runways on radar
            const ap = this.latestSky?.airport;
            const obs = this.latestSky?.observer;
            if (ap && obs && Array.isArray(ap.runways)) {
                const cosL = Math.cos(obs.lat * DEG_TO_RAD);
                ctx.strokeStyle = 'rgba(180, 205, 240, 0.55)';
                ctx.lineWidth = 2;
                for (const r of ap.runways) {
                    const ax = ((r.le[1] - obs.lon) * cosL * 111320 / radarRangeM) * rad;
                    const ay = -((r.le[0] - obs.lat) * 110540 / radarRangeM) * rad;
                    const bx = ((r.he[1] - obs.lon) * cosL * 111320 / radarRangeM) * rad;
                    const by = -((r.he[0] - obs.lat) * 110540 / radarRangeM) * rad;
                    ctx.beginPath();
                    ctx.moveTo(rcx + ax, rcy + ay);
                    ctx.lineTo(rcx + bx, rcy + by);
                    ctx.stroke();
                }
            }

            // Aircraft dots on radar
            for (const t of worldTargets) {
                const px = (t.sample.eastM / radarRangeM) * rad;
                const py = -(t.sample.northM / radarRangeM) * rad;
                if (Math.hypot(px, py) > rad - 4) continue;
                const isLock = locked && t.hex === locked.hex;
                ctx.fillStyle = isLock ? '#38bdf8' : '#fbbf24';
                ctx.beginPath();
                ctx.arc(rcx + px, rcy + py, isLock ? 3.6 : 2.2, 0, Math.PI * 2);
                ctx.fill();
            }

            // Spotter center dot
            ctx.fillStyle = '#4ade80';
            ctx.beginPath();
            ctx.arc(rcx, rcy, 2.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
        }
    }
}

window.addEventListener('DOMContentLoaded', () => {
    window.__skyProjector = new CeilingProjectorApp();
});
