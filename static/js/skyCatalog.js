/**
 * Distortion-free Azimuthal Equidistant Sky-Dome & Top-Down Map projection,
 * plus J2000 bright star catalog & constellation asterisms.
 */

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const MI_TO_M = 1609.344;

/**
 * Convert local tangent-plane meters (east_m, north_m, up_m) into sky angles.
 */
export function enuToSkyAngles(eastM, northM, upM, fallbackAzDeg = 0) {
    const horizM = Math.hypot(eastM, northM);
    const h = Math.max(10, upM);
    let elevDeg;
    let azDeg;
    if (horizM < 1.0) {
        elevDeg = 89.8;
        azDeg = fallbackAzDeg;
    } else {
        elevDeg = Math.atan2(h, horizM) * RAD_TO_DEG;
        azDeg = ((Math.atan2(eastM, northM) * RAD_TO_DEG) % 360 + 360) % 360;
    }
    const slantM = Math.hypot(horizM, h);
    return { azDeg, elevDeg, horizM, slantM };
}

/**
 * Project a celestial/sky direction (azimuthDeg clockwise from North, elevationDeg 0..90)
 * onto the ceiling canvas using an Azimuthal Equidistant hemisphere mapping:
 *   center = zenith (90 deg), outer horizonRadiusPx = horizonEdgeElevDeg (e.g. 0 deg).
 * Zero rectilinear wide-angle corner distortion!
 */
export function projectSkyAzElev(azDeg, elevDeg, opts) {
    const {
        cx,
        cy,
        fieldRadiusPx,
        northOffsetDeg = 0,
        mirrorX = false,
        mirrorY = false,
        fovDeg = 96,
    } = opts;

    // fovDeg controls how much of the hemisphere fills fieldRadiusPx (96 deg -> ~full dome down to horizon;
    // smaller FOV zooms into the overhead zenith cone cleanly without lens warp!)
    const maxZenithAngle = Math.max(25, Math.min(92, fovDeg * 0.92));
    const zenithAngle = Math.max(0, 90 - elevDeg);
    const r = (zenithAngle / maxZenithAngle) * fieldRadiusPx;

    const theta = (azDeg - northOffsetDeg) * DEG_TO_RAD;
    let dx = Math.sin(theta) * r;
    let dy = -Math.cos(theta) * r; // North = up (-Y on canvas) when northOffsetDeg == 0

    if (mirrorX) dx = -dx;
    if (mirrorY) dy = -dy;

    return { x: cx + dx, y: cy + dy, rFrac: zenithAngle / maxZenithAngle };
}

/**
 * Project local ground meters (eastM, northM) in top-down Map mode.
 */
export function projectMapMeters(eastM, northM, opts) {
    const {
        cx,
        cy,
        fieldRadiusPx,
        maxRangeMiles = 25,
        northOffsetDeg = 0,
        mirrorX = false,
        mirrorY = false,
    } = opts;

    const pxPerM = fieldRadiusPx / Math.max(1000, maxRangeMiles * MI_TO_M);
    const rot = -northOffsetDeg * DEG_TO_RAD;
    const cosR = Math.cos(rot);
    const sinR = Math.sin(rot);
    let x = (eastM * cosR - northM * sinR) * pxPerM;
    let y = -(eastM * sinR + northM * cosR) * pxPerM;
    if (mirrorX) x = -x;
    if (mirrorY) y = -y;
    return { x: cx + x, y: cy + y, rFrac: Math.hypot(x, y) / Math.max(1, fieldRadiusPx) };
}

/**
 * Project an aircraft 3D ENU sample in either 'sky' (look-up dome) or 'map' (top-down) mode,
 * and compute its exact on-screen tangent heading angle (radians, 0 = +X right, -PI/2 = up)
 * so the nose ALWAYS aligns seamlessly with its projected flight path without crabbing!
 */
export function projectAircraftSample(eastM, northM, upM, headingDeg, mode, opts) {
    const sky = enuToSkyAngles(eastM, northM, upM, headingDeg);
    const pt = mode === 'map'
        ? projectMapMeters(eastM, northM, opts)
        : projectSkyAzElev(sky.azDeg, sky.elevDeg, opts);

    // Step 150m forward along true ground heading to measure exact projected screen tangent angle
    const hRad = headingDeg * DEG_TO_RAD;
    const aheadEast = eastM + Math.sin(hRad) * 150;
    const aheadNorth = northM + Math.cos(hRad) * 150;
    const aheadPt = mode === 'map'
        ? projectMapMeters(aheadEast, aheadNorth, opts)
        : (() => {
            const s2 = enuToSkyAngles(aheadEast, aheadNorth, upM, headingDeg);
            return projectSkyAzElev(s2.azDeg, s2.elevDeg, opts);
        })();

    const screenAngleRad = Math.atan2(aheadPt.y - pt.y, aheadPt.x - pt.x);
    return { x: pt.x, y: pt.y, rFrac: pt.rFrac, screenAngleRad, sky };
}

/**
 * Natural, bounded slant-range size multiplier: low/close aircraft read ~35% larger
 * than high distant aircraft without ever blowing up or distorting!
 */
export function computeSlantScale(slantM, refSlantM = 5200) {
    return Math.max(0.70, Math.min(1.42, Math.pow(refSlantM / Math.max(slantM, 650), 0.34)));
}

/**
 * Convert J2000 Right Ascension & Declination (deg) to local (azDeg, elevDeg)
 * using observer latitude and Local Mean Sidereal Time (lstDeg).
 */
export function raDecToAzElev(raDeg, decDeg, lstDeg, latDeg) {
    const ha = (lstDeg - raDeg) * DEG_TO_RAD;
    const dec = decDeg * DEG_TO_RAD;
    const lat = latDeg * DEG_TO_RAD;

    const sinAlt = Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(ha);
    const elev = Math.asin(Math.max(-1, Math.min(1, sinAlt)));
    const cosAz = (Math.sin(dec) - Math.sin(lat) * sinAlt) / Math.max(1e-6, Math.cos(lat) * Math.cos(elev));
    let az = Math.acos(Math.max(-1, Math.min(1, cosAz)));
    if (Math.sin(ha) > 0) az = Math.PI * 2 - az;

    return { azDeg: az * RAD_TO_DEG, elevDeg: elev * RAD_TO_DEG };
}

// Navigation & bright J2000 stars (RA deg, Dec deg, visual magnitude, spectral tint)
export const BRIGHT_STARS = [
    { id: 'sirius', name: 'Sirius', ra: 101.29, dec: -16.72, mag: -1.46, col: '215,230,255' },
    { id: 'canopus', name: 'Canopus', ra: 95.99, dec: -52.70, mag: -0.74, col: '245,244,235' },
    { id: 'arcturus', name: 'Arcturus', ra: 213.92, dec: 19.18, mag: -0.05, col: '255,212,168' },
    { id: 'vega', name: 'Vega', ra: 279.23, dec: 38.78, mag: 0.03, col: '212,228,255' },
    { id: 'capella', name: 'Capella', ra: 79.17, dec: 46.00, mag: 0.08, col: '255,238,198' },
    { id: 'rigel', name: 'Rigel', ra: 78.63, dec: -8.20, mag: 0.13, col: '202,222,255' },
    { id: 'procyon', name: 'Procyon', ra: 114.83, dec: 5.23, mag: 0.34, col: '248,244,230' },
    { id: 'betelgeuse', name: 'Betelgeuse', ra: 88.79, dec: 7.41, mag: 0.42, col: '255,186,138' },
    { id: 'altair', name: 'Altair', ra: 297.70, dec: 8.87, mag: 0.77, col: '235,242,255' },
    { id: 'aldebaran', name: 'Aldebaran', ra: 68.98, dec: 16.51, mag: 0.85, col: '255,196,146' },
    { id: 'spica', name: 'Spica', ra: 201.30, dec: -11.16, mag: 1.04, col: '204,224,255' },
    { id: 'antares', name: 'Antares', ra: 247.35, dec: -26.43, mag: 1.09, col: '255,176,132' },
    { id: 'pollux', name: 'Pollux', ra: 116.33, dec: 28.03, mag: 1.14, col: '255,222,180' },
    { id: 'fomalhaut', name: 'Fomalhaut', ra: 344.41, dec: -29.62, mag: 1.16, col: '232,240,255' },
    { id: 'deneb', name: 'Deneb', ra: 310.36, dec: 45.28, mag: 1.25, col: '220,235,255' },
    { id: 'regulus', name: 'Regulus', ra: 152.09, dec: 11.97, mag: 1.35, col: '216,232,255' },
    { id: 'castor', name: 'Castor', ra: 113.65, dec: 31.89, mag: 1.57, col: '235,242,255' },
    { id: 'bellatrix', name: '', ra: 81.28, dec: 6.35, mag: 1.64, col: '208,226,255' },
    { id: 'elnath', name: '', ra: 81.57, dec: 28.61, mag: 1.65, col: '215,230,255' },
    { id: 'alnilam', name: '', ra: 84.05, dec: -1.20, mag: 1.69, col: '208,228,255' },
    { id: 'alnitak', name: '', ra: 85.19, dec: -1.94, mag: 1.74, col: '208,228,255' },
    { id: 'alioth', name: '', ra: 193.51, dec: 55.96, mag: 1.77, col: '236,242,255' },
    { id: 'dubhe', name: 'Dubhe', ra: 165.93, dec: 61.75, mag: 1.79, col: '255,224,182' },
    { id: 'alkaid', name: '', ra: 206.88, dec: 49.31, mag: 1.86, col: '210,228,255' },
    { id: 'polaris', name: 'Polaris', ra: 37.95, dec: 89.26, mag: 1.98, col: '248,242,220' },
    { id: 'mizar', name: '', ra: 200.98, dec: 54.93, mag: 2.04, col: '236,242,255' },
    { id: 'saiph', name: '', ra: 86.94, dec: -9.67, mag: 2.06, col: '210,228,255' },
    { id: 'mintaka', name: '', ra: 83.00, dec: -0.30, mag: 2.23, col: '210,228,255' },
    { id: 'merak', name: '', ra: 165.46, dec: 56.38, mag: 2.37, col: '236,242,255' },
    { id: 'phecda', name: '', ra: 178.46, dec: 53.70, mag: 2.44, col: '236,242,255' },
    { id: 'megrez', name: '', ra: 183.86, dec: 57.03, mag: 3.31, col: '236,242,255' },
    { id: 'schedar', name: '', ra: 10.13, dec: 56.54, mag: 2.24, col: '255,218,176' },
    { id: 'caph', name: '', ra: 2.29, dec: 59.15, mag: 2.28, col: '245,242,230' },
    { id: 'gammacas', name: '', ra: 14.18, dec: 60.72, mag: 2.47, col: '208,228,255' },
    { id: 'ruchbah', name: '', ra: 21.45, dec: 60.24, mag: 2.68, col: '236,242,255' },
    { id: 'segin', name: '', ra: 28.60, dec: 63.67, mag: 3.35, col: '214,230,255' },
    { id: 'sadr', name: '', ra: 305.56, dec: 40.26, mag: 2.23, col: '248,240,218' },
    { id: 'albireo', name: '', ra: 292.68, dec: 27.96, mag: 3.05, col: '255,222,175' },
    { id: 'gienah', name: '', ra: 311.55, dec: 33.97, mag: 2.48, col: '255,220,178' },
    { id: 'delta_cyg', name: '', ra: 296.24, dec: 45.13, mag: 2.87, col: '225,236,255' },
    { id: 'algieba', name: '', ra: 154.99, dec: 19.84, mag: 2.01, col: '255,218,172' },
    { id: 'denebola', name: '', ra: 177.26, dec: 14.57, mag: 2.14, col: '234,240,255' },
    { id: 'zosma', name: '', ra: 168.53, dec: 20.52, mag: 2.56, col: '236,242,255' },
];

export const CONSTELLATION_LINES = [
    // Orion
    ['betelgeuse', 'bellatrix'], ['betelgeuse', 'alnitak'], ['bellatrix', 'mintaka'],
    ['alnitak', 'alnilam'], ['alnilam', 'mintaka'],
    ['alnitak', 'saiph'], ['mintaka', 'rigel'], ['saiph', 'rigel'],
    // Big Dipper (Ursa Major)
    ['dubhe', 'merak'], ['merak', 'phecda'], ['phecda', 'megrez'],
    ['megrez', 'dubhe'], ['megrez', 'alioth'], ['alioth', 'mizar'], ['mizar', 'alkaid'],
    // Cassiopeia
    ['segin', 'ruchbah'], ['ruchbah', 'gammacas'], ['gammacas', 'schedar'], ['schedar', 'caph'],
    // Cygnus (Northern Cross)
    ['deneb', 'sadr'], ['sadr', 'albireo'], ['delta_cyg', 'sadr'], ['sadr', 'gienah'],
    // Leo triangle/sickle link
    ['regulus', 'algieba'], ['algieba', 'zosma'], ['zosma', 'denebola'], ['denebola', 'regulus'],
    // Gemini twins
    ['castor', 'pollux'],
];
