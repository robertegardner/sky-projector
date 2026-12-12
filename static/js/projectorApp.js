import * as THREE from '../vendor/three.module.min.js';
import { SkyDomeSystem } from './skyDome.js';
import { createAircraftModel } from './aircraftFactory.js';
import { ContrailRibbon } from './contrails.js';

const KNOTS_TO_MPS = 0.514444;
const FPM_TO_MPS = 0.00508;

function shortestAngleDeltaDeg(fromDeg, toDeg) {
    let diff = ((toDeg - fromDeg + 540) % 360) - 180;
    return diff;
}

function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

class CeilingProjectorApp {
    constructor() {
        this.stageEl = document.getElementById('stage');
        this.canvas = document.getElementById('gl-canvas');
        this.overlayCanvas = document.getElementById('calibration-canvas');
        this.overlayCtx = this.overlayCanvas.getContext('2d');
        this.labelsLayer = document.getElementById('labels-layer');
        this.vignetteEl = document.getElementById('vignette-mask');
        this.toastEl = document.getElementById('toast');
        this.addressBarEl = document.getElementById('address-bar');
        this.addressFormEl = document.getElementById('address-form');
        this.addressInputEl = document.getElementById('address-input');
        this.addressHomeBtn = document.getElementById('address-home-btn');
        this._lastViewpointKey = '';

        this.renderer = new THREE.WebGLRenderer({
            canvas: this.canvas,
            antialias: true,
            alpha: false,
            powerPreference: 'high-performance',
        });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 1.08;
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        this.renderer.setClearColor(0x000000, 1);

        this.scene = new THREE.Scene();

        // Ground-based camera looking straight UP toward zenith (+Y)
        this.camera = new THREE.PerspectiveCamera(96, window.innerWidth / window.innerHeight, 10, 40000);
        this.camera.position.set(0, 0, 0);
        this.camera.up.set(0, 0, -1); // Top of projection = North (-Z) when north_offset_deg == 0
        this.camera.lookAt(0, 1000, 0);

        this.skyDome = new SkyDomeSystem(this.scene);

        // Live tracked aircraft nodes keyed by ICAO hex
        this.tracks = new Map();
        this.latestSky = null;
        this.projectorCfg = {
            sky_mode: 'full_sky',
            labels: 'off',
            north_offset_deg: 0,
            fov_deg: 96,
            scale_boost: 6.5,
            mirror_x: false,
            mirror_y: false,
            keystone_x: 0,
            keystone_y: 0,
            edge_feather: 0.14,
            contrails: true,
            contrail_min_alt_ft: 24000,
            show_stars_in_black_mode: true,
            calibration_grid: false,
            brightness: 1.0,
        };

        this._clock = new THREE.Clock();
        this._elapsed = 0;
        this._toastTimer = null;
        this._cursorTimer = null;

        this._bindEvents();
        this._handleResize();
        this._connectStream();
        this._animate();
    }

    _bindEvents() {
        window.addEventListener('resize', () => this._handleResize());

        // Auto-hide cursor on ceiling display after 2.5s idle
        const wakeCursor = () => {
            document.body.classList.remove('cursor-hidden');
            clearTimeout(this._cursorTimer);
            this._cursorTimer = setTimeout(() => document.body.classList.add('cursor-hidden'), 2500);
        };
        window.addEventListener('mousemove', wakeCursor, { passive: true });
        wakeCursor();

        // Double-click toggles fullscreen cleanly
        window.addEventListener('dblclick', () => this._toggleFullscreen());

        // Quick address-teleport bar (hidden by default; press 'A' to open)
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
                    if (!data.ok) {
                        this._showToast(data.error || 'Address not found', 3500);
                    }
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

        // Keyboard shortcuts for direct projector control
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
            } else if (k === 'b') {
                const next = this.projectorCfg.sky_mode === 'full_sky' ? 'true_black' : 'full_sky';
                this._pushProjectorPatch({ sky_mode: next }, next === 'true_black' ? 'True-Black Ceiling Mode' : 'Full Photorealistic Sky');
            } else if (k === 'l') {
                const order = ['off', 'subtle', 'detailed'];
                const next = order[(order.indexOf(this.projectorCfg.labels) + 1) % order.length];
                this._pushProjectorPatch({ labels: next }, `Labels: ${next.toUpperCase()}`);
            } else if (k === 'c') {
                const next = !this.projectorCfg.calibration_grid;
                this._pushProjectorPatch({ calibration_grid: next }, next ? 'Calibration Grid ON' : 'Calibration Grid OFF');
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
                this._showToast(`Remote Control: ${window.location.origin}/control  |  Keys: A Address · F Fullscreen · B Black Mode · L Labels · C Grid · T Time`, 5000);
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
            // Keep local visual state even if request races
        }
    }

    _handleResize() {
        const w = window.innerWidth;
        const h = window.innerHeight;
        this.renderer.setSize(w, h, false);
        this.camera.aspect = w / Math.max(h, 1);
        this.camera.updateProjectionMatrix();

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        this.overlayCanvas.width = Math.round(w * dpr);
        this.overlayCanvas.height = Math.round(h * dpr);
        this.overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this._drawCalibrationOverlay();
    }

    _connectStream() {
        // Immediate initial fetch so first frame populates fast
        fetch('/api/sky')
            .then((r) => r.json())
            .then((data) => this._onSkySnapshot(data))
            .catch(() => {});

        const openSse = () => {
            const es = new EventSource('/events');
            es.addEventListener('sky', (ev) => {
                try {
                    const data = JSON.parse(ev.data);
                    this._onSkySnapshot(data);
                } catch {
                    // ignore malformed frame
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
            this.projectorCfg = { ...this.projectorCfg, ...snap.projector };
            this._applyOpticalTransforms();
        }

        // Detect teleporting to a new address/home sky and immediately clear old tracks & contrails
        const obs = snap.observer || {};
        const vp = snap.viewpoint || {};
        const vpKey = `${vp.mode || 'home'}:${Number(obs.lat || 0).toFixed(2)},${Number(obs.lon || 0).toFixed(2)}`;
        if (this._lastViewpointKey && this._lastViewpointKey !== vpKey) {
            for (const track of this.tracks.values()) {
                this.scene.remove(track.model.root);
                for (const c of track.contrails) c.dispose();
                track.labelEl.remove();
            }
            this.tracks.clear();
            const label = vp.mode === 'address' ? (vp.label || vp.address || obs.name) : `${obs.name || 'Home'} Sky`;
            const cloudPct = Math.round((snap.weather?.cloud_cover ?? 0) * 100);
            this._showToast(`Sky View: ${label} · ${(snap.astronomy?.sky_phase || '').toUpperCase()} · ${cloudPct}% clouds`, 3600);
        }
        this._lastViewpointKey = vpKey;

        const seenHex = new Set();
        const now = performance.now() * 0.001;

        for (const ac of snap.aircraft || []) {
            const hex = ac.hex;
            seenHex.add(hex);

            const speedMps = (ac.speed || 220) * KNOTS_TO_MPS;
            const hdgRad = THREE.MathUtils.degToRad(ac.heading || 0);
            const vel = new THREE.Vector3(
                Math.sin(hdgRad) * speedMps,
                (ac.vert_rate || 0) * FPM_TO_MPS,
                -Math.cos(hdgRad) * speedMps
            );

            // Scene coordinates: +X = East, +Y = Up, -Z = North
            // Forward-compensate by pos_age so delayed/cached ADS-B fixes represent current position
            const posAgeSec = THREE.MathUtils.clamp(Number(ac.pos_age) || 0, 0, 15);
            const compensatedPos = new THREE.Vector3(ac.east_m, ac.up_m, -ac.north_m)
                .addScaledVector(vel, posAgeSec);

            const posKey = `${Math.round(ac.east_m || 0)},${Math.round(ac.north_m || 0)}`;

            let track = this.tracks.get(hex);
            if (!track) {
                const model = createAircraftModel(ac);
                model.root.position.copy(compensatedPos);
                model.root.rotation.y = -hdgRad;
                this.scene.add(model.root);

                const contrails = model.engineOffsets.map(() => new ContrailRibbon(this.scene, 34.0));
                const labelEl = document.createElement('div');
                labelEl.className = 'flight-tag';
                this.labelsLayer.appendChild(labelEl);

                track = {
                    hex,
                    data: ac,
                    model,
                    contrails,
                    labelEl,
                    pos: compensatedPos.clone(),
                    targetPos: compensatedPos.clone(),
                    vel,
                    headingDeg: ac.heading || 0,
                    targetHeadingDeg: ac.heading || 0,
                    bankDeg: 0,
                    lastRawPosKey: posKey,
                    lastSeenSec: now,
                };
                this.tracks.set(hex, track);
            } else {
                const deltaHdg = shortestAngleDeltaDeg(track.targetHeadingDeg, ac.heading || 0);
                const positionChanged = posKey !== track.lastRawPosKey;

                track.data = ac;
                track.vel.copy(vel);
                track.targetHeadingDeg = ac.heading || 0;
                // Smooth realistic banking on turns
                if (Math.abs(deltaHdg) > 0.3) {
                    track.targetBankDeg = THREE.MathUtils.clamp(deltaHdg * 1.6, -24, 24);
                }
                track.lastSeenSec = now;

                if (positionChanged) {
                    track.lastRawPosKey = posKey;

                    // Prevent backward rubber-banding from minor ADS-B timestamp jitter:
                    // if the new fix lands slightly behind our smoothly dead-reckoned path (<1200m),
                    // correct lateral cross-track & altitude only while keeping forward motion monotonic!
                    const err = compensatedPos.clone().sub(track.targetPos);
                    const horizVelLen = Math.hypot(vel.x, vel.z);
                    if (horizVelLen > 15 && err.length() < 1200) {
                        const fwdX = vel.x / horizVelLen;
                        const fwdZ = vel.z / horizVelLen;
                        const alongTrack = err.x * fwdX + err.z * fwdZ;
                        if (alongTrack < 0) {
                            compensatedPos.x -= fwdX * alongTrack;
                            compensatedPos.z -= fwdZ * alongTrack;
                        }
                    }
                    track.targetPos.copy(compensatedPos);
                } else {
                    // Unchanged (lat, lon) repeat from poll/cache: never pull plane backwards;
                    // smoothly update altitude only while dead-reckoning continues forward.
                    track.targetPos.y = compensatedPos.y;
                }
            }
        }

        // Remove expired aircraft smoothly (12s grace window avoids flicker across cache polls)
        for (const [hex, track] of this.tracks.entries()) {
            if (!seenHex.has(hex) && now - track.lastSeenSec > 12.0) {
                this.scene.remove(track.model.root);
                for (const c of track.contrails) c.dispose();
                track.labelEl.remove();
                this.tracks.delete(hex);
            }
        }
    }

    _applyOpticalTransforms() {
        const cfg = this.projectorCfg;

        // 1. Projector vertical FOV
        const fov = THREE.MathUtils.clamp(cfg.fov_deg || 96, 40, 145);
        if (Math.abs(this.camera.fov - fov) > 0.05) {
            this.camera.fov = fov;
            this.camera.updateProjectionMatrix();
        }

        // 2. North alignment rotation around the zenith axis (+Y)
        const northRad = THREE.MathUtils.degToRad(cfg.north_offset_deg || 0);
        // Rotating camera.up in the horizontal XZ plane rotates the ceiling compass
        this.camera.up.set(-Math.sin(northRad), 0, -Math.cos(northRad));
        this.camera.lookAt(0, 1000, 0);

        // 3. Hardware Mirror & Keystone perspective correction on the stage container
        const sx = cfg.mirror_x ? -1 : 1;
        const sy = cfg.mirror_y ? -1 : 1;
        const kx = (cfg.keystone_x || 0) * 35; // deg tilt
        const ky = (cfg.keystone_y || 0) * 35;
        this.stageEl.style.transform = `perspective(1200px) rotateY(${kx}deg) rotateX(${ky}deg) scale(${sx}, ${sy})`;

        // 4. Radial Edge Vignette Feathering into Pure Black (eliminates hard projector box edge!)
        const feather = THREE.MathUtils.clamp(cfg.edge_feather ?? 0.14, 0, 0.5);
        if (feather <= 0.005) {
            this.vignetteEl.style.background = 'none';
        } else {
            const innerStop = Math.round((1.0 - feather * 1.35) * 72);
            const outerStop = Math.round((1.0 - feather * 0.2) * 100);
            this.vignetteEl.style.background =
                `radial-gradient(ellipse at center, rgba(0,0,0,0) ${innerStop}%, rgba(0,0,0,1) ${outerStop}%)`;
        }

        this._drawCalibrationOverlay();
    }

    _drawCalibrationOverlay() {
        const ctx = this.overlayCtx;
        const w = window.innerWidth;
        const h = window.innerHeight;
        ctx.clearRect(0, 0, w, h);

        if (!this.projectorCfg.calibration_grid) return;

        const cx = w * 0.5;
        const cy = h * 0.5;
        const maxR = Math.min(w, h) * 0.46;
        const northRad = THREE.MathUtils.degToRad(this.projectorCfg.north_offset_deg || 0);

        ctx.save();
        ctx.strokeStyle = 'rgba(79, 216, 235, 0.55)';
        ctx.fillStyle = 'rgba(79, 216, 235, 0.92)';
        ctx.lineWidth = 1.5;

        // Elevation rings: 60°, 30°, 15°
        for (const [frac, label] of [[0.33, '60°'], [0.66, '30°'], [1.0, '15°']]) {
            ctx.beginPath();
            ctx.arc(cx, cy, maxR * frac, 0, Math.PI * 2);
            ctx.stroke();
            ctx.font = '600 13px ui-monospace, monospace';
            ctx.fillText(label, cx + 6, cy - maxR * frac + 16);
        }

        // Compass spokes rotated by North offset
        const cardinals = [
            ['N', 0, '#ff4d6d'],
            ['E', 90, '#4fd8eb'],
            ['S', 180, '#4fd8eb'],
            ['W', 270, '#4fd8eb'],
        ];
        for (const [lbl, deg, col] of cardinals) {
            const ang = THREE.MathUtils.degToRad(deg) - northRad - Math.PI / 2;
            const x2 = cx + Math.cos(ang) * maxR;
            const y2 = cy + Math.sin(ang) * maxR;
            ctx.strokeStyle = col;
            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.lineTo(x2, y2);
            ctx.stroke();

            ctx.fillStyle = col;
            ctx.font = 'bold 20px system-ui, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(lbl, cx + Math.cos(ang) * (maxR + 22), cy + Math.sin(ang) * (maxR + 22));
        }

        // Zenith target crosshair + info readout
        ctx.fillStyle = 'rgba(255,255,255,0.92)';
        ctx.font = '600 14px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(
            `ZENITH · NORTH ${Math.round(this.projectorCfg.north_offset_deg)}° · FOV ${Math.round(this.projectorCfg.fov_deg)}° · ${window.location.origin}/control`,
            cx,
            h - 26
        );
        ctx.restore();
    }

    _animate() {
        requestAnimationFrame(() => this._animate());

        const dt = Math.min(this._clock.getDelta(), 0.1);
        this._elapsed += dt;

        const astronomy = this.latestSky?.astronomy;
        const weather = this.latestSky?.weather;
        const cfg = this.projectorCfg;
        const trueBlack = cfg.sky_mode === 'true_black';

        // 1. Update sky dome, clouds, stars, sun/moon lighting
        this.skyDome.update(this._elapsed, astronomy, weather, cfg);

        const sunElev = astronomy?.sun_elevation_deg ?? 25.0;
        const nightIntensity = trueBlack ? 1.0 : THREE.MathUtils.clamp((-sunElev + 12.0) / 24.0, 0.0, 1.0);
        const contrailTint = this.skyDome.getContrailTint(astronomy, trueBlack);

        const labelMode = cfg.labels || 'off';
        const scaleBoost = cfg.scale_boost ?? 6.5;
        const contrailsEnabled = Boolean(cfg.contrails);
        const contrailMinAlt = cfg.contrail_min_alt_ft ?? 24000;

        const projVec = new THREE.Vector3();
        const rightVec = new THREE.Vector3();
        const worldEnginePos = new THREE.Vector3();
        const w = window.innerWidth;
        const h = window.innerHeight;

        // 2. Smooth 60 FPS kinematic dead-reckoning & rendering for every tracked aircraft
        for (const track of this.tracks.values()) {
            // Extrapolate target along velocity vector
            track.targetPos.addScaledVector(track.vel, dt);
            // Smooth critically damped blend toward extrapolated position (gentle convergence, zero snap)
            const blend = 1.0 - Math.exp(-dt * 1.35);
            track.pos.lerp(track.targetPos, blend);

            // Smooth yaw & bank
            const hdgDiff = shortestAngleDeltaDeg(track.headingDeg, track.targetHeadingDeg);
            track.headingDeg = (track.headingDeg + hdgDiff * Math.min(1, dt * 3.0) + 360) % 360;
            track.bankDeg = THREE.MathUtils.lerp(track.bankDeg, track.targetBankDeg || 0, Math.min(1, dt * 2.0));
            track.targetBankDeg = (track.targetBankDeg || 0) * Math.exp(-dt * 0.8);

            const pitchRad = THREE.MathUtils.clamp(
                Math.atan2((track.data.vert_rate || 0) * FPM_TO_MPS, Math.max(40, (track.data.speed || 200) * KNOTS_TO_MPS)),
                -0.22,
                0.22
            );

            const root = track.model.root;
            root.position.copy(track.pos);
            root.rotation.y = -THREE.MathUtils.degToRad(track.headingDeg);
            root.rotation.x = pitchRad;
            root.rotation.z = -THREE.MathUtils.degToRad(track.bankDeg);

            // Altitude-aware optical magnification: closer planes naturally look larger,
            // while high-altitude cruise jets stay crisp and recognizable on mini projectors!
            const slantRangeM = Math.max(500, track.pos.length());
            const opticalScale = scaleBoost * Math.pow(slantRangeM / 4200.0, 0.42);
            root.scale.setScalar(THREE.MathUtils.clamp(opticalScale, 1.0, 32.0));

            track.model.updateEffects(dt, this._elapsed, track.data.altitude || 10000, nightIntensity);

            // Update wing/engine contrails
            root.updateMatrixWorld(true);
            rightVec.set(1, 0, 0).applyQuaternion(root.quaternion).normalize();
            const emitContrail = contrailsEnabled && (track.data.altitude || 0) >= contrailMinAlt;
            const contrailHalfW = 2.1 * Math.sqrt(opticalScale);
            const contrailAlpha = trueBlack ? 0.54 * (cfg.brightness ?? 1.0) : (0.48 + 0.18 * (1 - nightIntensity)) * (cfg.brightness ?? 1.0);

            for (let i = 0; i < track.contrails.length; i++) {
                worldEnginePos.copy(track.model.engineOffsets[i]).applyMatrix4(root.matrixWorld);
                track.contrails[i].update(
                    worldEnginePos,
                    rightVec,
                    this._elapsed,
                    emitContrail,
                    contrailHalfW,
                    contrailTint,
                    contrailAlpha
                );
            }

            // Optional toggleable floating flight label (pure photorealistic sky when labels == 'off')
            if (labelMode === 'off') {
                track.labelEl.style.display = 'none';
            } else {
                projVec.copy(track.pos).project(this.camera);
                const inFront = projVec.z < 1.0 && projVec.z > -1.0;
                const sx = (projVec.x * 0.5 + 0.5) * w;
                const sy = (-projVec.y * 0.5 + 0.5) * h;
                if (inFront && sx > 20 && sx < w - 20 && sy > 20 && sy < h - 20) {
                    track.labelEl.style.display = 'block';
                    track.labelEl.style.transform = `translate3d(${sx.toFixed(1)}px, ${(sy + 18).toFixed(1)}px, 0)`;
                    const d = track.data;
                    const routeCodes = d.origin_iata && d.dest_iata ? `${d.origin_iata}→${d.dest_iata}` : '';
                    const routeCities = d.origin_name && d.dest_name ? `${d.origin_name} → ${d.dest_name}` : '';
                    const altStr = d.altitude >= 18000 ? `FL${Math.round(d.altitude / 100)}` : `${d.altitude.toLocaleString()} ft`;
                    if (labelMode === 'subtle') {
                        const sub = routeCodes || d.aircraft_type || '';
                        track.labelEl.innerHTML = `<span class="cs">${escapeHtml(d.callsign)}</span>${sub ? ` <span class="route">${escapeHtml(sub)}</span>` : ''}`;
                    } else {
                        track.labelEl.innerHTML =
                            `<span class="cs">${escapeHtml(d.callsign)}</span>` +
                            (routeCodes ? ` <span class="route">${escapeHtml(routeCodes)}</span>` : '') +
                            (routeCities ? `<div class="meta">${escapeHtml(routeCities)}</div>` : '') +
                            `<div class="meta">${escapeHtml(altStr)} · ${Math.round(d.speed || 0)} kt${d.aircraft_type ? ` · ${escapeHtml(d.aircraft_type)}` : ''}</div>`;
                    }
                } else {
                    track.labelEl.style.display = 'none';
                }
            }
        }

        this.renderer.render(this.scene, this.camera);
    }
}

window.addEventListener('DOMContentLoaded', () => {
    window.__skyProjector = new CeilingProjectorApp();
});
