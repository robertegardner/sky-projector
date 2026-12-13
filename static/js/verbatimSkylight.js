/**
 * Verbatim Canvas 2D port of cpaczek/skylight's display renderer (MIT License, Copyright (c) 2026 cpaczek)
 * Full-parity browser edition integrated with Sky Projector's live /api/sky, /events, /api/airport, and /api/tle streams.
 *
 * Includes Skylight's complete feature set:
 *   - Themes: 'ambient' · 'telemetry' · 'focus' (34px hero detail panel for nearest flight)
 *   - Projection modes: 'map' (Flat Sky Plan, 1-mi/km rings) · 'sky' (Look-Up Dome, 15°..75° elevation contours)
 *   - Calibration: rotationDeg, mirrorX, mirrorY, labelRotationDeg, radiusMiles, brightness, maxFps
 *   - Labels & Units: labelDensity ('all' | 'nearestN' | 'nearestOnly'), showFields, nameDisplay, locationDisplay,
 *     kt/mph/kmh, ft/m, mi/km, Window-to-Elsewhere destination great-circle arcs + local time & distance-to-go
 *   - Live Sky & Time Scrubber: J2000 bright stars, per-constellation asterisms, Sun, Moon crescent + earthshine,
 *     naked-eye planets, TLE satellites/ISS + nextISSPass() finder, planetariumMode, skyTimeOffsetMin (-720..+720m)
 *   - Interactive Hover & Click-Card Picking: 1.45× eased hover/selection scale, getPickables(), getScreenPos(), getAlpha()
 */

import { classifyAirframe } from './aircraftFactory.js';
import { formatAircraftType, inferAirlineName } from './aircraftMeta.js';
import { raDecToAzElev } from './skyCatalog.js';

const DEG = Math.PI / 180;
const R2D = 180 / Math.PI;
const FT_TO_M = 0.3048;
const KT_TO_MS = 0.514444;
const MI_TO_M = 1609.344;
const KM_TO_M = 1000;
const RENDER_DELAY_MS = 2150;
const SKY_LABEL_GAP = 4;
const EMERGENCY_SQUAWKS = new Set(['7500', '7600', '7700']);

export const DEFAULT_SKYLIGHT_CONFIG = {
    radiusMiles: 6.0,
    rotationDeg: 0,
    mirrorX: true,
    mirrorY: false,
    labelRotationDeg: 0,
    projectionMode: 'map', // 'map' | 'sky'
    minAltitudeFt: 100,
    maxAltitudeFt: 60000,
    hideOnGround: true,
    interpolate: true,
    maxExtrapolationSec: 5,
    staleSec: 20,
    smoothing: 0.18,
    maxFps: 0,
    theme: 'ambient', // 'ambient' | 'telemetry' | 'focus'
    palette: {
        bg: '#000000',
        glyph: '#E8ECFF',
        trail: '#6B7280',
        accent: '#9B7ECF',
        warn: '#FF5A47',
        grid: '#3A4256',
        text: '#AEB6C6',
    },
    glyphSizePx: 22,
    altitudeColor: true,
    trailSeconds: 45,
    brightness: 1.0,
    labelDensity: 'all', // 'all' | 'nearestN' | 'nearestOnly'
    nearestN: 5,
    showFields: {
        name: true,
        type: true,
        altitude: true,
        speed: true,
        verticalRate: false,
        destination: true,
        registration: false,
    },
    nameDisplay: 'flight', // 'flight' | 'airline'
    locationDisplay: 'name', // 'name' | 'iata'
    speedUnit: 'kt', // 'kt' | 'mph' | 'kmh'
    altitudeUnit: 'ft', // 'ft' | 'm'
    distanceUnit: 'mi', // 'mi' | 'km'
    rangeRings: true,
    compass: true,
    highlightEmergency: true,
    showAirport: true,
    airport: null,
    showHud: false,
    planetariumMode: false,
    showStars: true,
    showSun: true,
    showMoon: true,
    showSatellites: true,
    satelliteLabels: false,
    showPlanets: true,
    constellations: {
        orion: true,
        ursa_major: true,
        cassiopeia: true,
        summer_triangle: true,
        winter_triangle: true,
    },
    starMagLimit: 2.6,
    starLabelMagLimit: 0.3,
    skyTimeOffsetMin: 0,
    showDestArc: true,
    showRouteDetail: true,
};

// Verbatim cpaczek/skylight shared/src/stars.ts
export const SKYLIGHT_STARS = [
    { id: 'sirius', name: 'Sirius', ra: 101.288, dec: -16.716, mag: -1.46 },
    { id: 'canopus', name: 'Canopus', ra: 95.988, dec: -52.696, mag: -0.74 },
    { id: 'rigil', name: 'Rigil Kent.', ra: 219.9, dec: -60.835, mag: -0.27 },
    { id: 'arcturus', name: 'Arcturus', ra: 213.915, dec: 19.182, mag: -0.05 },
    { id: 'vega', name: 'Vega', ra: 279.234, dec: 38.784, mag: 0.03 },
    { id: 'capella', name: 'Capella', ra: 79.173, dec: 45.998, mag: 0.08 },
    { id: 'rigel', name: 'Rigel', ra: 78.6345, dec: -8.2016, mag: 0.13 },
    { id: 'procyon', name: 'Procyon', ra: 114.825, dec: 5.225, mag: 0.34 },
    { id: 'betelgeuse', name: 'Betelgeuse', ra: 88.7925, dec: 7.407, mag: 0.42 },
    { id: 'achernar', name: 'Achernar', ra: 24.429, dec: -57.237, mag: 0.46 },
    { id: 'hadar', name: 'Hadar', ra: 210.9555, dec: -60.373, mag: 0.61 },
    { id: 'altair', name: 'Altair', ra: 297.696, dec: 8.868, mag: 0.77 },
    { id: 'aldebaran', name: 'Aldebaran', ra: 68.9805, dec: 16.509, mag: 0.85 },
    { id: 'spica', name: 'Spica', ra: 201.2985, dec: -11.161, mag: 1.04 },
    { id: 'antares', name: 'Antares', ra: 247.3515, dec: -26.432, mag: 1.09 },
    { id: 'pollux', name: 'Pollux', ra: 116.3295, dec: 28.026, mag: 1.14 },
    { id: 'fomalhaut', name: 'Fomalhaut', ra: 344.412, dec: -29.622, mag: 1.16 },
    { id: 'deneb', name: 'Deneb', ra: 310.3575, dec: 45.28, mag: 1.25 },
    { id: 'regulus', name: 'Regulus', ra: 152.0925, dec: 11.967, mag: 1.35 },
    { id: 'adhara', name: 'Adhara', ra: 104.655, dec: -28.972, mag: 1.5 },
    { id: 'castor', name: 'Castor', ra: 113.6505, dec: 31.888, mag: 1.57 },
    { id: 'shaula', name: 'Shaula', ra: 263.4015, dec: -37.104, mag: 1.62 },
    { id: 'bellatrix', name: 'Bellatrix', ra: 81.282, dec: 6.35, mag: 1.64 },
    { id: 'elnath', name: 'Elnath', ra: 81.573, dec: 28.608, mag: 1.65 },
    { id: 'alnilam', name: 'Alnilam', ra: 84.054, dec: -1.202, mag: 1.69 },
    { id: 'alnitak', name: 'Alnitak', ra: 85.1895, dec: -1.943, mag: 1.74 },
    { id: 'alioth', name: 'Alioth', ra: 193.506, dec: 55.96, mag: 1.77 },
    { id: 'dubhe', name: 'Dubhe', ra: 165.9315, dec: 61.751, mag: 1.79 },
    { id: 'mirfak', name: 'Mirfak', ra: 51.0808, dec: 49.861, mag: 1.79 },
    { id: 'alkaid', name: 'Alkaid', ra: 206.8845, dec: 49.313, mag: 1.86 },
    { id: 'polaris', name: 'Polaris', ra: 37.9545, dec: 89.264, mag: 1.98 },
    { id: 'mizar', name: 'Mizar', ra: 200.9805, dec: 54.925, mag: 2.04 },
    { id: 'saiph', name: 'Saiph', ra: 86.937, dec: -9.6696, mag: 2.06 },
    { id: 'mintaka', name: 'Mintaka', ra: 83.0016, dec: -0.299, mag: 2.23 },
    { id: 'merak', name: 'Merak', ra: 165.4605, dec: 56.382, mag: 2.37 },
    { id: 'phecda', name: 'Phecda', ra: 178.458, dec: 53.695, mag: 2.44 },
    { id: 'megrez', name: 'Megrez', ra: 183.8565, dec: 57.033, mag: 3.31 },
    { id: 'schedar', name: 'Schedar', ra: 10.1268, dec: 56.537, mag: 2.24 },
    { id: 'caph', name: 'Caph', ra: 2.2945, dec: 59.15, mag: 2.28 },
    { id: 'navi', name: 'Gamma Cas', ra: 14.1772, dec: 60.717, mag: 2.47 },
    { id: 'ruchbah', name: 'Ruchbah', ra: 21.454, dec: 60.235, mag: 2.68 },
    { id: 'segin', name: 'Segin', ra: 28.5988, dec: 63.67, mag: 3.35 },
];

export const SKYLIGHT_CONSTELLATIONS = [
    {
        id: 'orion',
        name: 'Orion',
        segments: [
            ['betelgeuse', 'bellatrix'], ['betelgeuse', 'alnitak'], ['bellatrix', 'mintaka'],
            ['alnitak', 'alnilam'], ['alnilam', 'mintaka'],
            ['alnitak', 'saiph'], ['mintaka', 'rigel'], ['saiph', 'rigel'],
        ],
    },
    {
        id: 'ursa_major',
        name: 'Big Dipper',
        segments: [
            ['dubhe', 'merak'], ['merak', 'phecda'], ['phecda', 'megrez'],
            ['megrez', 'dubhe'], ['megrez', 'alioth'], ['alioth', 'mizar'],
            ['mizar', 'alkaid'],
        ],
    },
    {
        id: 'cassiopeia',
        name: 'Cassiopeia',
        segments: [
            ['segin', 'ruchbah'], ['ruchbah', 'navi'], ['navi', 'schedar'],
            ['schedar', 'caph'],
        ],
    },
    {
        id: 'summer_triangle',
        name: 'Summer Triangle',
        segments: [['vega', 'deneb'], ['deneb', 'altair'], ['altair', 'vega']],
    },
    {
        id: 'winter_triangle',
        name: 'Winter Triangle',
        segments: [['betelgeuse', 'sirius'], ['sirius', 'procyon'], ['procyon', 'betelgeuse']],
    },
];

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

// --- Unit conversions & formatting (matching cpaczek/skylight shared/src/format.ts) ---

export function convertDistance(miles, unit = 'mi') {
    return unit === 'km' ? +(miles * 1.609344).toFixed(1) : +Number(miles).toFixed(1);
}

export function convertDistanceToMi(val, unit = 'mi') {
    return unit === 'km' ? val / 1.609344 : val;
}

export function convertAltitude(ft, unit = 'ft') {
    return unit === 'm' ? Math.round(ft * FT_TO_M) : Math.round(ft);
}

export function convertAltitudeToFt(val, unit = 'ft') {
    return unit === 'm' ? Math.round(val / FT_TO_M) : Math.round(val);
}

export function formatDistance(miles, unit = 'mi') {
    if (unit === 'km') {
        const km = miles * 1.609344;
        return `${km >= 10 ? Math.round(km).toLocaleString('en-US') : km.toFixed(1)} km`;
    }
    return `${miles >= 10 ? Math.round(miles).toLocaleString('en-US') : Number(miles).toFixed(1)} mi`;
}

export function formatAltitude(ft, unit = 'ft') {
    if (unit === 'm') {
        return `${Math.round(ft * FT_TO_M).toLocaleString('en-US')} m`;
    }
    const r = Math.round(ft);
    return `${r.toLocaleString('en-US')} ft`;
}

export function formatSpeed(kt, unit = 'kt') {
    if (unit === 'mph') return `${Math.round(kt * 1.15078)} mph`;
    if (unit === 'kmh') return `${Math.round(kt * 1.852)} km/h`;
    return `${Math.round(kt)} kt`;
}

function clamp01(x) {
    return x < 0 ? 0 : x > 1 ? 1 : x;
}

function norm360(d) {
    return ((d % 360) + 360) % 360;
}

function rgba(c, a) {
    return `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
}

function hexToRgb(hex = '#E8ECFF') {
    const m = String(hex || '#E8ECFF').replace('#', '');
    const n = m.length === 3 ? m.split('').map((c) => c + c).join('') : m;
    const int = parseInt(n, 16);
    if (!Number.isFinite(int)) return [232, 236, 255];
    return [(int >> 16) & 255, (int >> 8) & 255, int & 255];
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

function lerpAzimuth(a, b, f) {
    const diff = ((b - a + 540) % 360) - 180;
    return norm360(a + diff * f);
}

function skyGlyphScale(slantM) {
    return Math.max(0.68, Math.min(1.45, Math.pow(4800 / Math.max(600, slantM), 0.34)));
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

export function localTimeAtLon(lon, offsetMin = 0) {
    const now = new Date(Date.now() + offsetMin * 60000);
    const utcMin = now.getUTCHours() * 60 + now.getUTCMinutes();
    let m = Math.round(utcMin + Math.round(lon / 15) * 60) % 1440;
    if (m < 0) m += 1440;
    const hh = Math.floor(m / 60);
    const mm = Math.floor(m % 60);
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function greatCircleMiles(lat1, lon1, lat2, lon2) {
    const p1 = lat1 * DEG;
    const p2 = lat2 * DEG;
    const dp = (lat2 - lat1) * DEG;
    const dl = (lon2 - lon1) * DEG;
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 3958.8 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

// --- Client-side Solar, Lunar, Sidereal & TLE Satellite Ephemeris (supports skyTimeOffsetMin scrubbing) ---

function julianDate(date) {
    return date.getTime() / 86400000 + 2440587.5;
}

function gmstDeg(jd) {
    const T = (jd - 2451545.0) / 36525.0;
    return norm360(
        280.46061837 + 360.98564736629 * (jd - 2451545.0) + 0.000387933 * T * T - (T * T * T) / 38710000.0
    );
}

function computeSunMoonAt(date, latDeg, lonDeg) {
    const jd = julianDate(date);
    const n = jd - 2451545.0;
    const lstDeg = norm360(gmstDeg(jd) + lonDeg);

    // Sun J2000 low-order analytical coordinates
    const L = norm360(280.460 + 0.9856474 * n);
    const g = norm360(357.528 + 0.9856003 * n) * DEG;
    const lambdaSun = (L + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * DEG;
    const eps = (23.439 - 0.0000004 * n) * DEG;
    const sunRa = norm360(Math.atan2(Math.cos(eps) * Math.sin(lambdaSun), Math.cos(lambdaSun)) * R2D);
    const sunDec = Math.asin(Math.sin(eps) * Math.sin(lambdaSun)) * R2D;
    const sunHor = raDecToAzElev(sunRa, sunDec, lstDeg, latDeg);

    // Moon J2000 analytical coordinates + phase
    const Lm = norm360(218.316 + 13.176396 * n);
    const Mm = norm360(134.963 + 13.064993 * n) * DEG;
    const Fm = norm360(93.272 + 13.229350 * n) * DEG;
    const Dm = norm360(Lm - L) * DEG;
    const lonMoon = (Lm + 6.289 * Math.sin(Mm) - 1.274 * Math.sin(2 * Dm - Mm) + 0.658 * Math.sin(2 * Dm)) * DEG;
    const latMoon = (5.128 * Math.sin(Fm)) * DEG;

    const xEcl = Math.cos(latMoon) * Math.cos(lonMoon);
    const yEcl = Math.cos(eps) * Math.cos(latMoon) * Math.sin(lonMoon) - Math.sin(eps) * Math.sin(latMoon);
    const zEcl = Math.sin(eps) * Math.cos(latMoon) * Math.sin(lonMoon) + Math.cos(eps) * Math.sin(latMoon);
    const moonRa = norm360(Math.atan2(yEcl, xEcl) * R2D);
    const moonDec = Math.asin(Math.max(-1, Math.min(1, zEcl))) * R2D;
    const moonHor = raDecToAzElev(moonRa, moonDec, lstDeg, latDeg);

    const elongDeg = norm360(lonMoon * R2D - lambdaSun * R2D);
    const illum = 0.5 * (1 - Math.cos(elongDeg * DEG));
    const waning = elongDeg > 180;

    return {
        lstDeg,
        sun: { az: sunHor.azDeg, alt: sunHor.elevDeg },
        moon: { az: moonHor.azDeg, alt: moonHor.elevDeg, illum, waning },
    };
}

function parseTleRecord(tle) {
    if (!tle || !tle.line1 || !tle.line2) return null;
    try {
        const l1 = tle.line1;
        const l2 = tle.line2;
        const noradId = l1.slice(2, 7).trim();
        const epochYr2 = parseInt(l1.slice(18, 20), 10);
        const epochYear = epochYr2 < 57 ? 2000 + epochYr2 : 1900 + epochYr2;
        const epochDays = parseFloat(l1.slice(20, 32));
        const epochMs = Date.UTC(epochYear, 0, 1, 0, 0, 0) + (epochDays - 1) * 86400000;

        const inc = parseFloat(l2.slice(8, 16)) * DEG;
        const raan0 = parseFloat(l2.slice(17, 25)) * DEG;
        const ecc = parseFloat(`0.${l2.slice(26, 33).trim()}`);
        const argp0 = parseFloat(l2.slice(34, 42)) * DEG;
        const m0 = parseFloat(l2.slice(43, 51)) * DEG;
        const revPerDay = parseFloat(l2.slice(52, 63));
        if (!Number.isFinite(revPerDay) || revPerDay <= 0) return null;
        return { name: tle.name || noradId, noradId, epochMs, inc, raan0, ecc, argp0, m0, revPerDay };
    } catch {
        return null;
    }
}

export function propagateTleLookAngles(tle, date, latDeg, lonDeg) {
    const rec = tle._parsed !== undefined ? tle._parsed : (tle._parsed = parseTleRecord(tle));
    if (!rec) return null;

    const mu = 398600.4418; // km^3 / s^2
    const Re = 6378.137; // km
    const J2 = 1.08262668e-3;
    const nRadSec = (rec.revPerDay * 2 * Math.PI) / 86400;
    const aKm = Math.cbrt(mu / (nRadSec * nRadSec));
    const dtSec = (date.getTime() - rec.epochMs) / 1000;

    // J2 secular nodal regression & perigee advance for accurate LEO passes
    const p = aKm * (1 - rec.ecc * rec.ecc);
    const j2Factor = 1.5 * J2 * Math.pow(Re / p, 2) * nRadSec;
    const raan = rec.raan0 - j2Factor * Math.cos(rec.inc) * dtSec;
    const argp = rec.argp0 + 0.5 * j2Factor * (5 * Math.cos(rec.inc) ** 2 - 1) * dtSec;

    const M = ((rec.m0 + nRadSec * dtSec) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
    let E = M;
    for (let k = 0; k < 4; k++) {
        E = E - (E - rec.ecc * Math.sin(E) - M) / (1 - rec.ecc * Math.cos(E));
    }
    const sinV = (Math.sqrt(1 - rec.ecc * rec.ecc) * Math.sin(E)) / (1 - rec.ecc * Math.cos(E));
    const cosV = (Math.cos(E) - rec.ecc) / (1 - rec.ecc * Math.cos(E));
    const u = argp + Math.atan2(sinV, cosV);
    const rKm = aKm * (1 - rec.ecc * Math.cos(E));

    const cosO = Math.cos(raan);
    const sinO = Math.sin(raan);
    const cosU = Math.cos(u);
    const sinU = Math.sin(u);
    const cosI = Math.cos(rec.inc);
    const sinI = Math.sin(rec.inc);

    const xEci = rKm * (cosO * cosU - sinO * sinU * cosI);
    const yEci = rKm * (sinO * cosU + cosO * sinU * cosI);
    const zEci = rKm * (sinU * sinI);

    const gst = gmstDeg(julianDate(date)) * DEG;
    const cosG = Math.cos(gst);
    const sinG = Math.sin(gst);
    const xEcf = xEci * cosG + yEci * sinG;
    const yEcf = -xEci * sinG + yEci * cosG;
    const zEcf = zEci;

    const lat = latDeg * DEG;
    const lon = lonDeg * DEG;
    const cosLat = Math.cos(lat);
    const sinLat = Math.sin(lat);
    const cosLon = Math.cos(lon);
    const sinLon = Math.sin(lon);

    const obsX = Re * cosLat * cosLon;
    const obsY = Re * cosLat * sinLon;
    const obsZ = Re * sinLat;

    const dx = xEcf - obsX;
    const dy = yEcf - obsY;
    const dz = zEcf - obsZ;

    const east = -sinLon * dx + cosLon * dy;
    const north = -sinLat * cosLon * dx - sinLat * sinLon * dy + cosLat * dz;
    const up = cosLat * cosLon * dx + cosLat * sinLon * dy + sinLat * dz;
    const rangeKm = Math.hypot(east, north, up);
    const alt = Math.asin(Math.max(-1, Math.min(1, up / Math.max(1e-3, rangeKm)))) * R2D;
    const az = norm360(Math.atan2(east, north) * R2D);
    const isISS = /\bISS\b|\bZARYA\b/i.test(rec.name);

    return {
        kind: isISS ? 'iss' : 'satellite',
        name: rec.name.replace(/\s*\(.*\)\s*$/, '').trim(),
        noradId: rec.noradId,
        az,
        alt,
        altitudeKm: Math.max(120, Math.round(rKm - Re)),
    };
}

export function nextISSPass(fromMs, latDeg, lonDeg, tles = [], minAlt = 10, horizonHours = 12) {
    const iss = (tles || []).find((t) => /\bISS\b|\bZARYA\b/i.test(t.name || ''));
    if (!iss) return null;
    const stepMs = 30000;
    for (let t = fromMs + stepMs; t <= fromMs + horizonHours * 3600000; t += stepMs) {
        const look = propagateTleLookAngles(iss, new Date(t), latDeg, lonDeg);
        if (look && look.alt >= minAlt) return t;
    }
    return null;
}

/**
 * Verbatim cpaczek/skylight labelLines() — shared by the canvas renderer AND Control's live Plane detail preview card.
 */
export function buildLabelLines(cfg, ac, altFtOverride) {
    const f = cfg.showFields || DEFAULT_SKYLIGHT_CONFIG.showFields;
    const isTelemetry = cfg.theme === 'telemetry';
    const out = [];

    const callsign = ac.flight || ac.callsign || (ac.hex || '').toUpperCase();
    const airline = inferAirlineName(callsign, ac.airline);
    if (f.name) {
        const title = cfg.nameDisplay === 'airline' ? (airline || callsign) : callsign;
        if (title) out.push({ text: title, kind: 'title' });
    }

    const sub = [];
    const rawType = ac.typeName || formatAircraftType(ac.typeCode || ac.aircraft_type) || ac.typeCode || ac.aircraft_type;
    if (f.type && rawType) sub.push(rawType);

    const alt = altFtOverride ?? ac.altBaro ?? ac.altitude ?? ac.altGeom;
    if (f.altitude) {
        if (ac.onGround) sub.push('GND');
        else if (alt != null) sub.push(formatAltitude(alt, cfg.altitudeUnit));
    }

    const gs = ac.gs ?? ac.speed;
    if (f.speed && gs != null) sub.push(formatSpeed(gs, cfg.speedUnit));

    const vrate = ac.baroRate ?? ac.vert_rate;
    if ((f.verticalRate || isTelemetry) && vrate != null && Math.abs(vrate) >= 64) {
        const sign = vrate > 0 ? '+' : '';
        sub.push(`${sign}${Math.round(vrate)} fpm`);
    }
    if (sub.length) out.push({ text: sub.join('   '), kind: 'sub' });

    const origIata = ac.origin || ac.origin_iata || '';
    const destIata = ac.destination || ac.dest_iata || '';
    const origName = ac.originName || ac.origin_name || '';
    const destName = ac.destName || ac.dest_name || '';
    const destLat = ac.destLat ?? ac.dest_lat;
    const destLon = ac.destLon ?? ac.dest_lon;

    if (f.destination && destIata) {
        const origLabel = cfg.locationDisplay === 'name' && origName ? origName : origIata;
        const destLabel = cfg.locationDisplay === 'name' && destName ? destName : destIata;
        out.push({ text: [origLabel, destLabel].filter(Boolean).join(' → '), kind: 'sub' });

        if (cfg.showRouteDetail && destLon != null) {
            const bits = [`${localTimeAtLon(destLon, cfg.skyTimeOffsetMin || 0)} local`];
            let mi = ac.miles_to_go;
            if (mi == null && ac.lat != null && ac.lon != null && destLat != null) {
                mi = Math.round(greatCircleMiles(ac.lat, ac.lon, destLat, destLon));
            }
            if (mi != null && mi > 1) {
                bits.push(`${formatDistance(mi, cfg.distanceUnit)} to go`);
            }
            out.push({ text: bits.join('   ·   '), kind: 'sub' });
        }
    }

    const reg = ac.registration || (isTelemetry ? (ac.hex || '').toUpperCase() : '');
    if ((f.registration || isTelemetry) && reg) {
        out.push({ text: reg, kind: 'sub' });
    }
    return out;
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
        this.lastFrameDt = 0.016;
        this.nextFrameDue = 0;
        this.frameT = 0;
        this.raf = 0;
        this.sourceDownAt = null;

        this.tles = [];
        this.lastPickables = [];
        this.satPickables = [];
        this.lastAlpha = new Map();
        this.hoveredId = null;
        this.selectedId = null;
        this.hoverScale = new Map();

        this.syncFromServerConfig = opts.syncFromServerConfig ?? false;
        this.followServerRadius = opts.followServerRadius ?? false;

        this.settings = {
            ...DEFAULT_SKYLIGHT_CONFIG,
            ...opts,
            palette: { ...DEFAULT_SKYLIGHT_CONFIG.palette, ...(opts.palette || {}) },
            showFields: { ...DEFAULT_SKYLIGHT_CONFIG.showFields, ...(opts.showFields || {}) },
            constellations: { ...DEFAULT_SKYLIGHT_CONFIG.constellations, ...(opts.constellations || {}) },
        };

        this.resize();
    }

    setSettings(patch) {
        if (!patch) return;
        this.settings = {
            ...this.settings,
            ...patch,
            palette: { ...this.settings.palette, ...(patch.palette || {}) },
            showFields: { ...this.settings.showFields, ...(patch.showFields || {}) },
            constellations: { ...this.settings.constellations, ...(patch.constellations || {}) },
        };
    }

    setTles(tles) {
        if (Array.isArray(tles)) this.tles = tles;
    }

    setHovered(id) {
        this.hoveredId = id || null;
    }

    setSelected(id) {
        this.selectedId = id || null;
    }

    setSourceOk(ok) {
        if (ok) this.sourceDownAt = null;
        else if (this.sourceDownAt === null) this.sourceDownAt = performance.now();
    }

    getPickables() {
        return [...this.lastPickables, ...this.satPickables];
    }

    getPickable(id) {
        return (
            this.lastPickables.find((p) => p.id === id) ||
            this.satPickables.find((p) => p.id === id) ||
            null
        );
    }

    getScreenPos(id) {
        const p = this.getPickable(id);
        return p ? { x: p.x, y: p.y } : null;
    }

    getAlpha(id) {
        if (this.lastAlpha.has(id)) return this.lastAlpha.get(id);
        return this.satPickables.some((s) => s.id === id) ? 1 : 0;
    }

    _easedScale(id, active) {
        const target = active ? 1.45 : 1;
        const cur = this.hoverScale.get(id) ?? 1;
        const next = cur + (target - cur) * Math.min(1, this.lastFrameDt * 8);
        if (!active && Math.abs(next - 1) < 0.01) {
            this.hoverScale.delete(id);
            return 1;
        }
        this.hoverScale.set(id, next);
        return next;
    }

    async _fetchTles() {
        try {
            const res = await fetch('/api/tle');
            if (res.ok) {
                const data = await res.json();
                if (Array.isArray(data)) this.tles = data;
            }
        } catch {
            // Keep existing or empty TLE list
        }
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
        this._fetchTles();
        this._tleTimer = setInterval(() => this._fetchTles(), 3600000);
        const loop = (now) => {
            this.raf = requestAnimationFrame(loop);
            const fps = this.settings.maxFps || 0;
            if (fps > 0) {
                const interval = 1000 / fps;
                if (this.nextFrameDue === 0) this.nextFrameDue = now;
                if (now < this.nextFrameDue) return;
                this.nextFrameDue += interval;
                if (now - this.nextFrameDue > interval) this.nextFrameDue = now + interval;
            } else {
                this.nextFrameDue = 0;
            }
            this.draw(now);
        };
        this.raf = requestAnimationFrame(loop);
    }

    stop() {
        cancelAnimationFrame(this.raf);
        if (this._tleTimer) clearInterval(this._tleTimer);
    }

    _passesFilter(ac) {
        const cfg = this.settings;
        if (cfg.hideOnGround && ac.onGround) return false;
        const alt = ac.altitude ?? ac.altBaro ?? ac.altGeom;
        if (alt != null) {
            if (alt < cfg.minAltitudeFt) return false;
            if (alt > cfg.maxAltitudeFt) return false;
        }
        return true;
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

        if (this.syncFromServerConfig && snap.skylight) {
            this.setSettings(snap.skylight);
        } else if (this.followServerRadius && snap.projector) {
            this.settings.radiusMiles = snap.projector.max_range_miles || 6;
            this.settings.rotationDeg = snap.projector.north_offset_deg || 0;
            this.settings.mirrorX = Boolean(snap.projector.mirror_x);
            this.settings.mirrorY = Boolean(snap.projector.mirror_y);
            this.settings.trailSeconds = snap.projector.trail_seconds ?? 45;
            this.settings.brightness = Math.min(1, snap.projector.brightness ?? 1.0);
        }

        const nowMs = performance.now();
        for (const ac of snap.aircraft || []) {
            if (!this._passesFilter(ac)) continue;
            const posAgeMs = Math.max(0, Math.min(15000, (Number(ac.pos_age) || 0) * 1000));
            const fixT = nowMs - posAgeMs;
            const m = (ac.east_m != null && ac.north_m != null)
                ? { east: ac.east_m, north: ac.north_m }
                : llToMeters(ac.lat, ac.lon, obs.lat || 37.6213, obs.lon || -122.379);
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
                    smoothPos: null,
                };
                this.tracks.set(ac.hex, tr);
            } else {
                tr.ac = {
                    ...tr.ac,
                    ...ac,
                    aircraft_type: ac.aircraft_type || tr.ac.aircraft_type,
                    category: ac.category || tr.ac.category,
                    registration: ac.registration || tr.ac.registration,
                    airline: ac.airline || tr.ac.airline,
                    origin_iata: ac.origin_iata || tr.ac.origin_iata,
                    origin_name: ac.origin_name || tr.ac.origin_name,
                    origin_lat: ac.origin_lat ?? tr.ac.origin_lat,
                    origin_lon: ac.origin_lon ?? tr.ac.origin_lon,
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
                        t: Math.max(fixT, last ? last.t + 50 : fixT),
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
            const maxEx = this.settings.maxExtrapolationSec ?? 5;
            const dt = Math.min((tt - lastS.t) / 1000, maxEx);
            const m = this.settings.interpolate !== false
                ? deadReckon(lastS.m, lastS.track, lastS.gs, dt)
                : lastS.m;
            const vr = tr.ac.vert_rate || 0;
            return { m, altFt: lastS.altFt + (vr / 60) * dt };
        }
        if (this.settings.interpolate === false) {
            for (let i = h.length - 1; i >= 0; i--) {
                if (h[i].t <= tt) return { m: h[i].m, altFt: h[i].altFt };
            }
            return { m: h[0].m, altFt: h[0].altFt };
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

    _groundToSkyAngles(m, altFt, fallbackAz = 0) {
        const groundM = Math.hypot(m.east, m.north);
        const h = Math.max(0, altFt) * FT_TO_M;
        const elev = groundM < 0.5 ? 89.5 : Math.atan2(h, groundM) * R2D;
        const az = groundM < 0.5 ? fallbackAz : norm360(Math.atan2(m.east, m.north) * R2D);
        const slantM = Math.hypot(groundM, h);
        return { az, elev, slantM };
    }

    _toPoint(sample, proj, hM, fallbackAz = 0) {
        if (this.settings.projectionMode === 'map') {
            return project(sample.m, proj);
        }
        const sky = this._groundToSkyAngles(sample.m, sample.altFt, fallbackAz);
        return projectSkyPoint(sky.az, sky.elev, proj, hM);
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

    _withLabelRotation(ax, ay, fn) {
        const deg = this.settings.labelRotationDeg || 0;
        if (!deg) {
            fn();
            return;
        }
        const ctx = this.ctx;
        ctx.save();
        ctx.translate(ax, ay);
        ctx.rotate(deg * DEG);
        ctx.translate(-ax, -ay);
        fn();
        ctx.restore();
    }

    draw(now) {
        if ((this.canvas.clientWidth || window.innerWidth) !== this.w || (this.canvas.clientHeight || window.innerHeight) !== this.h) {
            this.resize();
        }
        const ctx = this.ctx;
        const frameDt = this.prevFrame ? Math.min(0.1, (now - this.prevFrame) / 1000) : 0.016;
        this.prevFrame = now;
        this.lastFrameDt = frameDt;
        this.frameT = now / 1000;

        const cfg = this.settings;
        const pal = cfg.palette || DEFAULT_SKYLIGHT_CONFIG.palette;
        const b = Math.max(0.1, Math.min(1.0, cfg.brightness ?? 1.0));

        ctx.fillStyle = pal.bg || '#000000';
        ctx.fillRect(0, 0, this.w, this.h);

        const radiusMi = Math.max(0.5, cfg.radiusMiles || 6);
        const hM = radiusMi * MI_TO_M;
        const proj = {
            rotationDeg: cfg.rotationDeg || 0,
            mirrorX: Boolean(cfg.mirrorX),
            mirrorY: Boolean(cfg.mirrorY),
            pxPerM: pxPerMeter(this.w, this.h, radiusMi),
            screenW: this.w,
            screenH: this.h,
        };

        this.satPickables = [];
        this._drawSky(proj, hM, b);
        this._drawOverlays(proj, hM, radiusMi, b);

        const activeAirport = cfg.airport || this.latestSnap?.airport;
        if (cfg.showAirport && activeAirport && this.latestSnap?.observer) {
            this._drawAirport(activeAirport, this.latestSnap.observer, proj, hM, b);
        }

        if (cfg.planetariumMode) {
            this.lastPickables = [];
            this.lastAlpha.clear();
            return;
        }

        const tt = now - RENDER_DELAY_MS;
        const staleLimit = cfg.staleSec || 20;
        const visible = [];

        for (const [hex, tr] of this.tracks.entries()) {
            let stale = (now - tr.lastSeen) / 1000;
            if (this.sourceDownAt !== null) {
                const downFor = (now - this.sourceDownAt) / 1000;
                stale = Math.max(0, stale - downFor);
                if ((now - tr.lastSeen) / 1000 > Math.max(staleLimit, 90)) {
                    this.tracks.delete(hex);
                    continue;
                }
            }
            if (stale > staleLimit) {
                this.tracks.delete(hex);
                continue;
            }
            const keep = Math.max(cfg.trailSeconds, 6) * 1000 + 4000;
            while (tr.history.length > 2 && now - tr.history[0].t > keep) tr.history.shift();

            if (!this._passesFilter(tr.ac)) continue;

            const target = stale > staleLimit * 0.5 ? 0 : 1;
            tr.life += (target - tr.life) * Math.min(1, frameDt * 3.5);

            const rawSample = this._sampleAt(tr, tt);
            if (!rawSample) continue;

            // Optional position ease smoothing (0 = exact past-time sample, >0 = gentle low-pass)
            let sample = rawSample;
            const sm = cfg.smoothing || 0;
            if (sm > 0.01 && tr.smoothPos) {
                const k = 1 - Math.pow(sm, frameDt * 12);
                tr.smoothPos = {
                    east: tr.smoothPos.east + (rawSample.m.east - tr.smoothPos.east) * k,
                    north: tr.smoothPos.north + (rawSample.m.north - tr.smoothPos.north) * k,
                };
                sample = { m: tr.smoothPos, altFt: rawSample.altFt };
            } else {
                tr.smoothPos = { ...rawSample.m };
            }

            const rangeMi = Math.hypot(sample.m.east, sample.m.north) / MI_TO_M;
            if (rangeMi > radiusMi * 1.08) continue;

            const sky = cfg.projectionMode === 'sky'
                ? this._groundToSkyAngles(sample.m, sample.altFt, tr.ac.heading)
                : null;
            const p = this._toPoint(sample, proj, hM, tr.ac.heading);
            const headingRaw = this._screenHeading(tr, sample, proj, hM);
            const prevH = tr.headingSmooth ?? headingRaw;
            const arc = ((headingRaw - prevH + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
            const heading = prevH + arc * Math.min(1, frameDt * 6);
            tr.headingSmooth = heading;

            const edgeFade = (cfg.projectionMode === 'sky' && sky)
                ? clamp01(sky.elev / 6) * clamp01((radiusMi - rangeMi) / (radiusMi * 0.14))
                : clamp01((radiusMi - rangeMi) / (radiusMi * 0.14));
            const alpha = clamp01(edgeFade) * tr.life * b;
            if (alpha < 0.02) continue;

            const emergency = Boolean(cfg.highlightEmergency && tr.ac.squawk && EMERGENCY_SQUAWKS.has(String(tr.ac.squawk)));
            const baseColor = cfg.altitudeColor ? altRamp(sample.altFt) : hexToRgb(pal.glyph);
            const color = emergency ? hexToRgb(pal.warn) : baseColor;
            const sizeScale = (cfg.projectionMode === 'sky' && sky) ? skyGlyphScale(sky.slantM) : 1;

            visible.push({ tr, sample, sky, p, heading, rangeMi, alpha, color, emergency, sizeScale });
        }

        visible.sort((a, b2) => b2.rangeMi - a.rangeMi);

        this.lastAlpha.clear();
        for (const v of visible) this.lastAlpha.set(v.tr.ac.hex, v.alpha);

        this.lastPickables = visible.map((v) => ({
            id: v.tr.ac.hex,
            kind: 'aircraft',
            x: v.p.x,
            y: v.p.y,
            ac: v.tr.ac,
            altFt: v.sample.altFt,
        }));

        if (cfg.showDestArc) {
            for (const v of visible) this._drawDestArc(proj, hM, v);
        }
        for (const v of visible) this._drawTrail(proj, hM, v, tt);
        for (const v of visible) this._drawGlyph(v);

        const byNear = [...visible].reverse();
        this._drawLabels(byNear);

        if (cfg.theme === 'focus' && byNear.length) {
            this._drawDetailPanel(byNear[0]);
        }
    }

    _drawSky(proj, hM, b) {
        const cfg = this.settings;
        const want = cfg.showStars || cfg.showSun || cfg.showMoon || cfg.showPlanets || cfg.showSatellites;
        if (!want) return;

        const obs = this.latestSnap?.observer || { lat: 37.6213, lon: -122.379 };
        const latDeg = obs.lat ?? 37.6213;
        const lonDeg = obs.lon ?? -122.379;
        const offsetMin = cfg.skyTimeOffsetMin || 0;
        const skyDate = new Date(Date.now() + offsetMin * 60000);
        const calc = computeSunMoonAt(skyDate, latDeg, lonDeg);
        const astro = this.latestSnap?.astronomy;

        // Use exact server ephemeris when live (offset === 0), or smoothly scrubbed analytical ephemeris when offset != 0
        const lstDeg = (offsetMin === 0 && astro?.lst_deg != null) ? astro.lst_deg : calc.lstDeg;
        const ctx = this.ctx;
        const skyLabels = [];

        if (cfg.showStars) {
            const pts = new Map();
            const magLim = cfg.starMagLimit ?? 2.6;
            const labelLim = cfg.starLabelMagLimit ?? 0.3;
            for (const s of SKYLIGHT_STARS) {
                if (s.mag > magLim) continue;
                const { azDeg, elevDeg } = raDecToAzElev(s.ra, s.dec, lstDeg, latDeg);
                if (elevDeg < -2) continue;
                pts.set(s.id, { p: projectSkyPoint(azDeg, elevDeg, proj, hM), s, azDeg });
            }

            ctx.save();
            ctx.strokeStyle = `rgba(150,170,220,${0.14 * b})`;
            ctx.lineWidth = 1;
            const cMap = cfg.constellations || {};
            for (const c of SKYLIGHT_CONSTELLATIONS) {
                if (cMap[c.id] === false) continue;
                for (const [aId, bId] of c.segments) {
                    const pa = pts.get(aId);
                    const pb = pts.get(bId);
                    if (pa && pb) {
                        ctx.beginPath();
                        ctx.moveTo(pa.p.x, pa.p.y);
                        ctx.lineTo(pb.p.x, pb.p.y);
                        ctx.stroke();
                    }
                }
            }
            ctx.restore();

            for (const { p, s, azDeg } of pts.values()) {
                const size = Math.max(0.6, 2.6 - s.mag * 0.7);
                const tw = 0.78 + 0.22 * Math.sin(this.frameT * 3 + azDeg);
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
                if (s.mag < labelLim && s.name) {
                    skyLabels.push({ p, name: s.name, color: '#AEB6C6', size, alpha: 0.5 * b, priority: s.mag });
                }
            }
        }

        if (cfg.showMoon) {
            const mAlt = (offsetMin === 0 && astro?.moon_elevation_deg != null) ? astro.moon_elevation_deg : calc.moon.alt;
            const mAz = (offsetMin === 0 && astro?.moon_azimuth_deg != null) ? astro.moon_azimuth_deg : calc.moon.az;
            const mIllum = (offsetMin === 0 && astro?.moon_illumination != null) ? astro.moon_illumination : calc.moon.illum;
            const mWaning = (offsetMin === 0 && astro?.moon_waning != null) ? Boolean(astro.moon_waning) : calc.moon.waning;
            if (mAlt > -2) {
                this._drawMoon(projectSkyPoint(mAz, Math.max(0, mAlt), proj, hM), mIllum, mWaning, b);
            }
        }

        if (cfg.showSun) {
            const sAlt = (offsetMin === 0 && astro?.sun_elevation_deg != null) ? astro.sun_elevation_deg : calc.sun.alt;
            const sAz = (offsetMin === 0 && astro?.sun_azimuth_deg != null) ? astro.sun_azimuth_deg : calc.sun.az;
            if (sAlt > -2) {
                this._drawSun(projectSkyPoint(sAz, Math.max(0, sAlt), proj, hM), b);
            }
        }

        if (cfg.showPlanets && astro?.planets) {
            for (const pl of astro.planets) {
                let pAz = pl.az;
                let pElev = pl.elev;
                if (offsetMin !== 0 && pl.ra != null && pl.dec != null) {
                    const hor = raDecToAzElev(pl.ra, pl.dec, lstDeg, latDeg);
                    pAz = hor.azDeg;
                    pElev = hor.elevDeg;
                } else if (offsetMin !== 0 && astro.lst_deg != null) {
                    // Approximate planet sky rotation over +/-12h when only horizontal coords are present
                    pAz = norm360(pl.az + (offsetMin / 1440) * 360);
                }
                if (pElev < -1) continue;
                const p = projectSkyPoint(pAz, Math.max(0, pElev), proj, hM);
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
                skyLabels.push({ p, name: pl.name, color: `rgb(${col})`, size, alpha: 0.7 * b, priority: mag });
            }
        }

        if (cfg.showSatellites && this.tles.length) {
            for (const tle of this.tles) {
                const sat = propagateTleLookAngles(tle, skyDate, latDeg, lonDeg);
                if (!sat || sat.alt < 0) continue;
                const p = projectSkyPoint(sat.az, sat.alt, proj, hM);
                const isIss = sat.kind === 'iss';
                const satId = `sat:${sat.noradId || sat.name}`;
                const isActive = satId === this.hoveredId || satId === this.selectedId;

                this.satPickables.push({ id: satId, kind: 'satellite', x: p.x, y: p.y, sat });

                const baseSize = isIss ? 3 : 1.6;
                const size = baseSize * this._easedScale(satId, isActive);
                const dotColor = isActive ? '255,255,255' : (isIss ? '140,255,214' : '170,205,255');

                ctx.beginPath();
                ctx.arc(p.x, p.y, size, 0, Math.PI * 2);
                ctx.fillStyle = `rgba(${dotColor},${(isIss || isActive ? 0.95 : 0.65) * b})`;
                if (isIss || isActive) {
                    ctx.shadowColor = `rgba(${dotColor},${b})`;
                    ctx.shadowBlur = isActive ? 12 : 10;
                }
                ctx.fill();
                ctx.shadowBlur = 0;

                if (isIss || (cfg.satelliteLabels && sat.name)) {
                    skyLabels.push({
                        p,
                        name: isIss ? 'ISS' : sat.name,
                        color: isActive ? '#FFFFFF' : (isIss ? '#8CFFD6' : '#AEB6C6'),
                        size,
                        alpha: (isIss ? 0.9 : 0.6) * b,
                        priority: isIss ? -2 : 5,
                    });
                }
            }
        }

        if (skyLabels.length) this._placeSkyLabels(skyLabels);
    }

    _placeSkyLabels(entries) {
        const ctx = this.ctx;
        const placed = [];
        const sorted = [...entries].sort((a, b) => (a.priority ?? 2) - (b.priority ?? 2));
        const collides = (box) => placed.some((p) => (
            box.x - 3 < p.x + p.w && box.x + box.w + 3 > p.x && box.y - 3 < p.y + p.h && box.y + box.h + 3 > p.y
        ));

        ctx.font = '300 10px Inter, system-ui, -apple-system, sans-serif';
        for (const entry of sorted) {
            const w = ctx.measureText(entry.name).width + 4;
            const h = 12;
            const r = entry.size + SKY_LABEL_GAP;
            const d = r * Math.SQRT1_2;
            const candidates = [
                { x: entry.p.x + d + 4, y: entry.p.y - d, align: 'left' },
                { x: entry.p.x + d + 4, y: entry.p.y + d, align: 'left' },
                { x: entry.p.x - d - 4, y: entry.p.y - d, align: 'right' },
                { x: entry.p.x - d - 4, y: entry.p.y + d, align: 'right' },
            ];
            let chosen = candidates[0];
            for (const c of candidates) {
                const bx = c.align === 'right' ? c.x - w : c.x;
                const box = { x: bx, y: c.y - h / 2, w, h };
                if (box.x >= 6 && box.x + w <= this.w - 6 && box.y >= 6 && box.y + h <= this.h - 6 && !collides(box)) {
                    chosen = c;
                    placed.push(box);
                    break;
                }
            }
            this._withLabelRotation(chosen.x, chosen.y, () => {
                ctx.save();
                ctx.font = '300 10px Inter, system-ui, -apple-system, sans-serif';
                ctx.fillStyle = entry.color;
                ctx.globalAlpha = entry.alpha;
                ctx.textAlign = chosen.align;
                ctx.textBaseline = 'middle';
                try { ctx.letterSpacing = '1px'; } catch { /* noop */ }
                ctx.fillText(entry.name, chosen.x, chosen.y);
                try { ctx.letterSpacing = '0px'; } catch { /* noop */ }
                ctx.restore();
            });
        }
    }

    _drawSun(p, b) {
        const ctx = this.ctx;
        ctx.save();
        const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, 26);
        g.addColorStop(0, `rgba(255,210,120,${0.9 * b})`);
        g.addColorStop(0.4, `rgba(255,180,80,${0.4 * b})`);
        g.addColorStop(1, 'rgba(255,170,70,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 26, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = `rgba(255,224,150,${b})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 8, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
    }

    _drawMoon(p, illum, waning, b) {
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
        if (illum >= 0.015) {
            ctx.translate(p.x, p.y);
            ctx.scale(waning ? -1 : 1, 1);
            const rx = r * (1 - 2 * illum);
            ctx.beginPath();
            ctx.arc(0, 0, r, -Math.PI / 2, Math.PI / 2, false);
            ctx.ellipse(0, 0, Math.abs(rx), r, 0, Math.PI / 2, -Math.PI / 2, rx > 0);
            ctx.closePath();
            ctx.fillStyle = `rgba(232,238,250,${b})`;
            ctx.fill();
        }
        ctx.restore();
    }

    _drawOverlays(proj, hM, radiusMi, b) {
        const ctx = this.ctx;
        const cfg = this.settings;
        const pal = cfg.palette || DEFAULT_SKYLIGHT_CONFIG.palette;
        const gridRgb = hexToRgb(pal.grid);
        const textRgb = hexToRgb(pal.text);
        const cx = this.w / 2;
        const cy = this.h / 2;
        const skyMode = cfg.projectionMode === 'sky';

        if (cfg.rangeRings) {
            ctx.save();
            if (skyMode) {
                for (const elev of [15, 30, 45, 60, 75]) {
                    const r = (1 - elev / 90) * hM * proj.pxPerM;
                    ctx.beginPath();
                    ctx.arc(cx, cy, r, 0, Math.PI * 2);
                    ctx.strokeStyle = rgba(gridRgb, (0.22 + elev / 300) * b);
                    ctx.lineWidth = 1;
                    ctx.setLineDash(elev === 45 ? [] : [2, 8]);
                    ctx.stroke();
                }
                ctx.setLineDash([]);
                ctx.font = '300 9px "JetBrains Mono", ui-monospace, monospace';
                ctx.fillStyle = rgba(textRgb, 0.22 * b);
                ctx.textAlign = 'left';
                ctx.textBaseline = 'middle';
                for (const elev of [30, 60]) {
                    const r = (1 - elev / 90) * hM * proj.pxPerM;
                    ctx.fillText(`${elev}°`, cx + r + 4, cy);
                }
            } else {
                const maxUnits = convertDistance(radiusMi, cfg.distanceUnit);
                const unitM = cfg.distanceUnit === 'km' ? KM_TO_M : MI_TO_M;
                const stepU = maxUnits <= 12 ? 1 : (maxUnits <= 25 ? 2 : (maxUnits <= 50 ? 5 : 10));
                for (let step = stepU; step <= Math.floor(maxUnits); step += stepU) {
                    const r = step * unitM * proj.pxPerM;
                    ctx.beginPath();
                    ctx.arc(cx, cy, r, 0, Math.PI * 2);
                    ctx.strokeStyle = rgba(gridRgb, 0.5 * b);
                    ctx.lineWidth = 1;
                    ctx.setLineDash([2, 7]);
                    ctx.stroke();
                }
                ctx.setLineDash([]);
            }
            ctx.beginPath();
            ctx.arc(cx, cy, 2, 0, Math.PI * 2);
            ctx.fillStyle = rgba(gridRgb, 0.7 * b);
            ctx.fill();
            ctx.restore();
        }

        if (cfg.compass) {
            ctx.save();
            ctx.font = '300 12px Inter, system-ui, -apple-system, sans-serif';
            ctx.fillStyle = rgba(textRgb, 0.32 * b);
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            try { ctx.letterSpacing = '3px'; } catch { /* noop */ }
            const edgeProj = { ...proj, pxPerM: ((Math.min(this.w, this.h) / 2) * 0.965) / 1e6 };
            for (const [label, deg] of [['N', 0], ['E', 90], ['S', 180], ['W', 270]]) {
                const p = skyMode
                    ? projectSkyPoint(deg, 1.5, proj, hM)
                    : project({ east: Math.sin(deg * DEG) * 1e6, north: Math.cos(deg * DEG) * 1e6 }, edgeProj);
                this._withLabelRotation(p.x, p.y, () => ctx.fillText(label, p.x, p.y));
            }
            try { ctx.letterSpacing = '0px'; } catch { /* noop */ }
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
            this._withLabelRotation(cx, cy, () => {
                ctx.save();
                ctx.font = '300 13px Inter, system-ui, -apple-system, sans-serif';
                ctx.fillStyle = rgba(rwyRgb, 0.5 * b);
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                try { ctx.letterSpacing = '4px'; } catch { /* noop */ }
                ctx.fillText(ap.name, cx, cy);
                try { ctx.letterSpacing = '0px'; } catch { /* noop */ }
                ctx.restore();
            });
        }
    }

    _drawDestArc(proj, hM, v) {
        const destAz = v.tr.ac.dest_bearing;
        if (destAz == null) return;
        const ctx = this.ctx;
        const pts = [v.p];

        if (this.settings.projectionMode === 'sky' && v.sky) {
            const steps = 10;
            for (let i = 1; i <= steps; i++) {
                const f = i / steps;
                const az = lerpAzimuth(v.sky.az, destAz, f);
                const elev = v.sky.elev * (1 - f * f);
                pts.push(projectSkyPoint(az, elev, proj, hM));
            }
        } else {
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
            for (let i = 1; i <= steps; i++) {
                const f = i / steps;
                pts.push({ x: v.p.x + (dx / len) * L * f, y: v.p.y + (dy / len) * L * f });
            }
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

        const isActive = v.tr.ac.hex === this.hoveredId || v.tr.ac.hex === this.selectedId;
        const trailColor = isActive ? [255, 255, 255] : v.color;

        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        for (let i = 1; i < pts.length; i++) {
            const a = pts[i - 1];
            const b = pts[i];
            const f = 1 - b.age;
            ctx.strokeStyle = rgba(trailColor, 0.55 * f * v.alpha);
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
        const hex = v.tr.ac.hex;
        const isActive = hex === this.hoveredId || hex === this.selectedId;
        const hoverMul = this._easedScale(hex, isActive);
        const kind = v.tr.family;
        const s = this.settings.glyphSizePx * (GLYPH_SCALE[kind] || 1.0) * (v.sizeScale || 1) * hoverMul;
        const color = (!v.emergency && isActive) ? [255, 255, 255] : v.color;
        const alpha = v.alpha;
        const t = this.frameT;
        const seed = hexSeed(hex);

        ctx.save();
        ctx.translate(v.p.x, v.p.y);
        ctx.rotate(v.heading + Math.PI / 2);

        const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, s * 1.7);
        halo.addColorStop(0, rgba(color, (isActive ? 0.28 : 0.16) * alpha));
        halo.addColorStop(1, rgba(color, 0));
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(0, 0, s * 1.7, 0, Math.PI * 2);
        ctx.fill();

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

    _drawLabels(nearestFirst) {
        const ctx = this.ctx;
        const cfg = this.settings;
        const pal = cfg.palette || DEFAULT_SKYLIGHT_CONFIG.palette;
        const textRgb = hexToRgb(pal.text);
        const bgRgb = hexToRgb(pal.bg);
        const placed = [];
        const density = cfg.labelDensity || 'all';
        const limit = density === 'all'
            ? nearestFirst.length
            : (density === 'nearestN' ? (cfg.nearestN || 5) : 1);
        const lh = 16;

        const collides = (b) => placed.some((p) => (
            b.x - 3 < p.x + p.w && b.x + b.w + 3 > p.x && b.y - 3 < p.y + p.h && b.y + b.h + 3 > p.y
        ));
        const onScreen = (b) => b.x >= 6 && b.x + b.w <= this.w - 6 && b.y >= 6 && b.y + b.h <= this.h - 6;

        for (let i = 0; i < Math.min(limit, nearestFirst.length); i++) {
            const v = nearestFirst[i];
            const prom = 1 - i / Math.max(1, nearestFirst.length);
            const a = v.alpha * (0.7 + 0.3 * prom);
            if (a < 0.04) continue;

            const lines = buildLabelLines(cfg, v.tr.ac, v.sample.altFt);
            if (!lines.length) continue;

            let w = 0;
            for (const ln of lines) {
                ctx.font = ln.kind === 'title'
                    ? '500 14px Inter, system-ui, -apple-system, sans-serif'
                    : '400 11px Inter, system-ui, -apple-system, sans-serif';
                w = Math.max(w, ctx.measureText(ln.text).width + (ln.kind === 'title' ? 14 : 4));
            }
            const h = lines.length * lh + 4;
            const gap = cfg.glyphSizePx * 0.7 + 9;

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

            this._withLabelRotation(v.p.x, v.p.y, () => {
                ctx.save();
                ctx.strokeStyle = rgba(textRgb, 0.24 * a);
                ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.moveTo(v.p.x, v.p.y);
                ctx.lineTo(anchorX, anchorY);
                ctx.stroke();

                ctx.textAlign = 'left';
                ctx.textBaseline = 'top';
                ctx.shadowColor = 'rgba(0,0,0,0.9)';
                ctx.shadowBlur = 6;
                ctx.strokeStyle = rgba(bgRgb, a);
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
                        ctx.fillStyle = rgba(textRgb, 0.82 * a);
                        try { ctx.letterSpacing = '0.5px'; } catch { /* noop */ }
                    }
                    if (lastKind) y += lastKind === 'title' ? lh + 2 : lh;
                    ctx.strokeText(ln.text, box.x, y);
                    ctx.fillText(ln.text, box.x, y);
                    lastKind = ln.kind;
                }
                try { ctx.letterSpacing = '0px'; } catch { /* noop */ }
                ctx.restore();
            });
        }
    }

    _drawDetailPanel(v) {
        const ctx = this.ctx;
        const cfg = this.settings;
        const pal = cfg.palette || DEFAULT_SKYLIGHT_CONFIG.palette;
        const textRgb = hexToRgb(pal.text);
        const bgRgb = hexToRgb(pal.bg);
        const ac = v.tr.ac;
        const x = 40;
        const y = this.h - 120;

        this._withLabelRotation(x, y, () => {
            ctx.save();
            ctx.shadowColor = 'rgba(0,0,0,0.9)';
            ctx.shadowBlur = 10;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'alphabetic';
            ctx.strokeStyle = rgba(bgRgb, v.alpha);
            ctx.lineWidth = 3;
            ctx.lineJoin = 'round';
            try { ctx.letterSpacing = '2px'; } catch { /* noop */ }

            const flightText = ac.callsign || (ac.hex || '').toUpperCase();
            ctx.font = '300 34px Inter, system-ui, -apple-system, sans-serif';
            ctx.fillStyle = rgba([245, 247, 255], v.alpha);
            ctx.strokeText(flightText, x, y);
            ctx.fillText(flightText, x, y);

            try { ctx.letterSpacing = '0.5px'; } catch { /* noop */ }
            ctx.font = '400 15px Inter, system-ui, -apple-system, sans-serif';
            ctx.fillStyle = rgba(textRgb, 0.85 * v.alpha);

            const airline = inferAirlineName(ac.callsign, ac.airline);
            const typeName = formatAircraftType(ac.aircraft_type) || ac.aircraft_type;
            const route = (ac.origin_iata && ac.dest_iata) ? `${ac.origin_iata} → ${ac.dest_iata}` : null;
            const bits = [
                airline,
                typeName,
                formatAltitude(v.sample.altFt, cfg.altitudeUnit),
                ac.speed != null ? formatSpeed(ac.speed, cfg.speedUnit) : null,
                route,
            ].filter(Boolean);
            const detailText = bits.join('    ·    ');
            ctx.strokeText(detailText, x, y + 26);
            ctx.fillText(detailText, x, y + 26);

            try { ctx.letterSpacing = '0px'; } catch { /* noop */ }
            ctx.restore();
        });
    }
}
