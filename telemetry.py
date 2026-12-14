"""Multi-source ADS-B & robertegardner/flights Matrix Server telemetry aggregator."""

from __future__ import annotations

import json
import math
import socket
import threading
import time
import urllib.error
import urllib.request
from typing import Any

from airports_data import find_nearest_airport
from astronomy import (
    apply_time_override,
    bearing_deg,
    elevation_deg,
    haversine_miles,
    latlon_alt_to_enu_meters,
    solar_position,
)
from remote_sky import RemoteSkyProvider, RouteResolver

HTTP_SUFFIXES = (
    "/data/aircraft.json",
    "/tar1090/data/aircraft.json",
    "/skyaware/data/aircraft.json",
    "/dump1090-fa/data/aircraft.json",
)


def normalize_url(raw: str) -> str:
    s = (raw or "").strip().rstrip("/")
    if not s:
        return ""
    if not s.startswith(("http://", "https://")):
        s = "http://" + s
    return s


def http_get_json(url: str, headers: dict[str, str] | None = None, timeout: float = 4.0) -> Any:
    req = urllib.request.Request(url, headers=headers or {}, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw)


def parse_sbs_line(line: str, is_mlat: bool = False) -> dict[str, Any] | None:
    """Parse one BaseStation / SBS CSV message (MSG,1/3/4/5/6)."""
    s = line.strip()
    if not s.startswith("MSG,"):
        return None
    parts = s.split(",")
    if len(parts) < 22:
        return None
    msg_type = parts[1].strip()
    hex_id = parts[4].strip().upper()
    if not hex_id:
        return None

    rec: dict[str, Any] = {"hex": hex_id, "mlat": is_mlat}
    try:
        if msg_type == "1":
            cs = parts[10].strip()
            if cs:
                rec["callsign"] = cs
        elif msg_type == "3":
            if parts[10].strip():
                rec["callsign"] = parts[10].strip()
            if parts[11].strip():
                rec["altitude"] = int(float(parts[11].strip()))
            if parts[12].strip():
                rec["speed"] = float(parts[12].strip())
            if parts[13].strip():
                rec["heading"] = float(parts[13].strip())
            if parts[14].strip() and parts[15].strip():
                rec["lat"] = float(parts[14].strip())
                rec["lon"] = float(parts[15].strip())
            if parts[16].strip():
                rec["vert_rate"] = int(float(parts[16].strip()))
            if parts[17].strip():
                rec["squawk"] = parts[17].strip()
        elif msg_type == "4":
            if parts[12].strip():
                rec["speed"] = float(parts[12].strip())
            if parts[13].strip():
                rec["heading"] = float(parts[13].strip())
            if parts[16].strip():
                rec["vert_rate"] = int(float(parts[16].strip()))
        elif msg_type == "5":
            if parts[11].strip():
                rec["altitude"] = int(float(parts[11].strip()))
        elif msg_type == "6":
            rec["squawk"] = parts[17].strip()
            rec["_clear_squawk"] = parts[17].strip() == ""
        else:
            return None
    except ValueError:
        return None
    return rec


class SbsStore:
    """Thread-safe incremental aircraft table fed by SBS TCP streams."""

    def __init__(self, max_seen_sec: float = 60.0, max_pos_age_sec: float = 45.0):
        self.max_seen_sec = max_seen_sec
        self.max_pos_age_sec = max_pos_age_sec
        self._lock = threading.Lock()
        self._aircraft: dict[str, dict[str, Any]] = {}

    def upsert(self, rec: dict[str, Any], now: float | None = None) -> None:
        ts = time.time() if now is None else now
        hex_id = rec["hex"].upper()
        with self._lock:
            cur = self._aircraft.get(hex_id)
            if cur is None:
                cur = {
                    "hex": hex_id,
                    "callsign": "",
                    "lat": None,
                    "lon": None,
                    "altitude": None,
                    "speed": None,
                    "heading": None,
                    "vert_rate": 0,
                    "squawk": "",
                    "aircraft_type": "",
                    "registration": "",
                    "airline": "",
                    "origin_iata": "",
                    "dest_iata": "",
                    "mlat": False,
                    "source": "sbs",
                    "_last_seen": ts,
                    "_last_pos": 0.0,
                }
                self._aircraft[hex_id] = cur

            cur["_last_seen"] = ts
            if rec.get("callsign"):
                cur["callsign"] = rec["callsign"]
            if rec.get("altitude") is not None:
                cur["altitude"] = rec["altitude"]
            if rec.get("speed") is not None:
                cur["speed"] = rec["speed"]
            if rec.get("heading") is not None:
                cur["heading"] = rec["heading"]
            if rec.get("vert_rate") is not None:
                cur["vert_rate"] = rec["vert_rate"]
            if rec.get("lat") is not None and rec.get("lon") is not None:
                cur["lat"] = rec["lat"]
                cur["lon"] = rec["lon"]
                cur["_last_pos"] = ts
            if rec.get("_clear_squawk"):
                cur["squawk"] = ""
            elif rec.get("squawk"):
                cur["squawk"] = rec["squawk"]
            if rec.get("mlat"):
                cur["mlat"] = True
                cur["source"] = "mlat"

    def snapshot(self, now: float | None = None) -> list[dict[str, Any]]:
        ts = time.time() if now is None else now
        out: list[dict[str, Any]] = []
        with self._lock:
            stale = []
            for hex_id, ac in self._aircraft.items():
                seen_age = max(0.0, ts - ac["_last_seen"])
                if seen_age > self.max_seen_sec:
                    stale.append(hex_id)
                    continue
                if ac["lat"] is None or ac["lon"] is None:
                    continue
                pos_age = max(0.0, ts - ac["_last_pos"])
                if pos_age > self.max_pos_age_sec:
                    continue
                item = dict(ac)
                item["seen"] = round(seen_age, 1)
                item["pos_age"] = round(pos_age, 1)
                item.pop("_last_seen", None)
                item.pop("_last_pos", None)
                out.append(item)
            for hex_id in stale:
                self._aircraft.pop(hex_id, None)
        return out


class SbsTcpReader:
    """Background daemon reading a BaseStation/SBS TCP stream with auto-reconnect."""

    def __init__(self, store: SbsStore, is_mlat: bool = False):
        self.store = store
        self.is_mlat = is_mlat
        self._lock = threading.Lock()
        self._target: tuple[str, int] = ("", 0)
        self._running = False
        self._connected = False
        self._last_error = ""
        self._thread: threading.Thread | None = None

    def configure(self, host: str, port: int) -> None:
        host = (host or "").strip()
        port = int(port or 0)
        with self._lock:
            if (host, port) == self._target and self._running:
                return
            self._target = (host, port)
            if not host or port <= 0:
                self._running = False
                self._connected = False
                return
            if not self._running:
                self._running = True
                self._thread = threading.Thread(
                    target=self._loop,
                    daemon=True,
                    name=f"sbs-{'mlat' if self.is_mlat else 'adsb'}",
                )
                self._thread.start()

    @property
    def connected(self) -> bool:
        return self._connected

    def stop(self) -> None:
        with self._lock:
            self._running = False

    def _loop(self) -> None:
        while True:
            with self._lock:
                if not self._running:
                    self._connected = False
                    return
                host, port = self._target
            if not host or port <= 0:
                self._connected = False
                time.sleep(2.0)
                continue
            try:
                with socket.create_connection((host, port), timeout=5.0) as sock:
                    sock.settimeout(15.0)
                    self._connected = True
                    self._last_error = ""
                    buf = ""
                    while True:
                        with self._lock:
                            if not self._running or (host, port) != self._target:
                                break
                        chunk = sock.recv(4096).decode("utf-8", errors="replace")
                        if not chunk:
                            break
                        buf += chunk
                        while "\n" in buf:
                            line, buf = buf.split("\n", 1)
                            rec = parse_sbs_line(line, is_mlat=self.is_mlat)
                            if rec is not None:
                                self.store.upsert(rec)
            except Exception as exc:
                self._connected = False
                self._last_error = str(exc)
                time.sleep(4.0)


_LINK_SOURCE_TYPES = frozenset({
    "adsb_icao",
    "adsb_icao_nt",
    "adsr_icao",
    "tisb_icao",
    "adsb_other",
    "adsr_other",
    "tisb_other",
    "tisb_trackfile",
    "mlat",
    "mode_s",
    "mode_ac",
    "other",
    "unknown",
})


def _angle_diff_deg(a: float, b: float) -> float:
    return abs((((a - b) % 360.0) + 540.0) % 360.0 - 180.0)


def _cross_track_miles(lat: float, lon: float, lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r_mi = 3958.8
    d13 = haversine_miles(lat1, lon1, lat, lon) / r_mi
    th13 = math.radians(bearing_deg(lat1, lon1, lat, lon))
    th12 = math.radians(bearing_deg(lat1, lon1, lat2, lon2))
    return abs(math.asin(max(-1.0, min(1.0, math.sin(d13) * math.sin(th13 - th12)))) * r_mi)


def is_route_plausible(ac: dict[str, Any], obs_lat: float, obs_lon: float) -> bool:
    """Reject wrong-leg scheduled callsign routes while preserving terminal downwind/STAR approach vectors."""
    lat = ac.get("lat")
    lon = ac.get("lon")
    dlat = ac.get("dest_lat")
    dlon = ac.get("dest_lon")
    if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
        return True
    if not isinstance(dlat, (int, float)) or not isinstance(dlon, (int, float)):
        return True

    olat = ac.get("origin_lat")
    olon = ac.get("origin_lon")
    has_orig = isinstance(olat, (int, float)) and isinstance(olon, (int, float))

    dist_dest = haversine_miles(lat, lon, float(dlat), float(dlon))
    dist_orig = haversine_miles(lat, lon, float(olat), float(olon)) if has_orig else 9999.0

    # Within 40 miles of origin or destination airport, ATC SID/STAR/downwind vectors can point any heading!
    if dist_dest < 40.0 or dist_orig < 40.0:
        return True

    near_dest = dist_dest < 90.0
    near_orig = has_orig and dist_orig < 90.0
    if not near_dest and not near_orig and has_orig:
        if _cross_track_miles(lat, lon, float(olat), float(olon), float(dlat), float(dlon)) > 240.0:
            return False

    hdg = ac.get("heading")
    if isinstance(hdg, (int, float)) and has_orig:
        dest_brg = bearing_deg(lat, lon, float(dlat), float(dlon))
        orig_brg = bearing_deg(lat, lon, float(olat), float(olon))
        if _angle_diff_deg(float(hdg), dest_brg) > 105.0 and _angle_diff_deg(float(hdg), orig_brg) <= 65.0:
            return False

    return True


def clean_aircraft_type(raw: Any) -> str:
    """Return a clean ICAO/model type string, rejecting readsb link-type tokens like 'adsb_icao'."""
    val = str(raw or "").strip()
    if not val or val.lower() in _LINK_SOURCE_TYPES:
        return ""
    return val


def parse_dump1090_payload(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """Parse dump1090 / readsb / tar1090 / skyaware aircraft.json."""
    out: list[dict[str, Any]] = []
    for r in payload.get("aircraft") or []:
        if not isinstance(r, dict):
            continue
        hex_id = str(r.get("hex") or "").strip().upper()
        if not hex_id:
            continue
        lat = r.get("lat")
        lon = r.get("lon")
        if lat is None or lon is None:
            continue
        alt_raw = r.get("alt_baro")
        if alt_raw is None:
            alt_raw = r.get("altitude")
        if alt_raw == "ground":
            alt = 0
        else:
            try:
                alt = int(float(alt_raw)) if alt_raw is not None else None
            except (TypeError, ValueError):
                alt = None

        mlat_list = r.get("mlat")
        is_mlat = bool(isinstance(mlat_list, list) and len(mlat_list) > 0) or str(r.get("type", "")).lower() == "mlat"
        ac_type = clean_aircraft_type(r.get("t")) or clean_aircraft_type(r.get("aircraft_type"))

        out.append({
            "hex": hex_id,
            "callsign": str(r.get("flight") or r.get("callsign") or "").strip(),
            "lat": float(lat),
            "lon": float(lon),
            "altitude": alt,
            "speed": float(r["gs"]) if r.get("gs") is not None else (float(r["speed"]) if r.get("speed") is not None else None),
            "heading": float(r["track"]) if r.get("track") is not None else None,
            "vert_rate": int(float(r["baro_rate"])) if r.get("baro_rate") is not None else int(float(r.get("vert_rate") or 0)),
            "squawk": str(r.get("squawk") or "").strip(),
            "aircraft_type": ac_type,
            "category": str(r.get("category") or "").strip().upper(),
            "registration": str(r.get("r") or "").strip(),
            "airline": "",
            "origin_iata": "",
            "dest_iata": "",
            "seen": float(r.get("seen") or 0.0),
            "pos_age": float(r.get("seen_pos") or r.get("seen") or 0.0),
            "mlat": is_mlat,
            "source": "mlat" if is_mlat else "http",
        })
    return out


def fetch_dump1090_url(raw_url: str, timeout: float = 3.5) -> list[dict[str, Any]]:
    norm = normalize_url(raw_url)
    if not norm:
        return []
    candidates = [norm] if norm.lower().endswith(".json") else [norm + suf for suf in HTTP_SUFFIXES]
    last_err: Exception | None = None
    for url in candidates:
        try:
            data = http_get_json(url, timeout=timeout)
            if isinstance(data, dict) and "aircraft" in data:
                return parse_dump1090_payload(data)
        except Exception as exc:
            last_err = exc
    if last_err:
        raise last_err
    return []


def merge_aircraft(primary: dict[str, Any], secondary: dict[str, Any]) -> dict[str, Any]:
    """Merge two records for the same ICAO hex, keeping enriched routes and fresher kinematics."""
    p_age = float(primary.get("pos_age") or 0.0)
    s_age = float(secondary.get("pos_age") or 0.0)
    fresher = secondary if (s_age < p_age and secondary.get("lat") is not None) else primary
    other = primary if fresher is secondary else secondary

    out = dict(fresher)
    out["aircraft_type"] = (
        clean_aircraft_type(out.get("aircraft_type"))
        or clean_aircraft_type(primary.get("aircraft_type"))
        or clean_aircraft_type(secondary.get("aircraft_type"))
    )
    for k in ("callsign", "category", "registration", "airline", "origin_iata", "origin_name", "dest_iata", "dest_name", "squawk"):
        if not out.get(k):
            out[k] = primary.get(k) or secondary.get(k) or ""
    for k in ("altitude", "speed", "heading", "vert_rate", "origin_lat", "origin_lon", "dest_lat", "dest_lon"):
        if out.get(k) is None:
            out[k] = other.get(k)
    out["mlat"] = bool(primary.get("mlat") or secondary.get("mlat"))
    if primary.get("source") == "matrix" or secondary.get("source") == "matrix":
        out["source"] = "matrix"
    return out


def weather_to_cloud_cover(weather_data: dict[str, Any] | None, override: str) -> dict[str, Any]:
    """Translate robertegardner/flights /api/weather into normalized cloud & wind shader uniforms."""
    if override == "clear":
        return {"condition": "clear", "cloud_cover": 0.08, "wind_kt": 8.0, "temp_f": None}
    if override == "partly":
        return {"condition": "partlycloudy", "cloud_cover": 0.42, "wind_kt": 14.0, "temp_f": None}
    if override == "overcast":
        return {"condition": "cloudy", "cloud_cover": 0.85, "wind_kt": 18.0, "temp_f": None}

    if not weather_data:
        return {"condition": "partlycloudy", "cloud_cover": 0.28, "wind_kt": 10.0, "temp_f": None}

    cond = str(weather_data.get("condition") or weather_data.get("state") or "").lower()
    mapping = {
        "sunny": 0.05,
        "clear-night": 0.05,
        "clear": 0.06,
        "partlycloudy": 0.42,
        "partly_cloudy": 0.42,
        "cloudy": 0.78,
        "overcast": 0.88,
        "fog": 0.82,
        "rainy": 0.90,
        "pouring": 0.95,
        "lightning": 0.95,
        "lightning-rainy": 0.95,
        "snowy": 0.88,
        "windy": 0.35,
    }
    cover = mapping.get(cond, 0.30)
    wind = float(weather_data.get("wind_speed") or weather_data.get("wind_mph") or 10.0)
    temp = weather_data.get("temp") or weather_data.get("temperature")
    return {"condition": cond or "clear", "cloud_cover": cover, "wind_kt": wind, "temp_f": temp}


class TelemetryEngine:
    """Polls Matrix Server + direct feeders and maintains a live sky snapshot."""

    def __init__(
        self,
        config_store,
        on_snapshot=None,
        remote_sky: RemoteSkyProvider | None = None,
        route_resolver: RouteResolver | None = None,
    ):
        self.config_store = config_store
        self.on_snapshot = on_snapshot
        self.remote_sky = remote_sky or RemoteSkyProvider()
        self.route_resolver = route_resolver or RouteResolver()
        self.sbs_store = SbsStore()
        self.sbs_reader = SbsTcpReader(self.sbs_store, is_mlat=False)
        self.mlat_reader = SbsTcpReader(self.sbs_store, is_mlat=True)

        self._lock = threading.Lock()
        self._running = False
        self._thread: threading.Thread | None = None
        self._weather_cache: dict[str, Any] | None = None
        self._weather_fetched_at = 0.0
        self._calibration_until = 0.0
        self._calibration_started_at = 0.0
        self._calibration_mode = "optics"
        self._latest_snapshot: dict[str, Any] = self._empty_snapshot()

    def _empty_snapshot(self) -> dict[str, Any]:
        cfg = self.config_store.get()
        obs = cfg["observer"]
        vp = cfg["viewpoint"]
        solar = apply_time_override(solar_position(obs["lat"], obs["lon"]), cfg["projector"]["time_override"])
        return {
            "ts": time.time(),
            "status": "STARTING",
            "sources": [],
            "errors": [],
            "observer": obs,
            "viewpoint": vp,
            "astronomy": solar,
            "weather": weather_to_cloud_cover(None, cfg["projector"]["cloud_override"]),
            "projector": cfg["projector"],
            "calibration_active": False,
            "count": 0,
            "aircraft": [],
        }

    def start(self) -> None:
        with self._lock:
            if self._running:
                return
            self._running = True
        self._thread = threading.Thread(target=self._poll_loop, daemon=True, name="sky-telemetry")
        self._thread.start()

    def stop(self) -> None:
        with self._lock:
            self._running = False
        self.sbs_reader.stop()
        self.mlat_reader.stop()

    def set_calibration_flight(self, enabled: bool, duration_sec: float = 90.0, mode: str = "optics") -> bool:
        now = time.time()
        with self._lock:
            if enabled:
                self._calibration_started_at = now
                self._calibration_until = now + duration_sec
                self._calibration_mode = "landing" if mode == "landing" else "optics"
            else:
                self._calibration_until = 0.0
        self.poll_once()
        return enabled

    def latest(self) -> dict[str, Any]:
        with self._lock:
            return dict(self._latest_snapshot)

    def test_matrix(self, url: str, api_key: str) -> dict[str, Any]:
        norm = normalize_url(url)
        if not norm:
            return {"ok": False, "error": "Matrix server URL is empty"}
        headers = {"X-API-Key": api_key.strip()} if api_key.strip() else {}
        try:
            data = http_get_json(f"{norm}/api/status", headers=headers, timeout=4.0)
            return {"ok": True, "status": data}
        except urllib.error.HTTPError as e:
            if e.code == 401:
                return {"ok": False, "error": "401 Unauthorized — check X-API-Key"}
            return {"ok": False, "error": f"HTTP {e.code}"}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def fetch_matrix_config(self, url: str, api_key: str) -> dict[str, Any]:
        norm = normalize_url(url)
        if not norm:
            return {"ok": False, "error": "Matrix server URL is empty"}
        headers = {"X-API-Key": api_key.strip()} if api_key.strip() else {}
        try:
            data = http_get_json(f"{norm}/api/config", headers=headers, timeout=4.0)
            return {"ok": True, "config": data}
        except urllib.error.HTTPError as e:
            if e.code == 401:
                return {"ok": False, "error": "401 Unauthorized — check X-API-Key"}
            return {"ok": False, "error": f"HTTP {e.code}"}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def _poll_loop(self) -> None:
        while True:
            with self._lock:
                if not self._running:
                    return
            try:
                self.poll_once()
            except Exception:
                pass
            interval = float(self.config_store.get()["sources"].get("poll_interval_sec", 2.0))
            time.sleep(max(1.0, interval))

    def poll_once(self) -> dict[str, Any]:
        cfg = self.config_store.get()
        src = cfg["sources"]
        obs = cfg["observer"]
        vp = cfg["viewpoint"]
        proj = cfg["projector"]
        sl_cfg = cfg.get("skylight") or {}
        fetch_range = round(max(float(proj["max_range_miles"]), float(sl_cfg.get("radiusMiles") or 6.0) * 1.12), 2)

        is_remote_address = (
            vp.get("mode") == "address"
            and vp.get("lat") is not None
            and vp.get("lon") is not None
        )

        merged: dict[str, dict[str, Any]] = {}
        active_sources: list[str] = []
        errors: list[str] = []
        now = time.time()
        remote_weather: dict[str, Any] | None = None

        if is_remote_address:
            # Replicate live sky from the chosen remote address (adsb.lol/adsb.fi + Open-Meteo)
            active_lat = float(vp["lat"])
            active_lon = float(vp["lon"])
            active_elev = float(vp.get("elev_ft") or 0.0)
            active_name = vp.get("label") or vp.get("address") or f"{active_lat:.3f}, {active_lon:.3f}"

            # Pause local SBS readers while viewing a distant address
            self.sbs_reader.configure("", 0)
            self.mlat_reader.configure("", 0)

            try:
                src_name, rows = self.remote_sky.fetch_aircraft(active_lat, active_lon, fetch_range)
                active_sources.append(src_name)
                for ac in rows:
                    merged[ac["hex"]] = ac
            except Exception as exc:
                errors.append(f"Remote ADS-B: {exc}")

            remote_weather = self.remote_sky.fetch_weather(active_lat, active_lon)
            if remote_weather and active_elev == 0.0 and remote_weather.get("elev_ft"):
                active_elev = float(remote_weather["elev_ft"])

            effective_obs = {
                "name": active_name,
                "lat": active_lat,
                "lon": active_lon,
                "elev_ft": active_elev,
            }
        else:
            mode = src.get("mode", "auto")
            use_matrix = bool(src.get("matrix_url")) and mode in ("auto", "matrix")
            use_direct = mode in ("auto", "direct")

            if use_direct:
                self.sbs_reader.configure(src.get("sbs_host", ""), src.get("sbs_port", 30003))
                self.mlat_reader.configure(src.get("mlat_host", ""), src.get("mlat_port", 31003))
            else:
                self.sbs_reader.configure("", 0)
                self.mlat_reader.configure("", 0)

            if use_matrix:
                base = normalize_url(src["matrix_url"])
                headers = {"X-API-Key": src["matrix_api_key"]} if src.get("matrix_api_key") else {}
                try:
                    radius = fetch_range
                    data = http_get_json(f"{base}/api/aircraft?radius={radius}", headers=headers, timeout=3.5)
                    active_sources.append("Matrix Server")
                    for ac in data.get("aircraft") or []:
                        if not isinstance(ac, dict) or not ac.get("hex"):
                            continue
                        hx = str(ac["hex"]).upper()
                        ac_copy = dict(ac)
                        ac_copy["hex"] = hx
                        ac_copy["source"] = "matrix"
                        merged[hx] = ac_copy
                    # Periodically refresh live local weather for 3D clouds
                    if now - self._weather_fetched_at > 60.0:
                        try:
                            w = http_get_json(f"{base}/api/weather", headers=headers, timeout=3.0)
                            if isinstance(w, dict) and w.get("configured") and isinstance(w.get("weather"), dict):
                                self._weather_cache = w["weather"]
                            self._weather_fetched_at = now
                        except Exception:
                            pass
                except urllib.error.HTTPError as e:
                    errors.append(f"Matrix HTTP {e.code}")
                except Exception as e:
                    errors.append(f"Matrix: {e}")

            if use_direct:
                for url in src.get("direct_http_urls") or []:
                    try:
                        rows = fetch_dump1090_url(url)
                        active_sources.append("HTTP ADS-B")
                        for ac in rows:
                            hx = ac["hex"]
                            merged[hx] = merge_aircraft(merged[hx], ac) if hx in merged else ac
                    except Exception as e:
                        errors.append(f"HTTP ({url}): {e}")

                sbs_rows = self.sbs_store.snapshot(now=now)
                if self.sbs_reader.connected or sbs_rows:
                    active_sources.append("SBS TCP")
                if self.mlat_reader.connected:
                    active_sources.append("MLAT TCP")
                for ac in sbs_rows:
                    hx = ac["hex"]
                    merged[hx] = merge_aircraft(merged[hx], ac) if hx in merged else ac

            effective_obs = dict(obs)

        # Enrich with local ENU 3D coordinates + filter by range & horizon elevation
        obs_lat = float(effective_obs["lat"])
        obs_lon = float(effective_obs["lon"])
        obs_elev = float(effective_obs["elev_ft"])
        max_range = fetch_range
        min_elev = float(proj["min_elevation_deg"])
        is_dome_mode = proj.get("projection_mode") == "sky"

        sky_planes: list[dict[str, Any]] = []
        for ac in merged.values():
            lat = ac.get("lat")
            lon = ac.get("lon")
            if lat is None or lon is None:
                continue
            alt = ac.get("altitude")
            alt_ft = int(alt) if alt is not None else 10000
            # Keep all airborne traffic down to ~75 ft AGL (3 deg ILS short final!), skipping ground vehicles
            if alt_ft <= 0 or (alt_ft - obs_elev) < 75:
                continue
            dist = haversine_miles(obs_lat, obs_lon, float(lat), float(lon))
            if dist > max_range:
                continue
            elev = elevation_deg(alt_ft, dist, obs_elev)
            # In Flat Sky Plan ('map', Skylight's default), keep all 3° glideslope arrivals/departures!
            if is_dome_mode and dist > 8.0 and elev < min_elev:
                continue
            brg = bearing_deg(obs_lat, obs_lon, float(lat), float(lon))
            east_m, up_m, north_m = latlon_alt_to_enu_meters(obs_lat, obs_lon, obs_elev, float(lat), float(lon), alt_ft)
            sky_planes.append({
                "hex": ac["hex"],
                "callsign": (ac.get("callsign") or ac["hex"]).strip(),
                "lat": round(float(lat), 5),
                "lon": round(float(lon), 5),
                "altitude": alt_ft,
                "speed": round(float(ac["speed"]), 1) if ac.get("speed") is not None else 240.0,
                "heading": round(float(ac["heading"]), 1) if ac.get("heading") is not None else 0.0,
                "vert_rate": int(ac.get("vert_rate") or 0),
                "distance_mi": round(dist, 2),
                "bearing": round(brg, 1),
                "elevation_deg": round(elev, 1),
                "east_m": east_m,
                "up_m": up_m,
                "north_m": north_m,
                "aircraft_type": clean_aircraft_type(ac.get("aircraft_type")),
                "category": str(ac.get("category") or "").strip().upper(),
                "registration": ac.get("registration") or "",
                "airline": ac.get("airline") or "",
                "origin_iata": ac.get("origin_iata") or "",
                "origin_name": ac.get("origin_name") or "",
                "origin_lat": ac.get("origin_lat"),
                "origin_lon": ac.get("origin_lon"),
                "dest_iata": ac.get("dest_iata") or "",
                "dest_name": ac.get("dest_name") or "",
                "dest_lat": ac.get("dest_lat"),
                "dest_lon": ac.get("dest_lon"),
                "squawk": ac.get("squawk") or "",
                "seen": round(float(ac.get("seen") or 0.0), 1),
                "pos_age": round(float(ac.get("pos_age") or 0.0), 1),
                "mlat": bool(ac.get("mlat", False)),
                "source": ac.get("source") or "direct",
            })

        # Enrich overhead aircraft with cached flight routes (and resolve missing ones asynchronously)
        self.route_resolver.enrich_sync_and_queue(sky_planes)
        for p in sky_planes:
            dlat = p.get("dest_lat")
            dlon = p.get("dest_lon")
            if isinstance(dlat, (int, float)) and isinstance(dlon, (int, float)):
                if is_route_plausible(p, obs_lat, obs_lon):
                    p["dest_bearing"] = round(bearing_deg(p["lat"], p["lon"], float(dlat), float(dlon)), 1)
                    p["miles_to_go"] = int(round(haversine_miles(p["lat"], p["lon"], float(dlat), float(dlon))))
                else:
                    p["origin_iata"] = ""
                    p["origin_name"] = ""
                    p["dest_iata"] = ""
                    p["dest_name"] = ""

        custom_ap = sl_cfg.get("airport")
        if (
            isinstance(custom_ap, dict)
            and isinstance(custom_ap.get("lat"), (int, float))
            and isinstance(custom_ap.get("lon"), (int, float))
            and haversine_miles(obs_lat, obs_lon, float(custom_ap["lat"]), float(custom_ap["lon"])) <= max(35.0, fetch_range * 1.3)
        ):
            active_airport = custom_ap
        else:
            active_airport = find_nearest_airport(obs_lat, obs_lon)

        # Optional user-triggered optics calibration or 737 ILS landing demo pass
        cal_active = False
        cal_mode = "optics"
        with self._lock:
            if now < self._calibration_until:
                cal_active = True
                elapsed = now - self._calibration_started_at
                cal_mode = self._calibration_mode
            else:
                elapsed = 0.0
        if cal_active:
            if cal_mode == "landing":
                sky_planes.extend(
                    self._build_landing_demo_passes(
                        obs_lat,
                        obs_lon,
                        obs_elev,
                        elapsed,
                        float(proj.get("spotter_bearing_deg") or 100.0),
                        active_airport,
                    )
                )
            else:
                sky_planes.extend(self._build_calibration_passes(obs_lat, obs_lon, obs_elev, elapsed))

        sky_planes.sort(key=lambda p: p["elevation_deg"], reverse=True)

        solar = apply_time_override(solar_position(obs_lat, obs_lon), proj["time_override"])
        if is_remote_address and remote_weather is not None and proj["cloud_override"] == "weather":
            weather = {
                "condition": remote_weather["condition"],
                "cloud_cover": remote_weather["cloud_cover"],
                "wind_kt": remote_weather["wind_kt"],
                "temp_f": remote_weather["temp_f"],
            }
        else:
            weather = weather_to_cloud_cover(self._weather_cache, proj["cloud_override"])
        status = "LIVE" if active_sources else ("CALIBRATING" if cal_active else "WAITING")

        snapshot = {
            "ts": round(now, 3),
            "status": status,
            "sources": sorted(set(active_sources)),
            "errors": errors,
            "observer": effective_obs,
            "viewpoint": vp,
            "airport": active_airport,
            "astronomy": solar,
            "weather": weather,
            "projector": proj,
            "skylight": sl_cfg,
            "calibration_active": cal_active,
            "calibration_mode": cal_mode if cal_active else "",
            "count": len(sky_planes),
            "aircraft": sky_planes,
        }
        with self._lock:
            self._latest_snapshot = snapshot
        if self.on_snapshot:
            self.on_snapshot(snapshot)
        return snapshot

    @staticmethod
    def _build_landing_demo_passes(
        obs_lat: float,
        obs_lon: float,
        obs_elev: float,
        elapsed: float,
        approach_from_deg: float,
        airport: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        """
        Realistic 3.0° ILS short-final Boeing 737 passes flying from 3.4 mi uprange along
        `approach_from_deg`, crossing directly over the spotter at ~195 ft AGL, and flaring
        onto the runway threshold 0.55 mi downstream.
        """
        dest_iata = (airport.get("name") if airport else None) or "SFO"
        dest_city = "San Francisco" if dest_iata == "SFO" else (airport.get("fullName", "").split(" International")[0] if airport else "Airport")
        dest_lat = float(airport["lat"]) if (airport and "lat" in airport) else obs_lat
        dest_lon = float(airport["lon"]) if (airport and "lon" in airport) else obs_lon

        landing_hdg = (approach_from_deg + 180.0) % 360.0
        app_rad = math.radians(approach_from_deg)
        ux_from = math.sin(app_rad)
        uy_from = math.cos(app_rad)
        cos_lat = max(0.15, math.cos(math.radians(obs_lat)))

        specs = [
            ("DEM738", "SWA3115", "B738", "N8712L", "Southwest Airlines", "DEN", "Denver", 0.0, 140.0),
            ("DEM739", "UAL1430", "B739", "N68821", "United Airlines", "ORD", "Chicago", 24.0, 144.0),
        ]
        cycle_sec = 48.0
        threshold_downrange_m = 615.0  # 0.38 mi downstream -> ~160-185 ft AGL overhead!
        glideslope_tan = math.tan(math.radians(3.0))

        out: list[dict[str, Any]] = []
        for hx, cs, ac_type, reg, airline, orig_iata, orig_city, phase_sec, gs_kt in specs:
            gs_mps = gs_kt * 0.514444
            t_in_cycle = (elapsed + phase_sec) % cycle_sec
            # Start 1,950 m (~1.21 mi) uprange along approach_from_deg -> enters ceiling edge within seconds!
            uprange_m = 1950.0 - gs_mps * t_in_cycle
            east_m = ux_from * uprange_m
            north_m = uy_from * uprange_m

            dist_to_threshold_m = max(0.0, uprange_m + threshold_downrange_m)
            agl_m = max(4.0, 15.0 + dist_to_threshold_m * glideslope_tan)
            alt_msl_ft = int(round(obs_elev + agl_m / 0.3048))
            vrate_fpm = -720 if uprange_m > -650.0 else (-180 if uprange_m > -920.0 else 0)
            cur_gs = gs_kt if uprange_m > -885.0 else max(65.0, gs_kt - (-885.0 - uprange_m) * 0.18)

            horiz_m = math.hypot(east_m, north_m)
            dist_mi = horiz_m / 1609.344
            elev_deg = 89.5 if horiz_m < 1.5 else math.degrees(math.atan2(agl_m, horiz_m))
            brg_deg = landing_hdg if horiz_m < 1.5 else (math.degrees(math.atan2(east_m, north_m)) + 360.0) % 360.0
            lat = obs_lat + north_m / 110540.0
            lon = obs_lon + east_m / (111320.0 * cos_lat)

            out.append({
                "hex": hx,
                "callsign": cs,
                "lat": round(lat, 5),
                "lon": round(lon, 5),
                "altitude": alt_msl_ft,
                "speed": round(cur_gs, 1),
                "heading": round(landing_hdg, 1),
                "vert_rate": vrate_fpm,
                "distance_mi": round(dist_mi, 2),
                "bearing": round(brg_deg, 1),
                "elevation_deg": round(elev_deg, 1),
                "east_m": round(east_m, 1),
                "up_m": round(agl_m, 1),
                "north_m": round(north_m, 1),
                "aircraft_type": ac_type,
                "category": "A3",
                "registration": reg,
                "airline": airline,
                "origin_iata": orig_iata,
                "origin_name": orig_city,
                "dest_iata": dest_iata,
                "dest_name": dest_city,
                "dest_lat": dest_lat,
                "dest_lon": dest_lon,
                "dest_bearing": round(landing_hdg, 1),
                "miles_to_go": max(1, int(round(dist_to_threshold_m / 1609.344))),
                "squawk": "1200",
                "pos_age": 0.0,
                "mlat": False,
                "source": "demo_landing",
            })
        return out

    @staticmethod
    def _build_calibration_passes(
        obs_lat: float, obs_lon: float, obs_elev: float, elapsed: float
    ) -> list[dict[str, Any]]:
        """Temporary optics-alignment tracks (SW->NE airliner + W->E low GA) when user clicks Calibrate."""
        t1 = ((elapsed % 40.0) / 40.0) * 2.0 - 1.0  # -1..+1
        e1 = t1 * 7000.0
        n1 = t1 * 6200.0
        u1 = 9800.0  # ~32,000 ft contrail altitude
        d1 = math.hypot(e1, n1) / 1609.344
        el1 = math.degrees(math.atan2(u1, max(1.0, math.hypot(e1, n1))))

        t2 = (((elapsed + 14.0) % 34.0) / 34.0) * 2.0 - 1.0
        e2 = t2 * 3800.0
        n2 = -950.0 + t2 * 400.0
        u2 = 1650.0  # ~5,400 ft low approach (landing lights on!)
        d2 = math.hypot(e2, n2) / 1609.344
        el2 = math.degrees(math.atan2(u2, max(1.0, math.hypot(e2, n2))))

        return [
            {
                "hex": "CAL001",
                "callsign": "DAL412",
                "lat": obs_lat,
                "lon": obs_lon,
                "altitude": 32500,
                "speed": 465.0,
                "heading": 48.0,
                "vert_rate": 0,
                "distance_mi": round(d1, 2),
                "bearing": round((math.degrees(math.atan2(e1, n1)) + 360.0) % 360.0, 1),
                "elevation_deg": round(el1, 1),
                "east_m": round(e1, 1),
                "up_m": round(u1, 1),
                "north_m": round(n1, 1),
                "aircraft_type": "B77W",
                "registration": "N864DA",
                "airline": "Delta Air Lines",
                "origin_iata": "DFW",
                "origin_name": "Dallas/Fort Worth",
                "dest_iata": "DTW",
                "dest_name": "Detroit",
                "dest_bearing": 48.0,
                "miles_to_go": 542,
                "squawk": "1200",
                "mlat": False,
                "source": "calibration",
            },
            {
                "hex": "CAL002",
                "callsign": "SWA882",
                "lat": obs_lat,
                "lon": obs_lon,
                "altitude": 5800,
                "speed": 235.0,
                "heading": 84.0,
                "vert_rate": -800,
                "distance_mi": round(d2, 2),
                "bearing": round((math.degrees(math.atan2(e2, n2)) + 360.0) % 360.0, 1),
                "elevation_deg": round(el2, 1),
                "east_m": round(e2, 1),
                "up_m": round(u2, 1),
                "north_m": round(n2, 1),
                "aircraft_type": "B738",
                "registration": "N8601C",
                "airline": "Southwest Airlines",
                "origin_iata": "STL",
                "origin_name": "St. Louis",
                "dest_iata": "BNA",
                "dest_name": "Nashville",
                "squawk": "2410",
                "mlat": False,
                "source": "calibration",
            },
        ]
