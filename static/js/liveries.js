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
        fuselage: '#1d4ed8',
        belly: '#1d4ed8',
        stripe: '#dc2626',
        accent: '#f59e0b',
        tail: '#dc2626',
        engine: '#1d4ed8',
        wing: '#cfd6e0',
        metalness: 0.28,
        roughness: 0.32,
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
        fuselage: '#facc15',
        belly: '#eab308',
        stripe: '#111827',
        accent: '#111827',
        tail: '#facc15',
        engine: '#facc15',
        wing: '#d9dde2',
        metalness: 0.22,
        roughness: 0.34,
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
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext('2d');

    // Cylindrical UV wrap: Y = nose (0) to tail (512), X = circumference (belly near 0.25 & 0.75 depending on rotation)
    ctx.fillStyle = spec.fuselage;
    ctx.fillRect(0, 0, 512, 512);

    // Belly painted band across the underside half
    ctx.fillStyle = spec.belly;
    ctx.fillRect(128, 36, 256, 440);

    // Subtle cheatline stripes along left & right fuselage sides
    ctx.fillStyle = spec.stripe;
    ctx.fillRect(122, 42, 10, 425);
    ctx.fillRect(380, 42, 10, 425);

    ctx.fillStyle = spec.accent;
    ctx.fillRect(114, 52, 6, 405);
    ctx.fillRect(392, 52, 6, 405);

    // Subtle aluminum fuselage panel seams
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.14)';
    ctx.lineWidth = 1;
    for (let y = 48; y < 480; y += 32) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(512, y);
        ctx.stroke();
    }

    // Passenger window dots along both flanks
    ctx.fillStyle = 'rgba(255, 232, 180, 0.85)';
    for (let y = 96; y < 395; y += 11) {
        ctx.fillRect(98, y, 5, 4);
        ctx.fillRect(409, y, 5, 4);
    }

    // Cockpit wrap-around dark glass near nose
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(40, 44, 72, 16);
    ctx.fillRect(400, 44, 72, 16);

    // Crisp airline title painted on the belly (authentic detail seen looking up!)
    if (spec.name) {
        ctx.save();
        ctx.translate(256, 235);
        ctx.rotate(-Math.PI / 2);
        ctx.font = 'bold 34px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        // Choose high-contrast ink against belly color
        const darkBelly = ['#1e3a8a', '#172554', '#1d4ed8', '#0f295c', '#0f2847', '#15803d', '#452815', '#1e3a5f', '#111827', '#526072'].includes(spec.belly);
        ctx.fillStyle = darkBelly ? 'rgba(255,255,255,0.9)' : 'rgba(15,23,42,0.85)';
        ctx.fillText(spec.name, 0, 0);
        ctx.restore();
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
