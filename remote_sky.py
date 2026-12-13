"""Remote sky replication: address geocoding (Nominatim), live ADS-B (adsb.lol/adsb.fi), and live weather (Open-Meteo)."""

from __future__ import annotations

import json
import math
import re
import threading
import time
import urllib.parse
import urllib.request
from typing import Any

USER_AGENT = "SkyProjector/1.0 (+https://github.com/robertegardner/flights)"
MI_PER_NM = 1.15078
METERS_TO_FEET = 3.28084

ADSB_SOURCES = (
    ("adsb.lol", lambda la, lo, nm: f"https://api.adsb.lol/v2/point/{la:.4f}/{lo:.4f}/{nm}"),
    ("adsb.fi", lambda la, lo, nm: f"https://opendata.adsb.fi/api/v3/lat/{la:.4f}/lon/{lo:.4f}/dist/{nm}"),
)

_LATLON_RE = re.compile(r"^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$")
_AIRLINE_CS_RE = re.compile(r"^[A-Z]{3}\d{1,4}[A-Z]?$")
_IATA_RE = re.compile(r"^[A-Z0-9]{3}$")
ROUTESET_URL = "https://adsb.im/api/0/routeset"


def _http_get_json(url: str, timeout: float = 5.0) -> Any:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"}, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def _http_post_json(url: str, body: Any, timeout: float = 6.0) -> Any:
    raw = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=raw,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def _bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def _angle_diff_deg(a: float, b: float) -> float:
    d = abs(a - b) % 360.0
    return 360.0 - d if d > 180.0 else d


def pick_route_leg(airports: list[dict[str, Any]], lat: float, lon: float, heading: float | None) -> tuple[dict[str, Any], dict[str, Any]] | None:
    """Choose the active (origin, dest) leg from an adsb.im airport sequence."""
    valid = []
    for ap in airports or []:
        if not isinstance(ap, dict):
            return None
        code = str(ap.get("iata") or "").strip().upper()
        if not _IATA_RE.match(code):
            return None
        ap_lat = _num(ap.get("lat"))
        ap_lon = _num(ap.get("lon"))
        if ap_lat is None or ap_lon is None:
            return None
        loc_name = str(ap.get("location") or ap.get("name") or "").strip()[:36]
        valid.append({"iata": code, "name": loc_name, "lat": ap_lat, "lon": ap_lon})

    if len(valid) < 2:
        return None
    if len(valid) == 2:
        return valid[0], valid[1]

    best_leg = (valid[0], valid[1])
    best_diff = 999.0
    for a, b in zip(valid, valid[1:]):
        if a["iata"] == b["iata"]:
            continue
        if heading is None:
            return a, b
        course = _bearing_deg(lat, lon, b["lat"], b["lon"])
        diff = _angle_diff_deg(heading, course)
        if diff < best_diff:
            best_diff = diff
            best_leg = (a, b)
    return best_leg


class RouteResolver:
    """Non-blocking batched route resolver using adsb.im /api/0/routeset (free, keyless)."""

    KNOWN_TTL = 6 * 3600.0
    UNKNOWN_TTL = 900.0
    MIN_FETCH_GAP = 10.0

    def __init__(self, http_post=_http_post_json, clock=time.time):
        self._http_post = http_post
        self._clock = clock
        self._lock = threading.Lock()
        # callsign -> (expires_at, route_dict_or_None)
        self._cache: dict[str, tuple[float, dict[str, str] | None]] = {}
        self._pending: dict[str, tuple[float, float, float | None]] = {}
        self._worker_active = False
        self._last_fetch = 0.0

    def enrich_sync_and_queue(self, aircraft: list[dict[str, Any]]) -> None:
        """Apply cached routes immediately; queue uncached airline callsigns in background."""
        now = self._clock()
        newly_queued = False
        with self._lock:
            for ac in aircraft:
                if (
                    ac.get("origin_iata")
                    and ac.get("dest_iata")
                    and ac.get("dest_lat") is not None
                    and ac.get("dest_lon") is not None
                ):
                    continue
                cs = str(ac.get("callsign") or "").strip().upper()
                if not _AIRLINE_CS_RE.match(cs):
                    continue
                cached = self._cache.get(cs)
                if cached and now < cached[0]:
                    if cached[1]:
                        ac["origin_iata"] = ac.get("origin_iata") or cached[1]["origin_iata"]
                        ac["origin_name"] = ac.get("origin_name") or cached[1]["origin_name"]
                        ac["origin_lat"] = cached[1].get("origin_lat")
                        ac["origin_lon"] = cached[1].get("origin_lon")
                        ac["dest_iata"] = ac.get("dest_iata") or cached[1]["dest_iata"]
                        ac["dest_name"] = ac.get("dest_name") or cached[1]["dest_name"]
                        ac["dest_lat"] = cached[1].get("dest_lat")
                        ac["dest_lon"] = cached[1].get("dest_lon")
                    continue
                lat = _num(ac.get("lat"))
                lon = _num(ac.get("lon"))
                if lat is not None and lon is not None:
                    self._pending[cs] = (lat, lon, _num(ac.get("heading")))
                    newly_queued = True

            if newly_queued and not self._worker_active:
                self._worker_active = True
                threading.Thread(target=self._drain_pending, daemon=True, name="route-resolver").start()

    def resolve_batch_now(self, planes: list[tuple[str, float, float, float | None]]) -> dict[str, dict[str, str]]:
        """Synchronously resolve a batch of (callsign, lat, lon, heading) via adsb.im."""
        if not planes:
            return {}
        payload = {"planes": [{"callsign": cs, "lat": la, "lng": lo} for cs, la, lo, _ in planes[:50]]}
        hdg_by_cs = {cs: (la, lo, hdg) for cs, la, lo, hdg in planes}
        now = self._clock()
        resolved: dict[str, dict[str, str]] = {}
        try:
            data = self._http_post(ROUTESET_URL, payload, 6.0)
            if not isinstance(data, list):
                return {}
            seen_cs: set[str] = set()
            for item in data:
                if not isinstance(item, dict):
                    continue
                cs = str(item.get("callsign") or "").strip().upper()
                if cs not in hdg_by_cs:
                    continue
                seen_cs.add(cs)
                la, lo, hdg = hdg_by_cs[cs]
                leg = pick_route_leg(item.get("_airports") or [], la, lo, hdg)
                if leg:
                    orig, dest = leg
                    resolved[cs] = {
                        "origin_iata": orig["iata"],
                        "origin_name": orig["name"],
                        "origin_lat": orig["lat"],
                        "origin_lon": orig["lon"],
                        "dest_iata": dest["iata"],
                        "dest_name": dest["name"],
                        "dest_lat": dest["lat"],
                        "dest_lon": dest["lon"],
                    }
            with self._lock:
                for cs, _, _, _ in planes[:50]:
                    if cs in resolved:
                        self._cache[cs] = (now + self.KNOWN_TTL, resolved[cs])
                    else:
                        self._cache[cs] = (now + self.UNKNOWN_TTL, None)
        except Exception:
            with self._lock:
                for cs, _, _, _ in planes[:50]:
                    self._cache[cs] = (now + 120.0, None)
        return resolved

    def _drain_pending(self) -> None:
        try:
            while True:
                now = self._clock()
                wait = self.MIN_FETCH_GAP - (now - self._last_fetch)
                if wait > 0:
                    time.sleep(min(wait, self.MIN_FETCH_GAP))
                with self._lock:
                    if not self._pending:
                        self._worker_active = False
                        return
                    batch = [(cs, la, lo, hdg) for cs, (la, lo, hdg) in list(self._pending.items())[:50]]
                    for cs, _, _, _ in batch:
                        self._pending.pop(cs, None)
                    self._last_fetch = self._clock()
                self.resolve_batch_now(batch)
        finally:
            with self._lock:
                self._worker_active = False


def _num(val: Any) -> float | None:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    f = float(val)
    return f if math.isfinite(f) else None


def parse_readsb_remote(payload: dict[str, Any], source_name: str = "adsb.lol") -> list[dict[str, Any]]:
    """Parse adsb.lol / adsb.fi readsb v2/v3 JSON ('ac' array)."""
    rows: list[dict[str, Any]] = []
    for r in (payload or {}).get("ac") or []:
        if not isinstance(r, dict):
            continue
        hex_id = str(r.get("hex") or "").strip().upper().lstrip("~")
        if not hex_id:
            continue
        lat = _num(r.get("lat"))
        lon = _num(r.get("lon"))
        alt = _num(r.get("alt_baro"))
        if alt is None:
            alt = _num(r.get("alt_geom"))
        if lat is None or lon is None or alt is None:
            continue
        seen_pos = _num(r.get("seen_pos"))
        if seen_pos is not None and seen_pos > 60.0:
            continue
        vrate = _num(r.get("baro_rate"))
        if vrate is None:
            vrate = _num(r.get("geom_rate")) or 0.0
        mlat_field = r.get("mlat")
        is_mlat = bool(isinstance(mlat_field, list) and len(mlat_field) > 0) or str(r.get("type", "")).lower() == "mlat"
        rows.append({
            "hex": hex_id,
            "callsign": str(r.get("flight") or "").strip(),
            "lat": lat,
            "lon": lon,
            "altitude": int(alt),
            "speed": _num(r.get("gs")) or 0.0,
            "heading": _num(r.get("track")) or 0.0,
            "vert_rate": int(vrate),
            "squawk": str(r.get("squawk") or "").strip(),
            "aircraft_type": str(r.get("t") or "").strip(),
            "category": str(r.get("category") or "").strip().upper(),
            "registration": str(r.get("r") or "").strip(),
            "airline": "",
            "origin_iata": "",
            "dest_iata": "",
            "seen": _num(r.get("seen")) or 0.0,
            "pos_age": seen_pos if seen_pos is not None else 0.0,
            "mlat": is_mlat,
            "source": source_name,
        })
    return rows


def wmo_code_to_condition(code: int | None, cloud_pct: float) -> str:
    if code is None:
        return "overcast" if cloud_pct > 75 else ("partlycloudy" if cloud_pct > 25 else "clear")
    if code in (0, 1):
        return "clear"
    if code == 2:
        return "partlycloudy"
    if code == 3:
        return "overcast"
    if code in (45, 48):
        return "fog"
    if code in (51, 53, 55, 61, 63, 65, 80, 81, 82):
        return "rainy"
    if code in (71, 73, 75, 77, 85, 86):
        return "snowy"
    if code in (95, 96, 99):
        return "lightning-rainy"
    return "partlycloudy"


class RemoteSkyProvider:
    """Geocodes addresses and fetches cached live remote ADS-B + Open-Meteo weather."""

    def __init__(self, http_get=_http_get_json, clock=time.time):
        self._http_get = http_get
        self._clock = clock
        self._lock = threading.Lock()
        self._adsb_cache: dict[tuple[float, float, int], tuple[float, str, list[dict[str, Any]]]] = {}
        self._weather_cache: dict[tuple[float, float], tuple[float, dict[str, Any]]] = {}

    def geocode(self, query: str) -> list[dict[str, Any]]:
        q = (query or "").strip()
        if not q:
            return []

        # Direct "lat, lon" coordinate input
        m = _LATLON_RE.match(q)
        if m:
            lat = float(m.group(1))
            lon = float(m.group(2))
            if -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0:
                label = f"{lat:.4f}, {lon:.4f}"
                return [{"label": label, "display_name": label, "lat": lat, "lon": lon}]

        encoded = urllib.parse.urlencode({"q": q, "format": "jsonv2", "limit": "5", "addressdetails": "1"})
        url = f"https://nominatim.openstreetmap.org/search?{encoded}"
        raw = self._http_get(url, 6.0)
        results: list[dict[str, Any]] = []
        if not isinstance(raw, list):
            return results
        for item in raw:
            if not isinstance(item, dict):
                continue
            try:
                lat = float(item["lat"])
                lon = float(item["lon"])
            except (KeyError, TypeError, ValueError):
                continue
            display = str(item.get("display_name") or "").strip()
            addr = item.get("address") if isinstance(item.get("address"), dict) else {}
            short_parts = [
                str(item.get("name") or "").strip(),
                str(addr.get("city") or addr.get("town") or addr.get("village") or addr.get("county") or "").strip(),
                str(addr.get("state") or addr.get("country") or "").strip(),
            ]
            # Deduplicate consecutive identical tokens
            dedup: list[str] = []
            for p in short_parts:
                if p and p not in dedup:
                    dedup.append(p)
            label = ", ".join(dedup[:2]) if dedup else display.split(",")[0]
            results.append({
                "label": label[:48],
                "display_name": display,
                "lat": round(lat, 5),
                "lon": round(lon, 5),
            })
        return results

    def fetch_aircraft(self, lat: float, lon: float, radius_mi: float) -> tuple[str, list[dict[str, Any]]]:
        """Fetch live aircraft around (lat, lon) with 8-second cell cache."""
        snapped_lat = round(lat, 2)
        snapped_lon = round(lon, 2)
        nm = max(5, min(200, math.ceil(radius_mi / MI_PER_NM)))
        key = (snapped_lat, snapped_lon, nm)
        now = self._clock()

        with self._lock:
            cached = self._adsb_cache.get(key)
            if cached and (now - cached[0]) < 8.0:
                age_delta = max(0.0, now - cached[0])
                aged = [
                    {
                        **row,
                        "pos_age": round(float(row.get("pos_age") or 0.0) + age_delta, 1),
                        "seen": round(float(row.get("seen") or 0.0) + age_delta, 1),
                    }
                    for row in cached[2]
                ]
                return cached[1], aged

        last_err: Exception | None = None
        for name, build_url in ADSB_SOURCES:
            try:
                payload = self._http_get(build_url(snapped_lat, snapped_lon, nm), 5.0)
                rows = parse_readsb_remote(payload, source_name=name)
                with self._lock:
                    self._adsb_cache[key] = (now, name, rows)
                return name, list(rows)
            except Exception as exc:
                last_err = exc

        # Serve slightly stale cache if upstream momentarily blips
        with self._lock:
            cached = self._adsb_cache.get(key)
            if cached and (now - cached[0]) < 45.0:
                age_delta = max(0.0, now - cached[0])
                aged = [
                    {
                        **row,
                        "pos_age": round(float(row.get("pos_age") or 0.0) + age_delta, 1),
                        "seen": round(float(row.get("seen") or 0.0) + age_delta, 1),
                    }
                    for row in cached[2]
                ]
                return cached[1], aged

        raise last_err or RuntimeError("Remote ADS-B sources unavailable")

    def fetch_weather(self, lat: float, lon: float) -> dict[str, Any] | None:
        """Fetch live cloud cover, wind speed, temperature, and ground elevation via Open-Meteo (5-min cache)."""
        key = (round(lat, 2), round(lon, 2))
        now = self._clock()
        with self._lock:
            cached = self._weather_cache.get(key)
            if cached and (now - cached[0]) < 300.0:
                return dict(cached[1])

        url = (
            "https://api.open-meteo.com/v1/forecast"
            f"?latitude={lat:.4f}&longitude={lon:.4f}"
            "&current=cloud_cover,wind_speed_10m,weather_code,temperature_2m"
            "&wind_speed_unit=kn&temperature_unit=fahrenheit"
        )
        try:
            data = self._http_get(url, 4.5)
            if not isinstance(data, dict):
                return None
            cur = data.get("current") if isinstance(data.get("current"), dict) else {}
            cloud_pct = float(cur.get("cloud_cover") if cur.get("cloud_cover") is not None else 25.0)
            wmo = int(cur["weather_code"]) if cur.get("weather_code") is not None else None
            elev_m = float(data.get("elevation") or 0.0)
            result = {
                "condition": wmo_code_to_condition(wmo, cloud_pct),
                "cloud_cover": round(max(0.0, min(1.0, cloud_pct / 100.0)), 3),
                "wind_kt": round(float(cur.get("wind_speed_10m") or 10.0), 1),
                "temp_f": round(float(cur["temperature_2m"]), 1) if cur.get("temperature_2m") is not None else None,
                "elev_ft": round(elev_m * METERS_TO_FEET, 1),
            }
            with self._lock:
                self._weather_cache[key] = (now, result)
            return dict(result)
        except Exception:
            return None
