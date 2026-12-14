import * as THREE from '../vendor/three.module.min.js';

/**
 * Airline livery definitions mapped from ICAO 3-letter callsign prefixes & airline names.
 * Focused heavily on authentic belly, wing, engine nacelle, and tail markings visible from below!
 */
const LIVERIES = {
    AAL: {
        name: 'AMERICAN',
        fuselage: '#d7dce2',
        belly: '#c6cdd6',
        stripe: '#b91c1c',
        accent: '#1d4ed8',
        tail: '#1e3a8a',
        engine: '#cfd6df',
        wing: '#cfd5dc',
        metalness: 0.48,
        roughness: 0.28,
    },
    UAL: {
        name: 'UNITED',
        fuselage: '#f2f5f9',
        belly: '#1e3a8a',
        stripe: '#0284c7',
        accent: '#d97706',
        tail: '#172554',
        engine: '#1e3a8a',
        wing: '#d8dee6',
        metalness: 0.32,
        roughness: 0.30,
    },
    DAL: {
        name: 'DELTA',
        fuselage: '#f4f6f8',
        belly: '#172554',
        stripe: '#dc2626',
        accent: '#1e3a8a',
        tail: '#172554',
        engine: '#1e3a8a',
        wing: '#d4dae2',
        metalness: 0.30,
        roughness: 0.30,
    },
    SWA: {
        name: 'SOUTHWEST',
        fuselage: '#244682',
        belly: '#1e3a6e',
        stripe: '#b91c1c',
        accent: '#d97706',
        tail: '#b91c1c',
        engine: '#244682',
        wing: '#cfd6e0',
        metalness: 0.34,
        roughness: 0.28,
    },
    JBU: {
        name: 'jetBlue',
        fuselage: '#f4f7fb',
        belly: '#0f295c',
        stripe: '#0284c7',
        accent: '#38bdf8',
        tail: '#0f295c',
        engine: '#0f295c',
        wing: '#d5dde6',
        metalness: 0.28,
        roughness: 0.30,
    },
    ASA: {
        name: 'ALASKA',
        fuselage: '#f4f7fa',
        belly: '#0f2847',
        stripe: '#16a34a',
        accent: '#0ea5e9',
        tail: '#0f2847',
        engine: '#0f2847',
        wing: '#d8dfe6',
        metalness: 0.28,
        roughness: 0.30,
    },
    FFT: {
        name: 'FRONTIER',
        fuselage: '#f5f8f6',
        belly: '#15803d',
        stripe: '#16a34a',
        accent: '#22c55e',
        tail: '#15803d',
        engine: '#15803d',
        wing: '#d6ded9',
        metalness: 0.25,
        roughness: 0.32,
    },
    NKS: {
        name: 'SPIRIT',
        fuselage: '#dfc02e',
        belly: '#cbb026',
        stripe: '#111827',
        accent: '#111827',
        tail: '#dfc02e',
        engine: '#1f2937',
        wing: '#d5dae0',
        metalness: 0.30,
        roughness: 0.30,
    },
    FDX: {
        name: 'FedEx',
        fuselage: '#f5f6f8',
        belly: '#e2e6ec',
        stripe: '#4c1d95',
        accent: '#ea580c',
        tail: '#4c1d95',
        engine: '#4c1d95',
        wing: '#d2d7de',
        metalness: 0.28,
        roughness: 0.32,
    },
    UPS: {
        name: 'UPS',
        fuselage: '#f4f2ee',
        belly: '#452815',
        stripe: '#d97706',
        accent: '#f59e0b',
        tail: '#452815',
        engine: '#452815',
        wing: '#d4d4d0',
        metalness: 0.30,
        roughness: 0.34,
    },
    BAW: {
        name: 'BRITISH',
        fuselage: '#f4f6f9',
        belly: '#1e3a5f',
        stripe: '#dc2626',
        accent: '#1d4ed8',
        tail: '#1e3a8a',
        engine: '#1e3a5f',
        wing: '#d5dbe3',
        metalness: 0.32,
        roughness: 0.28,
    },
    DLH: {
        name: 'LUFTHANSA',
        fuselage: '#f5f7fa',
        belly: '#dbe1e8',
        stripe: '#0f172a',
        accent: '#facc15',
        tail: '#0f172a',
        engine: '#f5f7fa',
        wing: '#d6dce3',
        metalness: 0.32,
        roughness: 0.28,
    },
    AFR: {
        name: 'AIR FRANCE',
        fuselage: '#f8fafc',
        belly: '#e2e8f0',
        stripe: '#1e3a8a',
        accent: '#dc2626',
        tail: '#f8fafc',
        engine: '#f8fafc',
        wing: '#d8dee6',
        metalness: 0.30,
        roughness: 0.28,
    },
    KLM: {
        name: 'KLM',
        fuselage: '#0ea5e9',
        belly: '#f1f5f9',
        stripe: '#0369a1',
        accent: '#0284c7',
        tail: '#0ea5e9',
        engine: '#0ea5e9',
        wing: '#d5dde6',
        metalness: 0.30,
        roughness: 0.28,
    },
    ACA: {
        name: 'AIR CANADA',
        fuselage: '#f4f6f8',
        belly: '#111827',
        stripe: '#dc2626',
        accent: '#dc2626',
        tail: '#111827',
        engine: '#111827',
        wing: '#d6dce2',
        metalness: 0.32,
        roughness: 0.28,
    },
    MIL: {
        name: 'USAF',
        fuselage: '#64748b',
        belly: '#526072',
        stripe: '#334155',
        accent: '#94a3b8',
        tail: '#475569',
        engine: '#526072',
        wing: '#64748b',
        metalness: 0.25,
        roughness: 0.58,
    },
    DEFAULT: {
        name: '',
        fuselage: '#edf1f6',
        belly: '#ced6e0',
        stripe: '#334155',
        accent: '#0284c7',
        tail: '#1e293b',
        engine: '#d8dfe8',
        wing: '#d5dce4',
        metalness: 0.34,
        roughness: 0.30,
    },
};

// Regional carriers map to their mainline partner liveries
const PREFIX_ALIASES = {
    ENY: 'AAL',
    JIA: 'AAL',
    PDT: 'AAL',
    EDV: 'DAL',
    SKW: 'UAL',
    RPA: 'UAL',
    ASH: 'UAL',
    QXE: 'ASA',
    RCH: 'MIL',
    CNV: 'MIL',
    PAT: 'MIL',
    SAM: 'MIL',
    REACH: 'MIL',
};

export function resolveLiveryKey(callsign = '', airline = '', hex = '') {
    const cs = (callsign || '').toUpperCase().trim();
    const prefix = cs.slice(0, 3);
    if (LIVERIES[prefix]) return prefix;
    if (PREFIX_ALIASES[prefix]) return PREFIX_ALIASES[prefix];
    if ((hex || '').toUpperCase().startsWith('AE')) return 'MIL';

    const al = (airline || '').toLowerCase();
    if (al.includes('american')) return 'AAL';
    if (al.includes('united')) return 'UAL';
    if (al.includes('delta')) return 'DAL';
    if (al.includes('southwest')) return 'SWA';
    if (al.includes('jetblue')) return 'JBU';
    if (al.includes('alaska')) return 'ASA';
    if (al.includes('frontier')) return 'FFT';
    if (al.includes('spirit')) return 'NKS';
    if (al.includes('fedex')) return 'FDX';
    if (al.includes('ups')) return 'UPS';
    if (al.includes('british')) return 'BAW';
    if (al.includes('lufthansa')) return 'DLH';
    if (al.includes('air france')) return 'AFR';
    if (al.includes('klm')) return 'KLM';
    if (al.includes('air canada')) return 'ACA';
    if (al.includes('air force') || al.includes('navy') || al.includes('army')) return 'MIL';
    return 'DEFAULT';
}

const _materialCache = new Map();

/**
 * Generate and cache PBR fuselage + wing + tail material sets for each airline livery.
 */
export function getLiveryMaterials(liveryKey) {
    const key = LIVERIES[liveryKey] ? liveryKey : 'DEFAULT';
    if (_materialCache.has(key)) return _materialCache.get(key);

    const spec = LIVERIES[key];
    const fuselageTex = buildFuselageTexture(spec);
    const wingTex = buildWingTexture(spec);

    const fuselageMat = new THREE.MeshStandardMaterial({
        map: fuselageTex,
        metalness: spec.metalness,
        roughness: spec.roughness,
    });

    const bellyMat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(spec.belly),
        metalness: spec.metalness,
        roughness: spec.roughness,
    });

    const wingMat = new THREE.MeshStandardMaterial({
        map: wingTex,
        metalness: spec.metalness + 0.08,
        roughness: spec.roughness + 0.04,
    });

    const engineMat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(spec.engine),
        metalness: 0.45,
        roughness: 0.28,
    });

    const tailMat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(spec.tail),
        metalness: 0.26,
        roughness: 0.34,
    });

    const darkMetalMat = new THREE.MeshStandardMaterial({
        color: new THREE.Color('#1a202c'),
        metalness: 0.72,
        roughness: 0.25,
    });

    const wingletMat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(spec.accent),
        metalness: 0.30,
        roughness: 0.30,
    });

    const bundle = { spec, fuselageMat, bellyMat, wingMat, engineMat, tailMat, darkMetalMat, wingletMat };
    _materialCache.set(key, bundle);
    return bundle;
}

function buildFuselageTexture(spec) {
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 1024;
    const ctx = canvas.getContext('2d');
    ctx.scale(2, 2);

    // Cylindrical UV wrap: Y = nose (0) to tail (512), X = circumference (belly centered at X = 256)
    ctx.fillStyle = spec.fuselage;
    ctx.fillRect(0, 0, 512, 512);

    // Belly painted band across the underside half
    ctx.fillStyle = spec.belly;
    ctx.fillRect(128, 30, 256, 452);

    // Cylindrical ambient-occlusion & realistic curved metallic sheen across the belly
    const cylGrad = ctx.createLinearGradient(128, 0, 384, 0);
    cylGrad.addColorStop(0.0, 'rgba(8, 13, 24, 0.34)');
    cylGrad.addColorStop(0.20, 'rgba(255, 255, 255, 0.03)');
    cylGrad.addColorStop(0.50, 'rgba(255, 255, 255, 0.14)');
    cylGrad.addColorStop(0.80, 'rgba(255, 255, 255, 0.03)');
    cylGrad.addColorStop(1.0, 'rgba(8, 13, 24, 0.34)');
    ctx.fillStyle = cylGrad;
    ctx.fillRect(128, 30, 256, 452);

    // Subtle cheatline stripes along left & right fuselage flanks
    ctx.fillStyle = spec.stripe;
    ctx.fillRect(123, 44, 6, 420);
    ctx.fillRect(383, 44, 6, 420);

    ctx.fillStyle = spec.accent;
    ctx.fillRect(117, 52, 4, 405);
    ctx.fillRect(391, 52, 4, 405);

    // Boeing/Airbus composite gray center wing-box belly fairing & air-conditioning pack vents
    ctx.fillStyle = 'rgba(176, 188, 202, 0.42)';
    ctx.beginPath();
    ctx.roundRect(194, 184, 124, 128, 30);
    ctx.fill();
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.28)';
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // ECS pack intake louvers forward of main wheel wells
    ctx.fillStyle = 'rgba(15, 23, 42, 0.48)';
    ctx.fillRect(236, 198, 14, 18);
    ctx.fillRect(262, 198, 14, 18);

    // Deep recessed Boeing 737 exposed circular main wheel-well cavities (iconic overhead signature!)
    ctx.fillStyle = 'rgba(7, 11, 19, 0.86)';
    ctx.beginPath();
    ctx.arc(236, 252, 17, 0, Math.PI * 2);
    ctx.arc(276, 252, 17, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.lineWidth = 1.1;
    ctx.stroke();

    // Nose radome dielectric cap & nose-gear bay cavity
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.fillRect(128, 0, 256, 26);
    ctx.fillStyle = 'rgba(7, 11, 19, 0.78)';
    ctx.fillRect(247, 56, 18, 28);
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.42)';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(244, 54, 24, 32);

    // Aft tailstrike skid / APU exhaust vent near tailcone
    ctx.fillStyle = 'rgba(15, 23, 42, 0.45)';
    ctx.fillRect(253, 424, 6, 18);

    // Fine aluminum fuselage skin barrel seams & longitudinal stringer lines
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.12)';
    ctx.lineWidth = 0.8;
    for (let y = 36; y < 486; y += 22) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(512, y);
        ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.07)';
    for (const x of [168, 208, 256, 304, 344]) {
        ctx.beginPath();
        ctx.moveTo(x, 36);
        ctx.lineTo(x, 476);
        ctx.stroke();
    }

    // Passenger window dots high along both upper flanks (only glimpsed when banking!)
    ctx.fillStyle = 'rgba(255, 236, 195, 0.72)';
    for (let y = 96; y < 395; y += 10) {
        ctx.fillRect(96, y, 4, 3);
        ctx.fillRect(412, y, 4, 3);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
}

function buildWingTexture(spec) {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 256;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = spec.wing;
    ctx.fillRect(0, 0, 256, 256);

    // Metallic leading edge strip
    ctx.fillStyle = '#e5ebf2';
    ctx.fillRect(0, 0, 256, 20);

    // Wing rib & flap panel lines
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.16)';
    ctx.lineWidth = 1.5;
    for (let x = 24; x < 256; x += 28) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, 256);
        ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(0, 178);
    ctx.lineTo(256, 178);
    ctx.stroke();

    // Subtle under-wing shading gradient
    const grad = ctx.createLinearGradient(0, 0, 0, 256);
    grad.addColorStop(0, 'rgba(255,255,255,0.08)');
    grad.addColorStop(1, 'rgba(15,23,42,0.16)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 256, 256);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
}
