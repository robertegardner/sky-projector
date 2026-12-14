import * as THREE from '../vendor/three.module.min.js';
import { getLiveryMaterials, resolveLiveryKey } from './liveries.js';

const HELI_SET = new Set([
    'EC20', 'EC25', 'EC30', 'EC35', 'EC45', 'EC55', 'EC75', 'AS50', 'AS55', 'AS65', 'AS32',
    'H125', 'H130', 'H135', 'H145', 'H160', 'H175', 'H215', 'H225', 'A109', 'A119', 'A139',
    'AW139', 'A169', 'A189', 'B06', 'B06T', 'B206', 'B212', 'B214', 'B222', 'B407', 'B412',
    'B427', 'B429', 'B430', 'B505', 'S61', 'S64', 'S76', 'S92', 'H60', 'UH60', 'H47', 'H64',
    'H500', 'MD52', 'MD60', 'R22', 'R44', 'R66', 'EXEC', 'EXPL', 'GAZL', 'LYNX', 'NH90',
    'PUMA', 'UH1', 'B105',
]);

const HEAVY4_SET = new Set([
    'B741', 'B742', 'B743', 'B744', 'B748', 'B74S', 'B74R', 'B74D', 'B747',
    'A388', 'A380', 'A342', 'A343', 'A345', 'A346', 'A340',
    'C17', 'C5', 'C5M', 'A124', 'A225', 'IL76', 'IL96', 'B52', 'KC135', 'K35R',
    'E3CF', 'E3TF', 'B703',
]);

const WIDEBODY_SET = new Set([
    'A306', 'A30B', 'A310', 'A332', 'A333', 'A337', 'A338', 'A339', 'A330',
    'A359', 'A35K', 'A350', 'B762', 'B763', 'B764', 'B767',
    'B772', 'B77L', 'B773', 'B77W', 'B778', 'B779', 'B777',
    'B788', 'B789', 'B78X', 'B787', 'KC46', 'MD11', 'DC10', 'L101', 'IL86',
]);

const BIZJET_REAR_SET = new Set([
    'CRJ1', 'CRJ2', 'CRJ7', 'CRJ9', 'CRJX', 'CRJ',
    'E135', 'E140', 'E145', 'E35L', 'E50P', 'E55P', 'E545', 'E550',
    'MD80', 'MD81', 'MD82', 'MD83', 'MD87', 'MD88', 'MD90', 'B712', 'DC91', 'DC93', 'DC95', 'F70', 'F100',
    'C25A', 'C25B', 'C25C', 'C25M', 'C500', 'C501', 'C510', 'C525', 'C550', 'C55B',
    'C560', 'C56X', 'C650', 'C680', 'C68A', 'C700', 'C750',
    'CL30', 'CL35', 'CL60', 'CL64', 'CL65', 'BD10', 'BD70',
    'GLEX', 'GL5T', 'GL6T', 'GL7T', 'GA5C', 'GA6C', 'GA7C', 'G150', 'G200', 'G280',
    'GLF2', 'GLF3', 'GLF4', 'GLF5', 'GLF6', 'G450', 'G550', 'G650',
    'LJ23', 'LJ24', 'LJ25', 'LJ31', 'LJ35', 'LJ40', 'LJ45', 'LJ55', 'LJ60', 'LJ70', 'LJ75',
    'FA10', 'FA20', 'FA50', 'F900', 'F2TH', 'FA6X', 'FA7X', 'FA8X',
    'H25A', 'H25B', 'H25C', 'HA4T', 'HDJT', 'PRM1', 'GALX', 'ASTR', 'SBR1', 'PC24', 'EA50', 'SF50',
]);

const TWIN_PROP_SET = new Set([
    'DH8A', 'DH8B', 'DH8C', 'DH8D', 'Q400', 'AT43', 'AT44', 'AT45', 'AT46',
    'AT72', 'AT73', 'AT75', 'AT76', 'SF34', 'SB20', 'SW3', 'SW4', 'E110', 'E120',
    'C212', 'CN35', 'C295', 'C408', 'B190', 'BE20', 'BE30', 'B300', 'B350', 'BE9L', 'BE99',
    'JS31', 'JS32', 'JS41', 'D228', 'D328', 'F50', 'F27', 'ATP',
    'C441', 'C425', 'C421', 'C414', 'C402', 'C340', 'C310',
    'BE55', 'BE58', 'BE76', 'PA30', 'PA31', 'PA34', 'PA44', 'DA42', 'DA62',
    'DHC6', 'DHC7', 'C130', 'C30J', 'P3', 'AN12', 'AN26', 'AN32', 'SH36', 'CVLT', 'SAAB', 'MU2', 'P180',
]);

const SINGLE_PROP_SET = new Set([
    'C150', 'C152', 'C162', 'C170', 'C172', 'C72R', 'C175', 'C177', 'C180', 'C182', 'C185',
    'C188', 'C206', 'C207', 'C208', 'C210', 'C337', 'SR20', 'SR22', 'S22T',
    'PA18', 'PA24', 'PA28', 'P28A', 'P28B', 'P28R', 'P28T', 'PA32', 'P32R', 'PA38', 'PA46', 'P46T', 'M600',
    'DA20', 'DA40', 'BE33', 'BE35', 'BE36', 'BE19', 'BE23', 'BE24', 'M20P', 'M20T',
    'PC12', 'PC6', 'TBM7', 'TBM8', 'TBM9', 'TBM0', 'KODI',
    'AA1', 'AA5', 'GLAS', 'COL3', 'COL4', 'RV3', 'RV4', 'RV6', 'RV7', 'RV8', 'RV9', 'RV10', 'RV12', 'RV14',
    'GA8', 'G115', 'BL8', 'CH7', 'C140', 'J3', 'CITB',
]);

const GLIDER_SET = new Set([
    'GLID', 'DISC', 'DUOD', 'VENT', 'NIMB', 'NIM3', 'NIM4', 'JANS', 'ARCE',
    'DG40', 'DG80', 'DG1T', 'DG30', 'DG50', 'LS3', 'LS4', 'LS6', 'LS7', 'LS8',
    'STD3', 'G103', 'G102', 'G104', 'PW5', 'PW6', 'L13', 'L23', 'L33',
    'AS33', 'ASW', 'ASG', 'ASK', 'VENS', 'MOSQ', 'DIMO',
]);

/**
 * Deterministic ICAO type + ADS-B emitter category classifier (ported from cpaczek/skylight).
 * Never uses fluctuating live speed/altitude thresholds so aircraft glyphs NEVER flicker mid-flight!
 */
export function classifyAirframe(typeCode = '', _altitudeFt = 20000, _speedKt = 350, category = '') {
    const raw = (typeCode || '').toUpperCase().trim();
    const cat = (category || '').toUpperCase().trim();
    // Normalize free-text HexDB descriptions if present (e.g. "ERJ 170-200 LR", "EJ75", "EMBRAER 175")
    const t = raw.replace(/[\s-]+/g, '');

    if (cat === 'A7' || HELI_SET.has(raw) || HELI_SET.has(t)) return 'heli';
    if (cat === 'B1' || cat === 'B2' || GLIDER_SET.has(raw) || GLIDER_SET.has(t)) return 'glider';
    if (HEAVY4_SET.has(raw) || HEAVY4_SET.has(t) || /^(B74[0-9A-Z]|A38[0-9]|A34[0-9])/.test(t)) return 'heavy4';
    if (WIDEBODY_SET.has(raw) || WIDEBODY_SET.has(t) || /^(B77|B78|B76|A35|A33)/.test(t)) return 'widebody';

    // Explicit Embraer E-Jet family (E170, E175 / E75L / E75S / EJ75, E190, E195, E290, E295) -> underwing narrowbody jet!
    if (/^(E170|E175|EJ75|E75L|E75S|E75|E190|E195|EJ90|EJ95|E290|E295|ERJ17|ERJ19|EMBRAER17|EMBRAER19)/.test(t)) {
        return 'narrowbody';
    }
    if (/^(B73|B37M|B38M|B39M|B3XM|B75|A318|A319|A320|A321|A19N|A20N|A21N|BCS|A220|A221|A223|SU95|C919|P8)/.test(t)) {
        return 'narrowbody';
    }

    if (BIZJET_REAR_SET.has(raw) || BIZJET_REAR_SET.has(t) || /^(CRJ|ERJ13|ERJ14|C25[A-Z]|C5[0-6]|C68|CL3|CL6|GLF|LJ[2-8]|FA[1-8])/.test(t)) {
        return 'bizjet';
    }
    if (TWIN_PROP_SET.has(raw) || TWIN_PROP_SET.has(t) || /^(DH8|AT4|AT7|KINGAIR)/.test(t)) {
        return 'turboprop';
    }
    if (SINGLE_PROP_SET.has(raw) || SINGLE_PROP_SET.has(t) || /^(C172|C182|C152|C206|C208|PA28|SR22|PC12|TBM)/.test(t)) {
        return 'prop';
    }

    // Emitter category fallbacks when ICAO type code is absent
    if (cat === 'A5') return 'widebody';
    if (cat === 'A1') return 'prop';
    if (cat === 'A2') return 'bizjet';
    return 'narrowbody';
}

// Shared razor-sharp pinpoint optical glow texture for realistic distant aviation strobes & beacons
let _glowTex = null;
function getGlowTexture() {
    if (_glowTex) return _glowTex;
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(64, 64, 0.5, 64, 64, 62);
    g.addColorStop(0.0, 'rgba(255,255,255,1.0)');
    g.addColorStop(0.09, 'rgba(255,255,255,0.92)');
    g.addColorStop(0.24, 'rgba(255,255,255,0.28)');
    g.addColorStop(0.55, 'rgba(255,255,255,0.06)');
    g.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    _glowTex = new THREE.CanvasTexture(c);
    return _glowTex;
}

// Shared blurred spinning propeller / rotor disc texture
let _propDiscTex = null;
function getPropDiscTexture() {
    if (_propDiscTex) return _propDiscTex;
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 60);
    g.addColorStop(0.0, 'rgba(30,41,59,0.85)');
    g.addColorStop(0.2, 'rgba(200,210,225,0.22)');
    g.addColorStop(0.85, 'rgba(220,230,242,0.16)');
    g.addColorStop(0.95, 'rgba(255,255,255,0.45)');
    g.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    _propDiscTex = new THREE.CanvasTexture(c);
    return _propDiscTex;
}

function makeLightSprite(colorHex, size) {
    const mat = new THREE.SpriteMaterial({
        map: getGlowTexture(),
        color: new THREE.Color(colorHex),
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
    });
    const sprite = new THREE.Sprite(mat);
    sprite.scale.set(size, size, 1);
    return sprite;
}

/**
 * Build a lathe-sculpted realistic fuselage (tapered radome nose -> cylindrical cabin -> tapered tailcone).
 * Oriented along Z: nose at -length/2, tail at +length/2.
 */
function buildSculptedFuselage(length, radius, material, wingMat = null) {
    const group = new THREE.Group();
    const half = length * 0.5;
    const pts = [
        new THREE.Vector2(0.001, -half),
        new THREE.Vector2(radius * 0.40, -half + length * 0.028),
        new THREE.Vector2(radius * 0.76, -half + length * 0.070),
        new THREE.Vector2(radius * 0.95, -half + length * 0.125),
        new THREE.Vector2(radius, -half + length * 0.18),
        new THREE.Vector2(radius, half - length * 0.25),
        new THREE.Vector2(radius * 0.82, half - length * 0.14),
        new THREE.Vector2(radius * 0.44, half - length * 0.05),
        new THREE.Vector2(0.001, half),
    ];
    const geo = new THREE.LatheGeometry(pts, 24);
    geo.rotateX(Math.PI / 2);
    geo.rotateZ(Math.PI / 2);
    group.add(new THREE.Mesh(geo, material));

    // Aerodynamic wing-to-body belly fairing blister (signature underside airliner contour)
    if (length >= 24 && wingMat) {
        const fairingGeo = new THREE.SphereGeometry(radius * 1.06, 16, 12);
        fairingGeo.scale(1.14, 0.44, length / (radius * 7.2));
        const fairing = new THREE.Mesh(fairingGeo, wingMat);
        fairing.position.set(0, -radius * 0.56, -length * 0.01);
        group.add(fairing);
    }

    // Flight-deck cockpit windshield wrap on upper-forward nose (visible in 3D Runway Spotter perspective)
    if (length >= 18) {
        const glassMat = new THREE.MeshStandardMaterial({
            color: 0x091322,
            metalness: 0.88,
            roughness: 0.14,
        });
        const visorGeo = new THREE.CylinderGeometry(radius * 0.71, radius * 0.85, radius * 0.52, 16, 1, false, -Math.PI * 0.36, Math.PI * 0.72);
        visorGeo.rotateY(Math.PI);
        visorGeo.rotateX(-0.22);
        const visor = new THREE.Mesh(visorGeo, glassMat);
        visor.position.set(0, radius * 0.34, -half + length * 0.088);
        group.add(visor);
    }
    return group;
}

/**
 * Build retractable 3D nose + main landing gear assembly (auto-deployed on final approach < 2,600 ft AGL).
 */
function buildLandingGear(length, radius, span, wingZ, isWide = false) {
    const gear = new THREE.Group();
    const strutMat = new THREE.MeshStandardMaterial({ color: 0xdbe4ee, metalness: 0.82, roughness: 0.25 });
    const tireMat = new THREE.MeshStandardMaterial({ color: 0x161a22, metalness: 0.12, roughness: 0.85 });

    const strutLen = radius * 1.18;
    const wheelR = Math.max(0.32, radius * 0.29);
    const wheelW = Math.max(0.16, wheelR * 0.48);
    const wheelGeo = new THREE.CylinderGeometry(wheelR, wheelR, wheelW, 14);
    wheelGeo.rotateZ(Math.PI / 2);

    // Nose gear strut + open bay doors + twin nose wheels
    const noseZ = -length * 0.37;
    const noseStrut = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.07, radius * 0.06, strutLen, 8), strutMat);
    noseStrut.position.set(0, -radius * 0.85 - strutLen * 0.42, noseZ);
    gear.add(noseStrut);

    const doorGeo = new THREE.BoxGeometry(radius * 0.05, strutLen * 0.46, radius * 0.72);
    for (const s of [-1, 1]) {
        const nd = new THREE.Mesh(doorGeo, strutMat);
        nd.position.set(s * radius * 0.24, -radius * 0.92 - strutLen * 0.14, noseZ);
        nd.rotation.z = s * 0.16;
        gear.add(nd);
    }

    const noseY = -radius * 0.85 - strutLen * 0.86;
    for (const s of [-1, 1]) {
        const nw = new THREE.Mesh(wheelGeo, tireMat);
        nw.scale.setScalar(0.76);
        nw.position.set(s * wheelW * 0.72, noseY, noseZ);
        gear.add(nw);
    }

    // Left & right main gear struts + outer strut doors + twin/quad bogie wheels
    const mainX = Math.max(radius * 1.45, span * 0.115);
    const mainZ = wingZ + radius * 0.65;
    const mainStrutLen = strutLen * 1.06;
    const mainY = -radius * 0.72 - mainStrutLen * 0.88;
    const axleZOffsets = isWide ? [-wheelR * 1.15, wheelR * 1.15] : [0];
    const mainDoorGeo = new THREE.BoxGeometry(radius * 0.06, mainStrutLen * 0.62, radius * 0.78);

    for (const side of [-1, 1]) {
        const ms = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.09, radius * 0.08, mainStrutLen, 8), strutMat);
        ms.position.set(side * mainX, -radius * 0.72 - mainStrutLen * 0.44, mainZ);
        gear.add(ms);

        const md = new THREE.Mesh(mainDoorGeo, strutMat);
        md.position.set(side * (mainX + radius * 0.16), -radius * 0.70 - mainStrutLen * 0.30, mainZ);
        gear.add(md);

        for (const dz of axleZOffsets) {
            for (const wSide of [-1, 1]) {
                const mw = new THREE.Mesh(wheelGeo, tireMat);
                mw.position.set(side * mainX + wSide * wheelW * 0.88, mainY, mainZ + dz);
                gear.add(mw);
            }
        }
    }

    // Deployed slotted approach flaps (visible on short final < 2,600 ft AGL)
    if (span > 22) {
        const flapMat = new THREE.MeshStandardMaterial({ color: 0xc8d2de, metalness: 0.48, roughness: 0.32 });
        const flapLen = span * 0.28;
        const flapChord = Math.max(0.85, radius * 0.68);
        const flapGeo = new THREE.BoxGeometry(flapLen, radius * 0.07, flapChord);
        for (const side of [-1, 1]) {
            const fl = new THREE.Mesh(flapGeo, flapMat);
            fl.position.set(side * (radius * 1.35 + flapLen * 0.52), -radius * 0.52, wingZ + radius * 1.75);
            fl.rotation.y = -side * 0.24;
            fl.rotation.x = 0.46; // 26° deployed landing flap deflection
            gear.add(fl);
        }
    }

    gear.visible = false;
    return { gear, noseLightPos: new THREE.Vector3(0, noseY + wheelR * 0.9, noseZ - 0.25) };
}

/**
 * Build a swept pair of airfoil wings (extruded thin 3D wing) + optional upturned winglets.
 */
function buildSweptWings(span, rootChord, tipChord, sweepBack, thickness, wingMat, wingletMat, addWinglets = true) {
    const group = new THREE.Group();
    const halfSpan = span * 0.5;

    for (const side of [-1, 1]) {
        const shape = new THREE.Shape();
        // Shape XY will lie in horizontal XZ plane after rotateX(Math.PI/2)
        // X = spanwise (0 to side*halfSpan), Y = chordwise (forward negative, aft positive)
        shape.moveTo(0, -rootChord * 0.48);
        shape.lineTo(side * halfSpan, -tipChord * 0.35 + sweepBack);
        shape.lineTo(side * halfSpan, tipChord * 0.65 + sweepBack);
        shape.lineTo(side * halfSpan * 0.32, rootChord * 0.46 + sweepBack * 0.25);
        shape.lineTo(0, rootChord * 0.52);
        shape.closePath();

        const geo = new THREE.ExtrudeGeometry(shape, {
            depth: thickness,
            bevelEnabled: true,
            bevelThickness: thickness * 0.32,
            bevelSize: thickness * 0.25,
            bevelSegments: 2,
        });
        geo.rotateX(Math.PI / 2);
        const wing = new THREE.Mesh(geo, wingMat);
        // Slight upward dihedral
        wing.rotation.z = side * 0.065;
        group.add(wing);

        // Underside flap-track fairings (highly realistic detail visible from the ground!)
        if (span > 22) {
            const fairingGeo = new THREE.CapsuleGeometry(thickness * 0.38, rootChord * 0.26, 4, 6);
            fairingGeo.rotateX(Math.PI / 2);
            for (const frac of [0.28, 0.50, 0.72]) {
                const f = new THREE.Mesh(fairingGeo, wingMat);
                f.position.set(
                    side * halfSpan * frac,
                    -thickness * 1.1 + halfSpan * frac * 0.065,
                    sweepBack * frac + rootChord * 0.22
                );
                group.add(f);
            }
        }

        if (addWinglets) {
            const wlGeo = new THREE.BoxGeometry(thickness * 0.6, tipChord * 1.15, tipChord * 0.68);
            const wl = new THREE.Mesh(wlGeo, wingletMat);
            wl.position.set(
                side * (halfSpan + thickness * 0.35),
                halfSpan * 0.065 + tipChord * 0.48,
                sweepBack + tipChord * 0.22
            );
            wl.rotation.z = -side * 0.22;
            wl.rotation.x = 0.28;
            group.add(wl);
        }
    }
    return group;
}

function buildTurbofan(radius, length, engineMat, darkMetalMat) {
    const g = new THREE.Group();
    const nacelleGeo = new THREE.CylinderGeometry(radius * 0.90, radius, length, 18);
    nacelleGeo.rotateX(Math.PI / 2);
    const nacelle = new THREE.Mesh(nacelleGeo, engineMat);
    g.add(nacelle);

    // Brushed aluminum intake lip ring
    const lipMat = new THREE.MeshStandardMaterial({ color: 0xdbe3ec, metalness: 0.78, roughness: 0.22 });
    const lipGeo = new THREE.TorusGeometry(radius * 0.88, radius * 0.11, 8, 18);
    const lip = new THREE.Mesh(lipGeo, lipMat);
    lip.position.z = -length * 0.49;
    g.add(lip);

    // Dark fan cavity + titanium spinner cone
    const intakeGeo = new THREE.CylinderGeometry(radius * 0.82, radius * 0.82, length * 0.14, 16);
    intakeGeo.rotateX(Math.PI / 2);
    const intake = new THREE.Mesh(intakeGeo, darkMetalMat);
    intake.position.z = -length * 0.45;
    g.add(intake);

    const spinnerCone = new THREE.Mesh(new THREE.ConeGeometry(radius * 0.20, radius * 0.48, 12), lipMat);
    spinnerCone.rotation.x = -Math.PI / 2;
    spinnerCone.position.z = -length * 0.47;
    g.add(spinnerCone);

    // Underwing aerodynamic pylon strut connecting nacelle back to wing
    const pylonGeo = new THREE.BoxGeometry(radius * 0.30, radius * 0.85, length * 0.78);
    const pylon = new THREE.Mesh(pylonGeo, engineMat);
    pylon.position.set(0, radius * 0.62, length * 0.16);
    g.add(pylon);

    // Exhaust core cone
    const exhaustGeo = new THREE.ConeGeometry(radius * 0.54, length * 0.44, 14);
    exhaustGeo.rotateX(Math.PI / 2);
    const exhaust = new THREE.Mesh(exhaustGeo, darkMetalMat);
    exhaust.position.z = length * 0.62;
    g.add(exhaust);
    return g;
}

function buildTailAssembly(length, radius, hSpan, vHeight, wingMat, tailMat, isTTail = false) {
    const g = new THREE.Group();
    const tailZ = length * 0.40;

    // Vertical fin
    const finShape = new THREE.Shape();
    finShape.moveTo(0, 0);
    finShape.lineTo(vHeight * 0.55, vHeight);
    finShape.lineTo(vHeight * 0.92, vHeight);
    finShape.lineTo(vHeight * 0.72, 0);
    finShape.closePath();
    const finGeo = new THREE.ExtrudeGeometry(finShape, {
        depth: radius * 0.22,
        bevelEnabled: true,
        bevelThickness: radius * 0.06,
        bevelSize: radius * 0.05,
        bevelSegments: 1,
    });
    finGeo.translate(-vHeight * 0.45, 0, -radius * 0.11);
    finGeo.rotateY(-Math.PI / 2);
    const fin = new THREE.Mesh(finGeo, tailMat);
    fin.position.set(0, radius * 0.35, tailZ);
    g.add(fin);

    // Horizontal stabilizer
    const hStab = buildSweptWings(
        hSpan,
        hSpan * 0.24,
        hSpan * 0.11,
        hSpan * 0.18,
        radius * 0.13,
        wingMat,
        tailMat,
        false
    );
    hStab.position.set(0, isTTail ? radius * 0.35 + vHeight * 0.92 : radius * 0.12, tailZ + (isTTail ? vHeight * 0.22 : 0.6));
    g.add(hStab);

    return g;
}

/**
 * Build a complete photorealistic 3D aircraft node + live aviation lighting controller.
 * Units are real meters (e.g., 38m length / 35m wingspan for a 737).
 */
export function createAircraftModel(ac, lockedFamily = null) {
    const family = lockedFamily || classifyAirframe(ac.aircraft_type, ac.altitude, ac.speed, ac.category);
    const liveryKey = resolveLiveryKey(ac.callsign, ac.airline, ac.hex);
    const mats = getLiveryMaterials(liveryKey);

    const root = new THREE.Group();
    root.rotation.order = 'YXZ';

    let length = 39;
    let span = 35.8;
    let radius = 1.92;
    let wingZ = -1.2;
    let sweep = 7.6;
    let engineOffsets = [];
    const spinners = [];

    if (family === 'widebody') {
        length = 64;
        span = 62;
        radius = 3.05;
        wingZ = -2.5;
        sweep = 13.8;
        root.add(buildSculptedFuselage(length, radius, mats.fuselageMat, mats.wingMat));
        const wings = buildSweptWings(span, 11.4, 2.6, sweep, 0.72, mats.wingMat, mats.wingletMat, true);
        wings.position.set(0, -radius * 0.35, wingZ);
        root.add(wings);
        root.add(buildTailAssembly(length, radius, 21.5, 11.8, mats.wingMat, mats.tailMat, false));

        for (const side of [-1, 1]) {
            const eng = buildTurbofan(1.92, 6.8, mats.engineMat, mats.darkMetalMat);
            eng.position.set(side * 10.4, -radius * 0.68, wingZ + 0.3);
            root.add(eng);
            engineOffsets.push(new THREE.Vector3(side * 10.4, -radius * 0.68, wingZ + 4.5));
        }
    } else if (family === 'heavy4') {
        length = 72;
        span = 69.5;
        radius = 3.35;
        wingZ = -3.0;
        sweep = 16.2;
        root.add(buildSculptedFuselage(length, radius, mats.fuselageMat, mats.wingMat));
        const wings = buildSweptWings(span, 13.0, 2.9, sweep, 0.82, mats.wingMat, mats.wingletMat, true);
        wings.position.set(0, -radius * 0.35, wingZ);
        root.add(wings);
        root.add(buildTailAssembly(length, radius, 24.0, 13.5, mats.wingMat, mats.tailMat, false));

        for (const side of [-1, 1]) {
            const inner = buildTurbofan(1.62, 6.0, mats.engineMat, mats.darkMetalMat);
            inner.position.set(side * 11.4, -radius * 0.65, wingZ + 1.0);
            root.add(inner);

            const outer = buildTurbofan(1.50, 5.5, mats.engineMat, mats.darkMetalMat);
            outer.position.set(side * 21.4, -radius * 0.38, wingZ + 6.4);
            root.add(outer);

            engineOffsets.push(new THREE.Vector3(side * 11.4, -radius * 0.65, wingZ + 4.5));
            engineOffsets.push(new THREE.Vector3(side * 21.4, -radius * 0.38, wingZ + 9.5));
        }
    } else if (family === 'bizjet') {
        length = 25.5;
        span = 24.8;
        radius = 1.22;
        wingZ = 0.8;
        sweep = 5.5;
        root.add(buildSculptedFuselage(length, radius, mats.fuselageMat, mats.wingMat));
        const wings = buildSweptWings(span, 4.5, 1.25, sweep, 0.32, mats.wingMat, mats.wingletMat, true);
        wings.position.set(0, -radius * 0.35, wingZ);
        root.add(wings);
        root.add(buildTailAssembly(length, radius, 8.4, 5.0, mats.wingMat, mats.tailMat, true));

        for (const side of [-1, 1]) {
            const eng = buildTurbofan(0.66, 3.4, mats.engineMat, mats.darkMetalMat);
            eng.position.set(side * (radius + 0.78), radius * 0.24, length * 0.24);
            root.add(eng);
            engineOffsets.push(new THREE.Vector3(side * (radius + 0.78), radius * 0.24, length * 0.35));
        }
    } else if (family === 'turboprop') {
        length = 24.5;
        span = 26.5;
        radius = 1.28;
        wingZ = -1.0;
        sweep = 0.7;
        root.add(buildSculptedFuselage(length, radius, mats.fuselageMat));
        const wings = buildSweptWings(span, 3.5, 1.65, sweep, 0.33, mats.wingMat, mats.wingletMat, false);
        wings.position.set(0, radius * 0.65, wingZ);
        root.add(wings);
        root.add(buildTailAssembly(length, radius, 8.6, 5.2, mats.wingMat, mats.tailMat, true));

        const propMat = new THREE.MeshBasicMaterial({
            map: getPropDiscTexture(),
            transparent: true,
            side: THREE.DoubleSide,
            depthWrite: false,
        });
        for (const side of [-1, 1]) {
            const nac = buildTurbofan(0.54, 3.7, mats.engineMat, mats.darkMetalMat);
            nac.position.set(side * 4.5, radius * 0.45, wingZ - 0.6);
            root.add(nac);

            const disc = new THREE.Mesh(new THREE.CircleGeometry(1.8, 20), propMat);
            disc.position.set(side * 4.5, radius * 0.45, wingZ - 2.6);
            root.add(disc);
            spinners.push({ mesh: disc, axis: 'z', speed: 26 });
        }
    } else if (family === 'glider') {
        length = 9.2;
        span = 21.0;
        radius = 0.48;
        wingZ = -0.5;
        sweep = 0.35;
        root.add(buildSculptedFuselage(length, radius, mats.fuselageMat));
        const wings = buildSweptWings(span, 1.15, 0.42, sweep, 0.14, mats.wingMat, mats.wingletMat, true);
        wings.position.set(0, radius * 0.2, wingZ);
        root.add(wings);
        root.add(buildTailAssembly(length, radius, 3.2, 1.8, mats.wingMat, mats.tailMat, true));
    } else if (family === 'prop') {
        length = 10.5;
        span = 13.2;
        radius = 0.74;
        wingZ = -0.8;
        sweep = 0.2;
        root.add(buildSculptedFuselage(length, radius, mats.fuselageMat));
        const wings = buildSweptWings(span, 1.9, 1.25, sweep, 0.20, mats.wingMat, mats.wingletMat, false);
        wings.position.set(0, radius * 0.65, wingZ);
        root.add(wings);
        root.add(buildTailAssembly(length, radius, 4.2, 2.5, mats.wingMat, mats.tailMat, false));

        const propMat = new THREE.MeshBasicMaterial({
            map: getPropDiscTexture(),
            transparent: true,
            side: THREE.DoubleSide,
            depthWrite: false,
        });
        const disc = new THREE.Mesh(new THREE.CircleGeometry(1.15, 18), propMat);
        disc.position.set(0, 0, -length * 0.52);
        root.add(disc);
        spinners.push({ mesh: disc, axis: 'z', speed: 30 });
    } else if (family === 'heli') {
        length = 14;
        span = 12;
        radius = 1.2;
        sweep = 0;
        const cabin = new THREE.Mesh(new THREE.SphereGeometry(radius, 18, 14), mats.fuselageMat);
        cabin.scale.set(0.92, 0.88, 2.2);
        cabin.position.set(0, 0, -1.6);
        root.add(cabin);

        const boomGeo = new THREE.CylinderGeometry(0.20, 0.44, 7.6, 12);
        boomGeo.rotateX(Math.PI / 2);
        const boom = new THREE.Mesh(boomGeo, mats.tailMat);
        boom.position.set(0, 0.25, 3.6);
        root.add(boom);

        for (const side of [-1, 1]) {
            const skidGeo = new THREE.CylinderGeometry(0.075, 0.075, 4.8, 8);
            skidGeo.rotateX(Math.PI / 2);
            const skid = new THREE.Mesh(skidGeo, mats.darkMetalMat);
            skid.position.set(side * 1.12, -1.22, -1.4);
            root.add(skid);
        }

        const rotorMat = new THREE.MeshBasicMaterial({
            map: getPropDiscTexture(),
            transparent: true,
            side: THREE.DoubleSide,
            depthWrite: false,
        });
        const mainRotor = new THREE.Mesh(new THREE.CircleGeometry(6.2, 24), rotorMat);
        mainRotor.rotation.x = Math.PI / 2;
        mainRotor.position.set(0, 1.55, -1.4);
        root.add(mainRotor);
        spinners.push({ mesh: mainRotor, axis: 'y', speed: 22 });
    } else {
        // Narrowbody / Regional Twin-Jet (E170/E175 slightly more compact than B738/A321)
        const t = (ac.aircraft_type || '').toUpperCase();
        const isRegionalEJet = /^(E17|EJ7|E75|E19|E29|BCS|A22)/.test(t);
        length = isRegionalEJet ? 31.8 : 39.2;
        span = isRegionalEJet ? 28.7 : 35.8;
        radius = isRegionalEJet ? 1.68 : 1.92;
        wingZ = -1.1;
        sweep = isRegionalEJet ? 6.2 : 7.6;
        root.add(buildSculptedFuselage(length, radius, mats.fuselageMat, mats.wingMat));
        const wings = buildSweptWings(
            span,
            isRegionalEJet ? 5.6 : 7.0,
            isRegionalEJet ? 1.45 : 1.72,
            sweep,
            isRegionalEJet ? 0.42 : 0.50,
            mats.wingMat,
            mats.wingletMat,
            true
        );
        wings.position.set(0, -radius * 0.35, wingZ);
        root.add(wings);
        root.add(buildTailAssembly(length, radius, isRegionalEJet ? 10.6 : 13.4, isRegionalEJet ? 6.2 : 7.6, mats.wingMat, mats.tailMat, false));

        const engX = isRegionalEJet ? 4.9 : 6.1;
        for (const side of [-1, 1]) {
            const eng = buildTurbofan(isRegionalEJet ? 0.98 : 1.14, isRegionalEJet ? 3.8 : 4.4, mats.engineMat, mats.darkMetalMat);
            eng.position.set(side * engX, -radius * 0.64, wingZ + 0.05);
            root.add(eng);
            engineOffsets.push(new THREE.Vector3(side * engX, -radius * 0.64, wingZ + 2.5));
        }
    }

    // ── Razor-Sharp Pinpoint Optical Aviation Lighting Rig ─────────────────────
    const lightScale = Math.max(1.15, span * 0.052);
    const wingtipZ = wingZ + sweep + 0.4;

    const portNav = makeLightSprite(0xff2430, lightScale * 1.15);
    portNav.position.set(-span * 0.5, 0.15, wingtipZ);
    root.add(portNav);

    const stbdNav = makeLightSprite(0x00ff78, lightScale * 1.15);
    stbdNav.position.set(span * 0.5, 0.15, wingtipZ);
    root.add(stbdNav);

    const tailNav = makeLightSprite(0xf8fafc, lightScale * 0.92);
    tailNav.position.set(0, 0.3, length * 0.505);
    root.add(tailNav);

    const bellyBeacon = makeLightSprite(0xff1a26, lightScale * 1.75);
    bellyBeacon.position.set(0, -radius * 1.06, wingZ * 0.35);
    root.add(bellyBeacon);

    // Physical PBR point lights (enabled in 3D perspective Flyover/Spotter modes so beacon & landing lights physically glint off the belly & nacelles!)
    const beaconPointLight = new THREE.PointLight(0xff1e28, 0, span * 1.4, 1.6);
    beaconPointLight.position.set(0, -radius * 1.45, wingZ * 0.35);
    beaconPointLight.visible = false;
    root.add(beaconPointLight);

    const landingPointLight = new THREE.PointLight(0xfff1d2, 0, length * 1.35, 1.5);
    landingPointLight.position.set(0, -radius * 1.55, -length * 0.22);
    landingPointLight.visible = false;
    root.add(landingPointLight);

    const portStrobe = makeLightSprite(0xffffff, lightScale * 2.35);
    portStrobe.position.set(-span * 0.504, 0.2, wingtipZ + 0.3);
    root.add(portStrobe);

    const stbdStrobe = makeLightSprite(0xffffff, lightScale * 2.35);
    stbdStrobe.position.set(span * 0.504, 0.2, wingtipZ + 0.3);
    root.add(stbdStrobe);

    const landingLights = [];
    const approachCones = [];
    let gearAssembly = null;
    if (family !== 'glider' && family !== 'heli') {
        const isWide = family === 'widebody' || family === 'heavy4';
        gearAssembly = buildLandingGear(length, radius, span, wingZ, isWide);
        root.add(gearAssembly.gear);

        const noseSpot = makeLightSprite(0xfff8e2, lightScale * 2.45);
        noseSpot.position.copy(gearAssembly.noseLightPos);
        gearAssembly.gear.add(noseSpot);
        landingLights.push(noseSpot);

        const coneGeo = new THREE.ConeGeometry(radius * 1.8, length * 0.95, 16, 1, true);
        coneGeo.translate(0, -length * 0.475, 0);
        coneGeo.rotateX(Math.PI / 2);

        for (const side of [-1, 1]) {
            const ll = makeLightSprite(0xfff4d4, lightScale * 2.55);
            ll.position.set(side * (radius + 1.35), -radius * 0.38, wingZ - 1.35);
            root.add(ll);
            landingLights.push(ll);

            const coneMat = new THREE.MeshBasicMaterial({
                color: 0xfff3d1,
                transparent: true,
                opacity: 0.0,
                blending: THREE.AdditiveBlending,
                side: THREE.DoubleSide,
                depthWrite: false,
            });
            const cone = new THREE.Mesh(coneGeo, coneMat);
            cone.position.set(side * (radius + 1.35), -radius * 0.38, wingZ - 1.45);
            cone.rotation.x = -0.055;
            root.add(cone);
            approachCones.push(cone);
        }
    }

    let hash = 0;
    for (let i = 0; i < (ac.hex || '').length; i++) {
        hash = ((hash << 5) - hash + ac.hex.charCodeAt(i)) | 0;
    }
    const phaseOffset = (Math.abs(hash) % 1000) / 1000.0;

    return {
        root,
        family,
        span,
        length,
        liveryKey,
        engineOffsets,
        spinners,
        lights: {
            portNav,
            stbdNav,
            tailNav,
            bellyBeacon,
            portStrobe,
            stbdStrobe,
            landingLights,
            phaseOffset,
        },
        updateEffects(dtSec, elapsedSec, altitudeFt, nightIntensity, alpha = 1.0, aglFt = null, isSpotter = false) {
            for (const s of spinners) {
                s.mesh.rotation[s.axis] += dtSec * s.speed;
            }

            const effectiveLowFt = aglFt != null ? aglFt : altitudeFt;
            if (gearAssembly) {
                gearAssembly.gear.visible = isSpotter && effectiveLowFt < 2600;
            }

            if (family === 'glider') {
                portNav.material.opacity = 0;
                stbdNav.material.opacity = 0;
                tailNav.material.opacity = 0;
                bellyBeacon.material.opacity = 0;
                portStrobe.material.opacity = 0;
                stbdStrobe.material.opacity = 0;
                return;
            }

            const t = elapsedSec + phaseOffset * 3.7;
            const vis = (0.55 + 0.65 * nightIntensity) * alpha;

            portNav.material.opacity = 0.88 * vis;
            stbdNav.material.opacity = 0.88 * vis;
            tailNav.material.opacity = 0.72 * vis;

            const beaconCycle = t % 1.05;
            const beaconOn = beaconCycle < 0.15 ? Math.sin((beaconCycle / 0.15) * Math.PI) : 0.0;
            bellyBeacon.material.opacity = beaconOn * 1.05 * vis;
            beaconPointLight.visible = isSpotter && beaconOn > 0.02;
            if (beaconPointLight.visible) {
                beaconPointLight.intensity = beaconOn * (3.5 + 8.5 * nightIntensity) * alpha;
            }

            const strobeCycle = (t + 0.45) % 1.45;
            let strobeOn = 0.0;
            if (strobeCycle < 0.065) {
                strobeOn = 1.0;
            } else if (strobeCycle > 0.18 && strobeCycle < 0.245) {
                strobeOn = 0.92;
            }
            portStrobe.material.opacity = strobeOn * 1.1 * vis;
            stbdStrobe.material.opacity = strobeOn * 1.1 * vis;

            const landingAlpha = effectiveLowFt < 10500
                ? THREE.MathUtils.clamp((10500 - effectiveLowFt) / 2800, 0.28, 1.0)
                : 0.0;
            const spotBoost = isSpotter ? 1.35 : 0.90;
            for (const ll of landingLights) {
                ll.material.opacity = Math.min(1.0, landingAlpha * spotBoost * vis);
            }
            landingPointLight.visible = isSpotter && landingAlpha > 0.05;
            if (landingPointLight.visible) {
                landingPointLight.intensity = landingAlpha * (2.8 + 5.5 * nightIntensity) * alpha;
            }
            const coneOp = isSpotter && effectiveLowFt < 4500
                ? landingAlpha * (0.045 + 0.11 * nightIntensity) * alpha
                : 0.0;
            for (const cone of approachCones) {
                cone.material.opacity = coneOp;
                cone.visible = coneOp > 0.004;
            }
        },
    };
}
