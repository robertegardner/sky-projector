"""True-scale airport runway geometry for overhead ceiling alignment (OurAirports public-domain coordinates)."""

from __future__ import annotations

import csv
import io
import math
import re
import time
import urllib.request
from pathlib import Path
from typing import Any, Callable

OURAIRPORTS_BASE = "https://davidmegginson.github.io/ourairports-data"
OURAIRPORTS_TTL_SEC = 30 * 24 * 3600
_CODE_RE = re.compile(r"^[A-Z0-9]{3,4}$")

# Bundled major airports & home regional airport (CGI) for instant offline runway rendering
BUNDLED_AIRPORTS: list[dict[str, Any]] = [
    {
        "icao": "KORD",
        "name": "ORD",
        "fullName": "Chicago O'Hare International Airport",
        "lat": 41.9786,
        "lon": -87.9048,
        "runways": [
            {"le": [41.9690, -87.9317], "he": [41.9690, -87.8839], "widthFt": 150},  # 10L/28R
            {"le": [41.9657, -87.9284], "he": [41.9657, -87.8887], "widthFt": 200},  # 10C/28C
            {"le": [41.9604, -87.9179], "he": [41.9604, -87.8904], "widthFt": 150},  # 10R/28L
            {"le": [41.9839, -87.9238], "he": [41.9839, -87.8946], "widthFt": 150},  # 9C/27C
            {"le": [41.9885, -87.9189], "he": [41.9885, -87.8914], "widthFt": 150},  # 9L/27R
            {"le": [41.9790, -87.9255], "he": [41.9790, -87.8842], "widthFt": 150},  # 9R/27L
            {"le": [41.9685, -87.9301], "he": [41.9873, -87.9061], "widthFt": 150},  # 4L/22R
            {"le": [41.9592, -87.8995], "he": [41.9787, -87.8768], "widthFt": 150},  # 4R/22L
        ],
    },
    {
        "icao": "KSFO",
        "name": "SFO",
        "fullName": "San Francisco International Airport",
        "lat": 37.6213,
        "lon": -122.3790,
        "runways": [
            {"le": [37.628742, -122.393410], "he": [37.613538, -122.357160], "widthFt": 200},
            {"le": [37.626298, -122.393124], "he": [37.611720, -122.358367], "widthFt": 200},
            {"le": [37.607898, -122.382950], "he": [37.626476, -122.370630], "widthFt": 200},
            {"le": [37.606333, -122.381061], "he": [37.627346, -122.367124], "widthFt": 200},
        ],
    },
    {
        "icao": "KJFK",
        "name": "JFK",
        "fullName": "John F. Kennedy International Airport",
        "lat": 40.6413,
        "lon": -73.7781,
        "runways": [
            {"le": [40.6220, -73.7856], "he": [40.6508, -73.7536], "widthFt": 200},  # 4R/22L
            {"le": [40.6253, -73.7885], "he": [40.6575, -73.7540], "widthFt": 200},  # 4L/22R
            {"le": [40.6562, -73.8167], "he": [40.6317, -73.7745], "widthFt": 200},  # 13R/31L
            {"le": [40.6577, -73.7950], "he": [40.6391, -73.7629], "widthFt": 150},  # 13L/31R
        ],
    },
    {
        "icao": "KLAX",
        "name": "LAX",
        "fullName": "Los Angeles International Airport",
        "lat": 33.9416,
        "lon": -118.4085,
        "runways": [
            {"le": [33.9482, -118.4312], "he": [33.9502, -118.4018], "widthFt": 150},
            {"le": [33.9462, -118.4354], "he": [33.9486, -118.4017], "widthFt": 150},
            {"le": [33.9355, -118.4193], "he": [33.9383, -118.3829], "widthFt": 200},
            {"le": [33.9335, -118.4216], "he": [33.9365, -118.3817], "widthFt": 150},
        ],
    },
    {
        "icao": "KATL",
        "name": "ATL",
        "fullName": "Hartsfield-Jackson Atlanta International Airport",
        "lat": 33.6407,
        "lon": -84.4277,
        "runways": [
            {"le": [33.6495, -84.4440], "he": [33.6494, -84.4143], "widthFt": 150},
            {"le": [33.6468, -84.4502], "he": [33.6467, -84.4111], "widthFt": 150},
            {"le": [33.6347, -84.4480], "he": [33.6346, -84.4086], "widthFt": 150},
            {"le": [33.6318, -84.4426], "he": [33.6318, -84.4129], "widthFt": 150},
            {"le": [33.6203, -84.4375], "he": [33.6202, -84.4079], "widthFt": 150},
        ],
    },
    {
        "icao": "KDEN",
        "name": "DEN",
        "fullName": "Denver International Airport",
        "lat": 39.8561,
        "lon": -104.6737,
        "runways": [
            {"le": [39.8767, -104.6961], "he": [39.8766, -104.6533], "widthFt": 150},
            {"le": [39.8442, -104.7094], "he": [39.8442, -104.6667], "widthFt": 150},
            {"le": [39.8955, -104.6852], "he": [39.8517, -104.6852], "widthFt": 200},
            {"le": [39.8808, -104.6708], "he": [39.8479, -104.6708], "widthFt": 150},
            {"le": [39.8797, -104.6508], "he": [39.8468, -104.6508], "widthFt": 150},
            {"le": [39.8655, -104.6360], "he": [39.8326, -104.6360], "widthFt": 150},
        ],
    },
    {
        "icao": "KDFW",
        "name": "DFW",
        "fullName": "Dallas/Fort Worth International Airport",
        "lat": 32.8998,
        "lon": -97.0403,
        "runways": [
            {"le": [32.9154, -97.0548], "he": [32.8787, -97.0548], "widthFt": 200},
            {"le": [32.9154, -97.0506], "he": [32.8787, -97.0506], "widthFt": 150},
            {"le": [32.9154, -97.0298], "he": [32.8787, -97.0298], "widthFt": 200},
            {"le": [32.9154, -97.0258], "he": [32.8787, -97.0258], "widthFt": 200},
            {"le": [32.9052, -97.0098], "he": [32.8819, -97.0098], "widthFt": 150},
        ],
    },
    {
        "icao": "KSTL",
        "name": "STL",
        "fullName": "St. Louis Lambert International Airport",
        "lat": 38.7487,
        "lon": -90.3700,
        "runways": [
            {"le": [38.7586, -90.3869], "he": [38.7405, -90.3547], "widthFt": 200},
            {"le": [38.7540, -90.3821], "he": [38.7390, -90.3554], "widthFt": 150},
            {"le": [38.7631, -90.4025], "he": [38.7481, -90.3758], "widthFt": 150},
        ],
    },
    {
        "icao": "KCGI",
        "name": "CGI",
        "fullName": "Cape Girardeau Regional Airport",
        "lat": 37.2253,
        "lon": -89.5708,
        "runways": [
            {"le": [37.2329, -89.5800], "he": [37.2186, -89.5608], "widthFt": 150},  # 10/28
            {"le": [37.2194, -89.5750], "he": [37.2302, -89.5698], "widthFt": 100},  # 2/20
        ],
    },
    {
        "icao": "KSAN",
        "name": "SAN",
        "fullName": "San Diego International Airport",
        "lat": 32.7336,
        "lon": -117.1897,
        "runways": [
            {"leIdent": "09", "heIdent": "27", "le": [32.7372, -117.2044], "he": [32.7300, -117.1750], "widthFt": 200},
        ],
    },
    {
        "icao": "KDCA",
        "name": "DCA",
        "fullName": "Ronald Reagan Washington National Airport",
        "lat": 38.8512,
        "lon": -77.0402,
        "runways": [
            {"leIdent": "01", "heIdent": "19", "le": [38.8422, -77.0378], "he": [38.8628, -77.0365], "widthFt": 150},
            {"leIdent": "15", "heIdent": "33", "le": [38.8576, -77.0439], "he": [38.8465, -77.0332], "widthFt": 150},
        ],
    },
    {
        "icao": "EGLL",
        "name": "LHR",
        "fullName": "London Heathrow Airport",
        "lat": 51.4700,
        "lon": -0.4543,
        "runways": [
            {"le": [51.4775, -0.4850], "he": [51.4777, -0.4333], "widthFt": 164},
            {"le": [51.4648, -0.4823], "he": [51.4650, -0.4341], "widthFt": 164},
        ],
    },
    {
        "icao": "RJTT",
        "name": "HND",
        "fullName": "Tokyo Haneda Airport",
        "lat": 35.5494,
        "lon": 139.7798,
        "runways": [
            {"le": [35.5653, 139.7689], "he": [35.5425, 139.7867], "widthFt": 197},
            {"le": [35.5692, 139.7825], "he": [35.5439, 139.8022], "widthFt": 197},
            {"le": [35.5453, 139.7592], "he": [35.5600, 139.7831], "widthFt": 197},
            {"le": [35.5247, 139.7897], "he": [35.5394, 139.8136], "widthFt": 197},
        ],
    },
]


def _dist_mi(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp * 0.5) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl * 0.5) ** 2
    return 3958.8 * 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def _bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def _angle_diff(a: float, b: float) -> float:
    return abs(((a - b + 540.0) % 360.0) - 180.0)


def offset_latlon(lat: float, lon: float, bearing_deg: float, distance_miles: float) -> tuple[float, float]:
    """Move distance_miles along bearing_deg from (lat, lon) on a sphere."""
    ang = distance_miles / 3958.8
    brg = math.radians(bearing_deg)
    p1 = math.radians(lat)
    l1 = math.radians(lon)
    p2 = math.asin(
        max(-1.0, min(1.0, math.sin(p1) * math.cos(ang) + math.cos(p1) * math.sin(ang) * math.cos(brg)))
    )
    l2 = l1 + math.atan2(
        math.sin(brg) * math.sin(ang) * math.cos(p1),
        math.cos(ang) - math.sin(p1) * math.sin(p2),
    )
    return round(math.degrees(p2), 6), round(math.degrees(l2), 6)


def compute_runway_spotter_site(
    airport: dict[str, Any],
    aircraft_rows: list[dict[str, Any]] | None = None,
    offset_miles: float = 0.55,
) -> dict[str, Any]:
    """
    Choose the active landing runway threshold at `airport` (by scoring live inbound ADS-B approaches,
    falling back to prevailing high-numbered western/southern thresholds) and return a ground spotter
    viewpoint stationed `offset_miles` directly uprange under the 3° ILS glideslope.
    """
    rows = aircraft_rows or []
    candidates: list[dict[str, Any]] = []

    for idx, rwy in enumerate(airport.get("runways") or []):
        le = rwy.get("le")
        he = rwy.get("he")
        if not (isinstance(le, list) and isinstance(he, list) and len(le) == 2 and len(he) == 2):
            continue
        rwy_len_mi = _dist_mi(float(le[0]), float(le[1]), float(he[0]), float(he[1]))
        # Consider both ends: landing at `he` (rolling toward `le`, standard prevailing US/EU west/south flow)
        # and landing at `le` (rolling toward `he`).
        ends = [
            (rwy.get("heIdent") or "", float(he[0]), float(he[1]), float(le[0]), float(le[1]), 0.35),
            (rwy.get("leIdent") or "", float(le[0]), float(le[1]), float(he[0]), float(he[1]), 0.0),
        ]
        for ident, t_lat, t_lon, opp_lat, opp_lon, prevailing_bonus in ends:
            landing_course = _bearing_deg(t_lat, t_lon, opp_lat, opp_lon)
            approach_from = (landing_course + 180.0) % 360.0
            rwy_num = f"{round(landing_course / 10.0) or 36:02d}"
            label_ident = ident or rwy_num

            score = prevailing_bonus + min(0.4, rwy_len_mi * 0.15) - idx * 0.02
            inbound_count = 0
            for ac in rows:
                alat = ac.get("lat")
                alon = ac.get("lon")
                if alat is None or alon is None:
                    continue
                alt = ac.get("altitude")
                if alt is not None and (alt < 80 or alt > 7500):
                    continue
                d_mi = _dist_mi(t_lat, t_lon, float(alat), float(alon))
                if d_mi < 0.25 or d_mi > 14.0:
                    continue
                brg_to_ac = _bearing_deg(t_lat, t_lon, float(alat), float(alon))
                if _angle_diff(brg_to_ac, approach_from) > 22.0:
                    continue
                hdg = ac.get("heading")
                if hdg is not None and _angle_diff(float(hdg), landing_course) > 30.0:
                    continue
                inbound_count += 1
                score += 12.0 / max(0.8, d_mi)

            spot_lat, spot_lon = offset_latlon(t_lat, t_lon, approach_from, offset_miles)
            candidates.append({
                "score": score,
                "inbound_count": inbound_count,
                "runway_ident": label_ident,
                "threshold_lat": t_lat,
                "threshold_lon": t_lon,
                "spotter_lat": spot_lat,
                "spotter_lon": spot_lon,
                "landing_course_deg": round(landing_course, 1),
                "approach_from_deg": round(approach_from, 1),
            })

    if not candidates:
        return {
            "airport_code": airport.get("name") or airport.get("icao") or "SFO",
            "runway_ident": "28L",
            "spotter_lat": float(airport.get("lat", 37.6213)),
            "spotter_lon": float(airport.get("lon", -122.3790)),
            "landing_course_deg": 284.0,
            "approach_from_deg": 104.0,
            "inbound_count": 0,
        }

    best = max(candidates, key=lambda c: c["score"])
    best["airport_code"] = airport.get("name") or airport.get("icao") or ""
    best["airport_icao"] = airport.get("icao") or ""
    return best


def find_nearest_airport(lat: float, lon: float, max_miles: float = 20.0) -> dict[str, Any] | None:
    """Return the nearest bundled airport within max_miles so its runways render at true scale."""
    best: dict[str, Any] | None = None
    best_d = max_miles
    for ap in BUNDLED_AIRPORTS:
        d = _dist_mi(lat, lon, ap["lat"], ap["lon"])
        if d <= best_d:
            best_d = d
            best = ap
    return best


def _default_get_text(url: str, timeout: float = 35.0) -> str:
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "sky-projector/1.0 (https://github.com/robertegardner/sky-projector)"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def _cached_ourairports_csv(
    name: str,
    cache_dir: Path | None,
    http_get_text: Callable[[str], str],
) -> str:
    cache_path: Path | None = None
    if cache_dir is not None:
        our_dir = cache_dir / "ourairports"
        cache_path = our_dir / name
        try:
            if cache_path.is_file() and (time.time() - cache_path.stat().st_mtime) < OURAIRPORTS_TTL_SEC:
                return cache_path.read_text(encoding="utf-8")
        except OSError:
            pass

    url = f"{OURAIRPORTS_BASE}/{name}"
    try:
        text = http_get_text(url)
        if cache_path is not None:
            try:
                cache_path.parent.mkdir(parents=True, exist_ok=True)
                cache_path.write_text(text, encoding="utf-8")
            except OSError:
                pass
        return text
    except Exception as exc:
        if cache_path is not None and cache_path.is_file():
            return cache_path.read_text(encoding="utf-8")
        raise ValueError(f"Airport database download failed ({exc})") from exc


def lookup_airport(
    code: str,
    cache_dir: str | Path | None = None,
    http_get_text: Callable[[str], str] | None = None,
) -> dict[str, Any]:
    """Resolve an airport (with surveyed runway endpoints) by ICAO ('KSFO') or IATA ('SFO')."""
    q = (code or "").strip().upper()
    if not _CODE_RE.match(q):
        raise ValueError("Enter a 3- or 4-letter ICAO (KSFO) or IATA (SFO) airport code")

    for ap in BUNDLED_AIRPORTS:
        if ap["icao"].upper() == q or ap["name"].upper() == q:
            return ap

    cdir = Path(cache_dir) if cache_dir is not None else None
    getter = http_get_text or _default_get_text

    airports_csv = _cached_ourairports_csv("airports.csv", cdir, getter)
    lines = airports_csv.splitlines()
    if not lines:
        raise ValueError("Empty OurAirports airports.csv")
    header = next(csv.reader([lines[0]]))
    idx_ident = header.index("ident")
    idx_name = header.index("name")
    idx_lat = header.index("latitude_deg")
    idx_lon = header.index("longitude_deg")
    idx_icao = header.index("icao_code") if "icao_code" in header else -1
    idx_iata = header.index("iata_code") if "iata_code" in header else -1

    matched_row: list[str] | None = None
    for raw_line in lines[1:]:
        if q not in raw_line:
            continue
        row = next(csv.reader([raw_line]))
        if len(row) <= max(idx_ident, idx_lat, idx_lon):
            continue
        if row[idx_ident].upper() == q:
            matched_row = row
            break
        if matched_row is None:
            if (idx_icao >= 0 and len(row) > idx_icao and row[idx_icao].upper() == q) or (
                idx_iata >= 0 and len(row) > idx_iata and row[idx_iata].upper() == q
            ):
                matched_row = row

    if matched_row is None:
        raise ValueError(f'No airport found for "{q}"')

    ident = matched_row[idx_ident]
    try:
        lat = float(matched_row[idx_lat])
        lon = float(matched_row[idx_lon])
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{ident} has no valid coordinates in OurAirports") from exc

    runways_csv = _cached_ourairports_csv("runways.csv", cdir, getter)
    r_lines = runways_csv.splitlines()
    if not r_lines:
        raise ValueError("Empty OurAirports runways.csv")
    rh = next(csv.reader([r_lines[0]]))
    c_ap = rh.index("airport_ident")
    c_closed = rh.index("closed")
    c_width = rh.index("width_ft")
    c_le_id = rh.index("le_ident")
    c_le_lat = rh.index("le_latitude_deg")
    c_le_lon = rh.index("le_longitude_deg")
    c_he_id = rh.index("he_ident")
    c_he_lat = rh.index("he_latitude_deg")
    c_he_lon = rh.index("he_longitude_deg")

    runways: list[dict[str, Any]] = []
    for raw_line in r_lines[1:]:
        if ident not in raw_line:
            continue
        r = next(csv.reader(io.StringIO(raw_line)))
        if len(r) <= max(c_ap, c_closed, c_he_lon):
            continue
        if r[c_ap] != ident or r[c_closed] == "1":
            continue
        try:
            le_lat, le_lon = float(r[c_le_lat]), float(r[c_le_lon])
            he_lat, he_lon = float(r[c_he_lat]), float(r[c_he_lon])
        except (TypeError, ValueError):
            continue
        if not all(math.isfinite(v) for v in (le_lat, le_lon, he_lat, he_lon)):
            continue
        try:
            width_ft = float(r[c_width]) if r[c_width] else 100.0
        except (TypeError, ValueError):
            width_ft = 100.0
        runways.append({
            "leIdent": r[c_le_id] or "?",
            "heIdent": r[c_he_id] or "?",
            "le": [le_lat, le_lon],
            "he": [he_lat, he_lon],
            "widthFt": width_ft if width_ft > 0 else 100.0,
        })

    if not runways:
        raise ValueError(f"OurAirports has no surveyed runway endpoints for {ident}")

    iata = matched_row[idx_iata] if (idx_iata >= 0 and len(matched_row) > idx_iata) else ""
    return {
        "icao": ident,
        "name": iata or ident,
        "fullName": matched_row[idx_name],
        "lat": lat,
        "lon": lon,
        "runways": runways,
    }
