import * as THREE from '../vendor/three.module.min.js';

const SKY_VERTEX_SHADER = /* glsl */ `
varying vec3 vWorldDir;
void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldDir = normalize(wp.xyz);
    gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const SKY_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

varying vec3 vWorldDir;

uniform vec3 uSunDir;
uniform float uSunElev;
uniform vec3 uMoonDir;
uniform float uMoonElev;
uniform float uMoonPhase;
uniform float uMoonIllum;
uniform float uCloudCover;
uniform float uTime;
uniform float uWindSpeed;
uniform float uBrightness;

float hash(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}

float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash(i);
    float b = hash(i + vec2(1.0, 0.0));
    float c = hash(i + vec2(0.0, 1.0));
    float d = hash(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float fbm(vec2 p) {
    float v = 0.0;
    float amp = 0.5;
    mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
    for (int i = 0; i < 5; i++) {
        v += amp * noise(p);
        p = rot * p * 2.03 + vec2(17.1, 31.7);
        amp *= 0.5;
    }
    return v;
}

void main() {
    vec3 dir = normalize(vWorldDir);
    float y = clamp(dir.y, 0.01, 1.0);

    // Day / Golden Hour / Twilight / Night weights from solar elevation (deg)
    float dayW = smoothstep(-2.0, 16.0, uSunElev);
    float sunsetW = smoothstep(-10.0, 2.0, uSunElev) * (1.0 - smoothstep(4.0, 20.0, uSunElev));
    float nightW = 1.0 - smoothstep(-14.0, 2.0, uSunElev);

    // Zenith and horizon palettes
    vec3 dayZenith = vec3(0.09, 0.28, 0.64);
    vec3 dayHorizon = vec3(0.47, 0.72, 0.94);

    vec3 sunsetZenith = vec3(0.11, 0.14, 0.34);
    vec3 sunsetHorizon = vec3(0.95, 0.44, 0.24);

    vec3 nightZenith = vec3(0.008, 0.014, 0.036);
    vec3 nightHorizon = vec3(0.025, 0.042, 0.095);

    vec3 zenithCol = mix(nightZenith, dayZenith, dayW);
    zenithCol = mix(zenithCol, sunsetZenith, sunsetW * 0.85);

    vec3 horizonCol = mix(nightHorizon, dayHorizon, dayW);
    horizonCol = mix(horizonCol, sunsetHorizon, sunsetW * 0.92);

    float horizonFactor = pow(1.0 - y, 2.2);
    vec3 sky = mix(zenithCol, horizonCol, horizonFactor);

    // Solar Mie scattering halo + disc
    float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
    float sunVisibility = smoothstep(-5.0, 2.0, uSunElev);
    vec3 sunTint = mix(vec3(1.0, 0.48, 0.20), vec3(1.0, 0.96, 0.88), smoothstep(0.0, 18.0, uSunElev));
    sky += sunTint * pow(sunDot, 12.0) * 0.35 * sunVisibility;
    sky += sunTint * pow(sunDot, 180.0) * 0.85 * sunVisibility;
    sky += vec3(1.0, 0.98, 0.92) * smoothstep(0.9992, 0.99985, sunDot) * 2.2 * smoothstep(-1.0, 3.0, uSunElev);

    // Real 3D phase-shaded Lunar disc (only rendered when Moon is actually above the horizon!)
    float moonAbove = smoothstep(-0.8, 3.0, uMoonElev);
    float moonIllum = clamp(uMoonIllum, 0.0, 1.0);
    if (moonAbove > 0.001) {
        vec3 mDir = normalize(uMoonDir);
        float moonDot = dot(dir, mDir);

        // Nocturnal atmospheric glow scales strictly with real illumination (zero glow at New Moon!)
        sky += vec3(0.42, 0.54, 0.78) * pow(max(moonDot, 0.0), 48.0) * 0.18 * nightW * moonAbove * moonIllum * moonIllum;

        // Angular radius of moon disc (~0.52 deg visual scale boosted slightly to ~1.35 deg for projector clarity)
        float moonRadius = 0.0235;
        vec3 upRef = abs(mDir.y) > 0.95 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
        vec3 mRight = normalize(cross(upRef, mDir));
        vec3 mUp = normalize(cross(mDir, mRight));

        vec3 delta = dir - mDir * moonDot;
        vec2 discCoord = vec2(dot(delta, mRight), dot(delta, mUp)) / moonRadius;
        float r2 = dot(discCoord, discCoord);

        if (moonDot > 0.0 && r2 < 1.0) {
            float lz = sqrt(max(0.0, 1.0 - r2));
            // Local normal on the lunar sphere (x = right, y = up, z = facing viewer)
            vec3 localN = normalize(vec3(discCoord.x, discCoord.y, lz));

            // Sun light vector in moon-disc space derived from true lunar phase angle
            // phase: 0 = new (sun behind moon, -z), 0.25 = first quarter (+x), 0.5 = full (+z), 0.75 = last quarter (-x)
            float phaseAng = uMoonPhase * 6.2831853;
            vec3 phaseSun = normalize(vec3(sin(phaseAng), 0.12 * sin(phaseAng), -cos(phaseAng)));
            float lit = smoothstep(-0.04, 0.14, dot(localN, phaseSun));

            // Subtle dark lunar maria texture on the Moon's face
            float maria = fbm(discCoord * 2.6 + vec2(3.7, 1.9));
            float albedo = mix(0.68, 1.04, smoothstep(0.35, 0.72, maria));

            // Anti-aliased limb edge
            float limb = smoothstep(1.0, 0.90, sqrt(r2));

            // Tiny earthshine on the dark side only visible at night when crescent is thin
            vec3 litCol = vec3(0.92, 0.94, 0.98) * albedo * lit * 1.15;
            vec3 earthshine = vec3(0.025, 0.035, 0.055) * albedo * (1.0 - lit) * nightW * (0.25 + 0.75 * moonIllum);
            vec3 moonPixel = (litCol + earthshine) * moonAbove * (0.35 + 0.65 * nightW);
            sky = mix(sky, max(sky, moonPixel), limb * max(lit, nightW * 0.65));
        }
    }

    // Volumetric planar cloud deck projected overhead
    if (uCloudCover > 0.02 && dir.y > 0.06) {
        vec2 cloudUv = dir.xz / (dir.y + 0.18);
        vec2 drift = vec2(uTime * 0.0045 * (0.5 + uWindSpeed * 0.05), uTime * 0.0022);
        float baseNoise = fbm(cloudUv * 0.75 + drift);
        float detail = fbm(cloudUv * 2.1 - drift * 1.6);
        float wisps = baseNoise * 0.72 + detail * 0.28;

        float thresh = mix(0.74, 0.28, clamp(uCloudCover, 0.0, 1.0));
        float cloudAlpha = smoothstep(thresh, thresh + 0.26, wisps);
        // Feather near horizon so clouds dissolve gracefully
        cloudAlpha *= smoothstep(0.06, 0.32, dir.y);

        // Cloud shading: sunlit bright rims + darker bases
        float edgeLight = clamp(detail * 1.2 + pow(sunDot, 5.0) * 0.6, 0.0, 1.0);
        vec3 cloudDay = mix(vec3(0.68, 0.74, 0.82), vec3(0.98, 0.99, 1.0), edgeLight);
        vec3 cloudSunset = mix(vec3(0.28, 0.22, 0.35), vec3(1.0, 0.62, 0.38), edgeLight);
        float nightCloudGlow = 0.12 + 0.88 * moonIllum * moonAbove;
        vec3 cloudNight = mix(vec3(0.012, 0.018, 0.036), vec3(0.11, 0.14, 0.22), edgeLight * nightCloudGlow);

        vec3 cloudCol = mix(cloudNight, cloudDay, dayW);
        cloudCol = mix(cloudCol, cloudSunset, sunsetW * 0.88);
        sky = mix(sky, cloudCol, cloudAlpha * clamp(0.35 + uCloudCover * 0.65, 0.0, 0.92));
    }

    // Ground plane below mathematical horizon (visible in 3D Runway Spotter perspective view)
    if (dir.y < 0.015) {
        float gDepth = clamp(-dir.y * 14.0, 0.0, 1.0);
        vec3 dayGround = mix(horizonCol * 0.62, vec3(0.11, 0.14, 0.13), gDepth);
        vec3 sunsetGround = mix(horizonCol * 0.45, vec3(0.07, 0.06, 0.08), gDepth);
        vec3 nightGround = mix(horizonCol * 0.55, vec3(0.009, 0.012, 0.018), gDepth);
        vec3 groundCol = mix(nightGround, dayGround, dayW);
        groundCol = mix(groundCol, sunsetGround, sunsetW * 0.85);
        float groundMask = smoothstep(0.015, -0.012, dir.y);
        sky = mix(sky, groundCol, groundMask);
    }

    sky *= uBrightness;
    gl_FragColor = vec4(sky, 1.0);
}
`;

const STAR_VERTEX_SHADER = /* glsl */ `
attribute float aSize;
attribute float aPhase;
attribute vec3 aColor;
varying vec3 vColor;
varying float vTwinkle;
uniform float uTime;
uniform float uOpacity;

void main() {
    vColor = aColor;
    vTwinkle = (0.68 + 0.32 * sin(uTime * 1.9 + aPhase)) * uOpacity;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPos;
    gl_PointSize = aSize;
}
`;

const STAR_FRAGMENT_SHADER = /* glsl */ `
precision mediump float;
varying vec3 vColor;
varying float vTwinkle;

void main() {
    float d = length(gl_PointCoord - vec2(0.5));
    if (d > 0.5) discard;
    float glow = pow(1.0 - d * 2.0, 2.2);
    gl_FragColor = vec4(vColor, glow * vTwinkle);
}
`;

export function azElevToVec3(azimuthDeg, elevationDeg, radius = 1.0) {
    const az = THREE.MathUtils.degToRad(azimuthDeg);
    const el = THREE.MathUtils.degToRad(elevationDeg);
    const cosEl = Math.cos(el);
    // Scene convention: +X = East, +Y = Up (Zenith), -Z = North
    const east = Math.sin(az) * cosEl;
    const north = Math.cos(az) * cosEl;
    const up = Math.sin(el);
    return new THREE.Vector3(east * radius, up * radius, -north * radius);
}

export class SkyDomeSystem {
    constructor(scene) {
        this.scene = scene;

        // 1. Atmospheric Sky & Cloud Dome
        this.skyUniforms = {
            uSunDir: { value: new THREE.Vector3(0.4, 0.7, -0.5).normalize() },
            uSunElev: { value: 35.0 },
            uMoonDir: { value: new THREE.Vector3(-0.4, 0.6, 0.4).normalize() },
            uMoonElev: { value: -20.0 },
            uMoonPhase: { value: 0.0 },
            uMoonIllum: { value: 0.0 },
            uCloudCover: { value: 0.3 },
            uTime: { value: 0.0 },
            uWindSpeed: { value: 10.0 },
            uBrightness: { value: 1.0 },
        };

        const domeGeo = new THREE.SphereGeometry(26000, 48, 32);
        const domeMat = new THREE.ShaderMaterial({
            vertexShader: SKY_VERTEX_SHADER,
            fragmentShader: SKY_FRAGMENT_SHADER,
            uniforms: this.skyUniforms,
            side: THREE.BackSide,
            depthWrite: false,
        });
        this.domeMesh = new THREE.Mesh(domeGeo, domeMat);
        this.domeMesh.renderOrder = -10;
        scene.add(this.domeMesh);

        // 2. Twinkling Celestial Starfield
        this.starUniforms = {
            uTime: { value: 0.0 },
            uOpacity: { value: 0.0 },
        };
        this.stars = this._createStarField();
        scene.add(this.stars);

        // 3. Physically Balanced Lighting Rig for Aircraft Undersides
        this.sunLight = new THREE.DirectionalLight(0xfff5e4, 2.2);
        this.sunLight.position.set(1000, 1500, -1000);
        scene.add(this.sunLight);

        // Ground-bounce upward fill light (illuminates aircraft bellies naturally!)
        this.bellyFillLight = new THREE.DirectionalLight(0x9ec5f0, 1.05);
        this.bellyFillLight.position.set(0, -1000, 0);
        scene.add(this.bellyFillLight);

        this.hemiLight = new THREE.HemisphereLight(0x8bb8f0, 0x3b4a5e, 0.9);
        scene.add(this.hemiLight);
    }

    _createStarField() {
        const count = 2200;
        const positions = new Float32Array(count * 3);
        const sizes = new Float32Array(count);
        const phases = new Float32Array(count);
        const colors = new Float32Array(count * 3);

        const palette = [
            new THREE.Color(0xcad8ff), // blue-white O/B star
            new THREE.Color(0xf8fbff), // white A/F star
            new THREE.Color(0xfff1d6), // warm G star
            new THREE.Color(0xffd2a1), // amber K star
        ];

        // Deterministic PRNG for steady constellations
        let seed = 42197;
        const rand = () => {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            return seed / 4294967296;
        };

        const radius = 22000;
        for (let i = 0; i < count; i++) {
            const u = rand();
            const v = rand();
            const theta = u * Math.PI * 2;
            const phi = Math.acos(0.05 + 0.95 * v); // upper hemisphere
            const sinPhi = Math.sin(phi);
            positions[i * 3] = radius * sinPhi * Math.cos(theta);
            positions[i * 3 + 1] = radius * Math.cos(phi);
            positions[i * 3 + 2] = radius * sinPhi * Math.sin(theta);

            sizes[i] = 1.4 + Math.pow(rand(), 4.0) * 3.8;
            phases[i] = rand() * Math.PI * 2;

            const col = palette[Math.floor(rand() * palette.length)];
            colors[i * 3] = col.r;
            colors[i * 3 + 1] = col.g;
            colors[i * 3 + 2] = col.b;
        }

        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
        geo.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
        geo.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));

        const mat = new THREE.ShaderMaterial({
            vertexShader: STAR_VERTEX_SHADER,
            fragmentShader: STAR_FRAGMENT_SHADER,
            uniforms: this.starUniforms,
            transparent: true,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
        });

        const pts = new THREE.Points(geo, mat);
        pts.renderOrder = -5;
        return pts;
    }

    update(elapsedSec, astronomy, weather, projectorCfg) {
        const trueBlack = projectorCfg.sky_mode === 'true_black';
        const brightness = projectorCfg.brightness ?? 1.0;

        const sunElev = astronomy?.sun_elevation_deg ?? 30.0;
        const sunAz = astronomy?.sun_azimuth_deg ?? 170.0;
        const moonElev = astronomy?.moon_elevation_deg ?? -20.0;
        const moonAz = astronomy?.moon_azimuth_deg ?? 30.0;
        const moonPhase = astronomy?.moon_phase ?? 0.0;
        const moonIllum = astronomy?.moon_illumination ?? (0.5 * (1.0 - Math.cos(moonPhase * Math.PI * 2.0)));

        const sunDir = azElevToVec3(sunAz, sunElev, 1.0).normalize();
        const moonDir = azElevToVec3(moonAz, moonElev, 1.0).normalize();

        this.skyUniforms.uSunDir.value.copy(sunDir);
        this.skyUniforms.uSunElev.value = sunElev;
        this.skyUniforms.uMoonDir.value.copy(moonDir);
        this.skyUniforms.uMoonElev.value = moonElev;
        this.skyUniforms.uMoonPhase.value = moonPhase;
        this.skyUniforms.uMoonIllum.value = moonIllum;
        this.skyUniforms.uCloudCover.value = weather?.cloud_cover ?? 0.25;
        this.skyUniforms.uWindSpeed.value = weather?.wind_kt ?? 10.0;
        this.skyUniforms.uTime.value = elapsedSec;
        this.skyUniforms.uBrightness.value = brightness;

        this.domeMesh.visible = !trueBlack;

        // Stars visibility: fade in during twilight/night, or subtle pinpoints in True-Black mode
        const nightBlend = THREE.MathUtils.clamp((-sunElev + 4.0) / 14.0, 0.0, 1.0);
        this.starUniforms.uTime.value = elapsedSec;
        if (trueBlack) {
            this.starUniforms.uOpacity.value = projectorCfg.show_stars_in_black_mode ? 0.55 * brightness : 0.0;
        } else {
            this.starUniforms.uOpacity.value = nightBlend * 0.92 * brightness;
        }
        this.stars.visible = this.starUniforms.uOpacity.value > 0.01;

        // Lighting adaptation so aircraft bellies look photorealistic at every hour & in True-Black mode
        const dayFactor = THREE.MathUtils.smoothstep(sunElev, -4.0, 18.0);
        const sunsetFactor = THREE.MathUtils.smoothstep(sunElev, -8.0, 2.0) * (1.0 - THREE.MathUtils.smoothstep(sunElev, 4.0, 20.0));

        if (trueBlack) {
            // Crisp moonlight + gentle upward studio fill so aircraft look vivid floating on a dark ceiling
            this.sunLight.position.copy(moonDir).multiplyScalar(8000);
            this.sunLight.color.setRGB(0.86, 0.92, 1.0);
            this.sunLight.intensity = 1.9 * brightness;

            this.bellyFillLight.color.setRGB(0.58, 0.68, 0.85);
            this.bellyFillLight.intensity = 1.15 * brightness;

            this.hemiLight.color.setRGB(0.45, 0.55, 0.72);
            this.hemiLight.groundColor.setRGB(0.28, 0.34, 0.45);
            this.hemiLight.intensity = 0.85 * brightness;
        } else if (dayFactor > 0.15) {
            this.sunLight.position.copy(sunDir).multiplyScalar(8000);
            const sunCol = new THREE.Color(0xfff6e8).lerp(new THREE.Color(0xff9254), sunsetFactor * 0.85);
            this.sunLight.color.copy(sunCol);
            this.sunLight.intensity = (1.5 + 1.2 * dayFactor) * brightness;

            // Warm golden or cool sky ground-bounce illuminating aircraft belly
            const fillCol = new THREE.Color(0x9ec4ec).lerp(new THREE.Color(0xf09c6d), sunsetFactor * 0.75);
            this.bellyFillLight.color.copy(fillCol);
            this.bellyFillLight.intensity = (0.75 + 0.55 * dayFactor) * brightness;

            this.hemiLight.color.setHex(0x88b8f0);
            this.hemiLight.groundColor.setHex(0x637384);
            this.hemiLight.intensity = (0.65 + 0.45 * dayFactor) * brightness;
        } else {
            // Night sky lighting: real moonlight when moon is up, gentle starlight when moon is set/new
            const moonVis = THREE.MathUtils.smoothstep(moonElev, -2.0, 12.0) * moonIllum;
            if (moonVis > 0.05) {
                this.sunLight.position.copy(moonDir).multiplyScalar(8000);
            } else {
                this.sunLight.position.set(1200, 6000, -1200);
            }
            this.sunLight.color.setRGB(0.72, 0.82, 1.0);
            this.sunLight.intensity = (0.45 + 0.95 * moonVis) * brightness;

            this.bellyFillLight.color.setRGB(0.38, 0.44, 0.60);
            this.bellyFillLight.intensity = (0.58 + 0.25 * moonVis) * brightness;

            this.hemiLight.color.setRGB(0.22, 0.30, 0.48);
            this.hemiLight.groundColor.setRGB(0.18, 0.20, 0.30);
            this.hemiLight.intensity = (0.48 + 0.25 * moonVis) * brightness;
        }
    }

    getContrailTint(astronomy, trueBlack) {
        if (trueBlack) return new THREE.Color(0xdbe8ff);
        const sunElev = astronomy?.sun_elevation_deg ?? 30.0;
        if (sunElev > 14.0) return new THREE.Color(0xf6f9ff);
        if (sunElev > -3.0) return new THREE.Color(0xffc092); // golden hour glowing contrails
        if (sunElev > -11.0) return new THREE.Color(0xa692b8); // twilight violet-silver
        return new THREE.Color(0x6d82a8); // moonlit night contrails
    }
}
