import * as THREE from '../vendor/three.module.min.js';

const CONTRAIL_VERT = /* glsl */ `
attribute float aAge;
varying vec2 vUv;
varying float vAge;
void main() {
    vUv = uv;
    vAge = aAge;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const CONTRAIL_FRAG = /* glsl */ `
precision mediump float;
varying vec2 vUv;
varying float vAge;
uniform vec3 uColor;
uniform float uMaxAge;
uniform float uOpacity;
uniform float uTime;

float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
        mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
        mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
        f.y
    );
}

void main() {
    float normAge = clamp(vAge / max(uMaxAge, 1.0), 0.0, 1.0);
    // Soft feathered cross-section (vUv.y: 0..1 across ribbon width)
    float edge = 1.0 - abs(vUv.y * 2.0 - 1.0);
    edge = pow(clamp(edge, 0.0, 1.0), 1.65);

    // Subtle turbulent billowing as trail ages
    float billow = 0.72 + 0.28 * noise(vec2(vUv.x * 16.0 - uTime * 0.2, vUv.y * 4.5));
    // Fade in immediately behind nozzle and dissolve smoothly over uMaxAge
    float headFade = smoothstep(0.0, 0.03, normAge);
    float tailFade = pow(1.0 - normAge, 1.55);

    float alpha = edge * billow * headFade * tailFade * uOpacity;
    if (alpha < 0.008) discard;
    gl_FragColor = vec4(uColor, alpha);
}
`;

const MAX_POINTS = 72;

/**
 * Dynamic ribbon condensation trail attached to one engine exhaust of an aircraft.
 */
export class ContrailRibbon {
    constructor(scene, maxAgeSec = 32.0) {
        this.scene = scene;
        this.maxAgeSec = maxAgeSec;
        this.samples = []; // { pos: Vector3, right: Vector3, time: number }
        this.lastSampleTime = -999;

        const vertCount = MAX_POINTS * 2;
        this.positions = new Float32Array(vertCount * 3);
        this.uvs = new Float32Array(vertCount * 2);
        this.ages = new Float32Array(vertCount);
        const indices = [];
        for (let i = 0; i < MAX_POINTS - 1; i++) {
            const a = i * 2;
            const b = a + 1;
            const c = a + 2;
            const d = a + 3;
            indices.push(a, b, c, b, d, c);
        }

        this.geo = new THREE.BufferGeometry();
        this.geo.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
        this.geo.setAttribute('uv', new THREE.BufferAttribute(this.uvs, 2));
        this.geo.setAttribute('aAge', new THREE.BufferAttribute(this.ages, 1));
        this.geo.setIndex(indices);
        this.geo.setDrawRange(0, 0);

        this.uniforms = {
            uColor: { value: new THREE.Color(0xf6f9ff) },
            uMaxAge: { value: maxAgeSec },
            uOpacity: { value: 0.62 },
            uTime: { value: 0.0 },
        };

        this.mat = new THREE.ShaderMaterial({
            vertexShader: CONTRAIL_VERT,
            fragmentShader: CONTRAIL_FRAG,
            uniforms: this.uniforms,
            transparent: true,
            depthWrite: false,
            side: THREE.DoubleSide,
        });

        this.mesh = new THREE.Mesh(this.geo, this.mat);
        this.mesh.frustumCulled = false;
        this.mesh.renderOrder = 2;
        scene.add(this.mesh);
    }

    update(worldPos, rightDir, nowSec, emitActive, baseHalfWidth, tintColor, opacity) {
        this.uniforms.uTime.value = nowSec;
        this.uniforms.uColor.value.copy(tintColor);
        this.uniforms.uOpacity.value = opacity;

        if (emitActive && nowSec - this.lastSampleTime >= 0.35) {
            this.lastSampleTime = nowSec;
            this.samples.push({
                pos: worldPos.clone(),
                right: rightDir.clone().normalize(),
                time: nowSec,
            });
            if (this.samples.length > MAX_POINTS) {
                this.samples.shift();
            }
        }

        // Prune expired points
        while (this.samples.length > 0 && nowSec - this.samples[0].time > this.maxAgeSec) {
            this.samples.shift();
        }

        const count = this.samples.length;
        if (count < 2) {
            this.geo.setDrawRange(0, 0);
            return;
        }

        for (let i = 0; i < count; i++) {
            const s = this.samples[i];
            const age = Math.max(0, nowSec - s.time);
            // Natural turbulent widening over time behind the aircraft
            const halfW = baseHalfWidth * (1.0 + (age / this.maxAgeSec) * 4.8);
            const idx = i * 2;
            const p0 = idx * 3;
            const p1 = (idx + 1) * 3;

            this.positions[p0] = s.pos.x - s.right.x * halfW;
            this.positions[p0 + 1] = s.pos.y - s.right.y * halfW;
            this.positions[p0 + 2] = s.pos.z - s.right.z * halfW;

            this.positions[p1] = s.pos.x + s.right.x * halfW;
            this.positions[p1 + 1] = s.pos.y + s.right.y * halfW;
            this.positions[p1 + 2] = s.pos.z + s.right.z * halfW;

            const u = i / (MAX_POINTS - 1);
            this.uvs[idx * 2] = u;
            this.uvs[idx * 2 + 1] = 0.0;
            this.uvs[(idx + 1) * 2] = u;
            this.uvs[(idx + 1) * 2 + 1] = 1.0;

            this.ages[idx] = age;
            this.ages[idx + 1] = age;
        }

        this.geo.attributes.position.needsUpdate = true;
        this.geo.attributes.uv.needsUpdate = true;
        this.geo.attributes.aAge.needsUpdate = true;
        this.geo.setDrawRange(0, (count - 1) * 6);
    }

    dispose() {
        this.scene.remove(this.mesh);
        this.geo.dispose();
        this.mat.dispose();
    }
}
