"""Remote sky replication: address geocoding (Nominatim), live ADS-B (adsb.lol/adsb.fi), and live weather (Open-Meteo)."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
import math
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

USER_AGENT = "SkyProjector/1.0 (+https://github.com/robertegardner/sky-projector)"
MI_PER_NM = 1.15078
METERS_TO_FEET = 3.28084

ADSB_SOURCES = (
    ("adsb.lol", lambda la, lo, nm: f"https://api.adsb.lol/v2/point/{la:.4f}/{lo:.4f}/{nm}"),
    ("adsb.fi", lambda la, lo, nm: f"https://opendata.adsb.fi/api/v3/lat/{la:.4f}/lon/{lo:.4f}/dist/{nm}"),
)

_LATLON_RE = re.compile(r"^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$")
_AIRLINE_CS_RE = re.compile(r"^[A-Z]{3}\d{1,4}[A-Z]{0,2}$")
_IATA_RE = re.compile(r"^[A-Z0-9]{3,4}$")
ADSBDB_CALLSIGN_URL = "https://api.adsbdb.com/v0/callsign/{}"
# adsb.im /api documentation requires plain HTTP + >=30s batching interval
ROUTESET_URL = "http://adsb.im/api/0/routeset"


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


def _approx_miles(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp * 0.5) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl * 0.5) ** 2
    return 3958.8 * 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


class RouteResolver:
    """Fast dual-source route resolver:
    1. Primary: https://api.adsbdb.com/v0/callsign/{cs} (instant HTTPS, includes airline + airport municipality/coords)
    2. Fallback: http://adsb.im/api/0/routeset (compliant plain-HTTP batched >=32s interval for multi-leg regional flights)
    """

    KNOWN_TTL = 8 * 3600.0
    UNKNOWN_TTL = 1800.0
    ERROR_RETRY_TTL = 45.0
    MIN_ROUTESET_GAP = 32.0

    def __init__(self, http_post=None, http_get=None, clock=time.time):
        # If caller injected a custom http_post mock without http_get (unit tests), disable live adsbdb network default
        if http_post is not None and http_get is None:
            self._http_get = None
        else:
            self._http_get = http_get or _http_get_json
        self._http_post = http_post or _http_post_json
        self._clock = clock
        self._lock = threading.Lock()
        self._update_event = threading.Event()
        # callsign -> (expires_at, route_dict_or_None)
        self._cache: dict[str, tuple[float, dict[str, Any] | None]] = {}
        self._pending: dict[str, tuple[float, float, float | None]] = {}
        self._worker_active = False
        self._last_routeset_fetch = 0.0

    @staticmethod
    def _apply_route(ac: dict[str, Any], route: dict[str, Any]) -> None:
        ac["origin_iata"] = ac.get("origin_iata") or route.get("origin_iata", "")
        ac["origin_name"] = ac.get("origin_name") or route.get("origin_name", "")
        ac["origin_lat"] = ac.get("origin_lat") if ac.get("origin_lat") is not None else route.get("origin_lat")
        ac["origin_lon"] = ac.get("origin_lon") if ac.get("origin_lon") is not None else route.get("origin_lon")
        ac["dest_iata"] = ac.get("dest_iata") or route.get("dest_iata", "")
        ac["dest_name"] = ac.get("dest_name") or route.get("dest_name", "")
        ac["dest_lat"] = ac.get("dest_lat") if ac.get("dest_lat") is not None else route.get("dest_lat")
        ac["dest_lon"] = ac.get("dest_lon") if ac.get("dest_lon") is not None else route.get("dest_lon")
        if route.get("airline") and not ac.get("airline"):
            ac["airline"] = route["airline"]

    def enrich_sync_and_queue(self, aircraft: list[dict[str, Any]], wait_initial_sec: float = 0.70) -> None:
        """Apply cached routes immediately; queue uncached callsigns and briefly await initial fast adsbdb hits."""
        now = self._clock()
        newly_queued = False
        any_cached_hit = False
        need_enrichment: list[tuple[dict[str, Any], str]] = []

        with self._lock:
            for ac in aircraft:
                if (
                    ac.get("origin_iata")
                    and ac.get("dest_iata")
                    and ac.get("dest_lat") is not None
                    and ac.get("dest_lon") is not None
                ):
                    any_cached_hit = True
                    continue
                cs = str(ac.get("callsign") or "").strip().upper()
                if not _AIRLINE_CS_RE.match(cs):
                    continue
                cached = self._cache.get(cs)
                if cached and now < cached[0]:
                    if cached[1]:
                        self._apply_route(ac, cached[1])
                        any_cached_hit = True
                    continue
                lat = _num(ac.get("lat"))
                lon = _num(ac.get("lon"))
                if lat is not None and lon is not None:
                    self._pending[cs] = (lat, lon, _num(ac.get("heading")))
                    need_enrichment.append((ac, cs))
                    newly_queued = True

            if newly_queued:
                self._update_event.clear()
                if not self._worker_active:
                    self._worker_active = True
                    threading.Thread(target=self._drain_pending, daemon=True, name="route-resolver").start()

        # On first sight of uncached callsigns, wait briefly (~0.7s max) so fast parallel adsbdb HTTPS lookups
        # populate routes on the VERY FIRST sky response without blocking steady-state polling!
        if newly_queued and not any_cached_hit and wait_initial_sec > 0 and self._http_get is not None:
            self._update_event.wait(timeout=wait_initial_sec)
            now2 = self._clock()
            with self._lock:
                for ac, cs in need_enrichment:
                    cached = self._cache.get(cs)
                    if cached and now2 < cached[0] and cached[1]:
                        self._apply_route(ac, cached[1])

    def _lookup_adsbdb_one(
        self, cs: str, la: float, lo: float, hdg: float | None
    ) -> tuple[str, str, dict[str, Any] | None]:
        """Return (callsign, status, route_or_None) where status is 'hit' | 'miss' | 'err'."""
        if self._http_get is None:
            return cs, "miss", None
        url = ADSBDB_CALLSIGN_URL.format(urllib.parse.quote(cs, safe=""))
        try:
            data = self._http_get(url, 3.5)
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return cs, "miss", None
            return cs, "err", None
        except Exception:
            return cs, "err", None

        fr = ((data or {}).get("response") or {}).get("flightroute") if isinstance(data, dict) else None
        if not isinstance(fr, dict):
            return cs, "miss", None
        orig = fr.get("origin") or {}
        dest = fr.get("destination") or {}
        airline = (fr.get("airline") or {}).get("name") or ""

        o_code = str(orig.get("iata_code") or orig.get("icao_code") or "").strip().upper()
        d_code = str(dest.get("iata_code") or dest.get("icao_code") or "").strip().upper()
        o_lat = _num(orig.get("latitude"))
        o_lon = _num(orig.get("longitude"))
        d_lat = _num(dest.get("latitude"))
        d_lon = _num(dest.get("longitude"))
        if not o_code or not d_code or o_lat is None or o_lon is None or d_lat is None or d_lon is None:
            return cs, "miss", None

        o_name = str(orig.get("municipality") or orig.get("name") or "").strip()[:36]
        d_name = str(dest.get("municipality") or dest.get("name") or "").strip()[:36]

        # Check if an en-route aircraft (>45 mi from both endpoints) is clearly flying the opposite return leg
        if hdg is not None and _approx_miles(la, lo, o_lat, o_lon) > 45.0 and _approx_miles(la, lo, d_lat, d_lon) > 45.0:
            to_dest = _bearing_deg(la, lo, d_lat, d_lon)
            to_orig = _bearing_deg(la, lo, o_lat, o_lon)
            if _angle_diff_deg(hdg, to_dest) > 115.0 and _angle_diff_deg(hdg, to_orig) < 55.0:
                return cs, "miss", None

        return cs, "hit", {
            "origin_iata": o_code,
            "origin_name": o_name,
            "origin_lat": o_lat,
            "origin_lon": o_lon,
            "dest_iata": d_code,
            "dest_name": d_name,
            "dest_lat": d_lat,
            "dest_lon": d_lon,
            "airline": str(airline).strip(),
        }

    def resolve_batch_now(self, planes: list[tuple[str, float, float, float | None]]) -> dict[str, dict[str, Any]]:
        """Synchronously resolve a batch of (callsign, lat, lon, heading) via adsbdb + compliant HTTP adsb.im."""
        if not planes:
            return {}
        batch = planes[:30]
        hdg_by_cs = {cs: (la, lo, hdg) for cs, la, lo, hdg in batch}
        now = self._clock()
        resolved: dict[str, dict[str, Any]] = {}
        needs_routeset: list[tuple[str, float, float, float | None]] = []
        transient_err: set[str] = set()

        # 1. Fast concurrent HTTPS lookups via api.adsbdb.com
        if self._http_get is not None:
            with ThreadPoolExecutor(max_workers=4) as pool:
                futures = [pool.submit(self._lookup_adsbdb_one, cs, la, lo, hdg) for cs, la, lo, hdg in batch]
                for fut in futures:
                    cs, status, route = fut.result()
                    if status == "hit" and route is not None:
                        resolved[cs] = route
                    else:
                        if status == "err":
                            transient_err.add(cs)
                        la, lo, hdg = hdg_by_cs[cs]
                        needs_routeset.append((cs, la, lo, hdg))
        else:
            needs_routeset = list(batch)

        # 2. Compliant plain-HTTP adsb.im /api/0/routeset fallback (throttled to >=32s between POSTs)
        can_call_routeset = (
            self._http_get is None
            or self._last_routeset_fetch == 0.0
            or (now - self._last_routeset_fetch) >= self.MIN_ROUTESET_GAP
        )
        if needs_routeset and can_call_routeset:
            self._last_routeset_fetch = now
            payload = {"planes": [{"callsign": cs, "lat": la, "lng": lo} for cs, la, lo, _ in needs_routeset]}
            try:
                data = self._http_post(ROUTESET_URL, payload, 6.0)
                if isinstance(data, list):
                    for item in data:
                        if not isinstance(item, dict) or item.get("plausible") is False:
                            continue
                        cs = str(item.get("callsign") or "").strip().upper()
                        if cs not in hdg_by_cs or cs in resolved:
                            continue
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
            except Exception:
                for cs, _, _, _ in needs_routeset:
                    transient_err.add(cs)

        with self._lock:
            for cs, _, _, _ in batch:
                if cs in resolved:
                    self._cache[cs] = (now + self.KNOWN_TTL, resolved[cs])
                elif cs in transient_err or (cs not in resolved and not can_call_routeset):
                    self._cache[cs] = (now + self.ERROR_RETRY_TTL, None)
                else:
                    self._cache[cs] = (now + self.UNKNOWN_TTL, None)
        self._update_event.set()
        return resolved

    def _drain_pending(self) -> None:
        try:
            while True:
                with self._lock:
                    if not self._pending:
                        self._worker_active = False
                        return
                    batch = [(cs, la, lo, hdg) for cs, (la, lo, hdg) in list(self._pending.items())[:24]]
                    for cs, _, _, _ in batch:
                        self._pending.pop(cs, None)
                self.resolve_batch_now(batch)
                time.sleep(0.15)
        finally:
            with self._lock:
                self._worker_active = False
            self._update_event.set()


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
