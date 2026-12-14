"""Thread-safe JSON configuration store with secret masking for Sky Projector."""

from __future__ import annotations

import copy
import json
import os
import threading
from pathlib import Path
from typing import Any

MASK = "***"

DEFAULT_CONFIG: dict[str, Any] = {
    "sources": {
        "mode": "auto",  # auto | matrix | direct
        "matrix_url": "",
        "matrix_api_key": "",
        "direct_http_urls": [],
        "sbs_host": "",
        "sbs_port": 30003,
        "mlat_host": "",
        "mlat_port": 31003,
        "poll_interval_sec": 2.0,
    },
    "observer": {
        "name": "Home",
        "lat": 37.336,
        "lon": -89.5353,
        "elev_ft": 340.0,
    },
    "viewpoint": {
        "mode": "home",  # home | address
        "address": "",
        "label": "",
        "lat": None,
        "lon": None,
        "elev_ft": 0.0,
    },
    "projector": {
        "visual_style": "skylight",  # skylight | photoreal
        "projection_mode": "map",  # map (Skylight flat ceiling plan) | sky (hemisphere dome)
        "sky_mode": "true_black",  # full_sky | true_black
        "labels": "detailed",  # off | subtle | detailed
        "north_offset_deg": 0.0,
        "fov_deg": 96.0,
        "min_elevation_deg": 8.0,
        "max_range_miles": 25.0,
        "scale_boost": 1.0,
        "trail_seconds": 45,
        "show_constellations": True,
        "show_dest_arc": True,
        "show_spotlight": True,
        "mirror_x": False,
        "mirror_y": False,
        "keystone_x": 0.0,
        "keystone_y": 0.0,
        "edge_feather": 0.12,
        "contrails": True,
        "contrail_min_alt_ft": 24000,
        "time_override": "live",  # live | day | sunset | twilight | night
        "cloud_override": "weather",  # weather | clear | partly | overcast
        "show_stars_in_black_mode": True,
        "calibration_grid": False,
        "brightness": 1.0,
        "spotter_bearing_deg": 100.0,
        "spotter_auto_track": True,
        "spotter_zoom": True,
    },
    "skylight": {
        "radiusMiles": 6.0,
        "locationProfiles": [
            {"id": "sfo", "name": "SFO · San Francisco", "lat": 37.6213, "lon": -122.3790, "radiusMiles": 6.0},
            {"id": "ord", "name": "ORD · Chicago", "lat": 41.9786, "lon": -87.9048, "radiusMiles": 7.0},
            {"id": "jfk", "name": "JFK · New York", "lat": 40.6413, "lon": -73.7781, "radiusMiles": 7.0},
            {"id": "lax", "name": "LAX · Los Angeles", "lat": 33.9416, "lon": -118.4085, "radiusMiles": 7.0},
            {"id": "lhr", "name": "LHR · London", "lat": 51.4700, "lon": -0.4543, "radiusMiles": 7.0},
        ],
        "rotationDeg": 0.0,
        "mirrorX": True,
        "mirrorY": False,
        "labelRotationDeg": 0.0,
        "projectionMode": "map",  # map | sky
        "minAltitudeFt": 100,
        "maxAltitudeFt": 60000,
        "hideOnGround": True,
        "interpolate": True,
        "maxExtrapolationSec": 5.0,
        "staleSec": 20.0,
        "smoothing": 0.18,
        "maxFps": 0,
        "theme": "ambient",  # ambient | telemetry | focus
        "palette": {
            "bg": "#000000",
            "glyph": "#E8ECFF",
            "trail": "#6B7280",
            "accent": "#9B7ECF",
            "warn": "#FF5A47",
            "grid": "#3A4256",
            "text": "#AEB6C6",
        },
        "glyphSizePx": 22,
        "altitudeColor": True,
        "trailSeconds": 45,
        "brightness": 1.0,
        "labelDensity": "all",  # all | nearestN | nearestOnly
        "nearestN": 5,
        "showFields": {
            "name": True,
            "type": True,
            "altitude": True,
            "speed": True,
            "verticalRate": False,
            "destination": True,
            "registration": False,
        },
        "nameDisplay": "flight",  # airline | flight
        "locationDisplay": "name",  # name | iata
        "speedUnit": "kt",  # kt | mph | kmh
        "altitudeUnit": "ft",  # ft | m
        "distanceUnit": "mi",  # mi | km
        "rangeRings": True,
        "compass": True,
        "highlightEmergency": True,
        "showAirport": True,
        "airport": None,
        "showHud": False,
        "planetariumMode": False,
        "showStars": True,
        "showSun": True,
        "showMoon": True,
        "showSatellites": True,
        "satelliteLabels": False,
        "showPlanets": True,
        "constellations": {
            "orion": True,
            "ursa_major": True,
            "cassiopeia": True,
            "summer_triangle": True,
            "winter_triangle": True,
        },
        "starMagLimit": 2.6,
        "starLabelMagLimit": 0.3,
        "skyTimeOffsetMin": 0,
        "showDestArc": True,
        "showRouteDetail": True,
    },
}


def _deep_merge(base: dict[str, Any], patch: dict[str, Any]) -> dict[str, Any]:
    out = copy.deepcopy(base)
    for k, v in patch.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


def _clamp(val: Any, lo: float, hi: float, fallback: float) -> float:
    try:
        num = float(val)
    except (TypeError, ValueError):
        return fallback
    if num != num:  # NaN
        return fallback
    return max(lo, min(hi, num))


def _sanitize_config(cfg: dict[str, Any]) -> dict[str, Any]:
    merged = _deep_merge(DEFAULT_CONFIG, cfg)

    src = merged["sources"]
    if src.get("mode") not in ("auto", "matrix", "direct"):
        src["mode"] = "auto"
    src["matrix_url"] = str(src.get("matrix_url") or "").strip()
    src["matrix_api_key"] = str(src.get("matrix_api_key") or "").strip()
    urls = src.get("direct_http_urls")
    if isinstance(urls, str):
        urls = [u.strip() for u in urls.splitlines() if u.strip()]
    elif isinstance(urls, list):
        urls = [str(u).strip() for u in urls if str(u).strip()]
    else:
        urls = []
    src["direct_http_urls"] = urls
    src["sbs_host"] = str(src.get("sbs_host") or "").strip()
    src["sbs_port"] = int(_clamp(src.get("sbs_port"), 1, 65535, 30003))
    src["mlat_host"] = str(src.get("mlat_host") or "").strip()
    src["mlat_port"] = int(_clamp(src.get("mlat_port"), 1, 65535, 31003))
    src["poll_interval_sec"] = _clamp(src.get("poll_interval_sec"), 1.0, 30.0, 2.0)

    obs = merged["observer"]
    obs["name"] = str(obs.get("name") or "Home").strip()
    obs["lat"] = _clamp(obs.get("lat"), -90.0, 90.0, 37.336)
    obs["lon"] = _clamp(obs.get("lon"), -180.0, 180.0, -89.5353)
    obs["elev_ft"] = _clamp(obs.get("elev_ft"), -1000.0, 20000.0, 340.0)

    vp = merged["viewpoint"]
    if vp.get("mode") not in ("home", "address"):
        vp["mode"] = "home"
    vp["address"] = str(vp.get("address") or "").strip()
    vp["label"] = str(vp.get("label") or "").strip()
    if vp.get("lat") is not None and vp.get("lon") is not None:
        vp["lat"] = _clamp(vp.get("lat"), -90.0, 90.0, obs["lat"])
        vp["lon"] = _clamp(vp.get("lon"), -180.0, 180.0, obs["lon"])
    else:
        vp["lat"] = None
        vp["lon"] = None
        vp["mode"] = "home"
    vp["elev_ft"] = _clamp(vp.get("elev_ft"), -1000.0, 20000.0, 0.0)

    proj = merged["projector"]
    if proj.get("visual_style") not in ("skylight", "photoreal"):
        proj["visual_style"] = "skylight"
    if proj.get("projection_mode") not in ("sky", "map", "flyover", "spotter"):
        proj["projection_mode"] = "map"
    if proj.get("sky_mode") not in ("full_sky", "true_black"):
        proj["sky_mode"] = "true_black"
    if proj.get("labels") not in ("off", "subtle", "detailed"):
        proj["labels"] = "detailed"
    if proj.get("time_override") not in ("live", "day", "sunset", "twilight", "night"):
        proj["time_override"] = "live"
    if proj.get("cloud_override") not in ("weather", "clear", "partly", "overcast"):
        proj["cloud_override"] = "weather"
    try:
        north_raw = float(proj.get("north_offset_deg", 0.0))
        proj["north_offset_deg"] = (north_raw % 360.0) if north_raw == north_raw else 0.0
    except (TypeError, ValueError):
        proj["north_offset_deg"] = 0.0
    proj["fov_deg"] = _clamp(proj.get("fov_deg"), 40.0, 145.0, 96.0)
    proj["min_elevation_deg"] = _clamp(proj.get("min_elevation_deg"), 0.0, 80.0, 8.0)
    proj["max_range_miles"] = _clamp(proj.get("max_range_miles"), 0.8, 150.0, 25.0)
    proj["scale_boost"] = _clamp(proj.get("scale_boost"), 0.4, 16.0, 1.0)
    proj["trail_seconds"] = int(_clamp(proj.get("trail_seconds"), 0, 180, 45))
    proj["show_constellations"] = bool(proj.get("show_constellations", True))
    proj["show_dest_arc"] = bool(proj.get("show_dest_arc", True))
    proj["show_spotlight"] = bool(proj.get("show_spotlight", True))
    proj["mirror_x"] = bool(proj.get("mirror_x", False))
    proj["mirror_y"] = bool(proj.get("mirror_y", False))
    proj["keystone_x"] = _clamp(proj.get("keystone_x"), -0.3, 0.3, 0.0)
    proj["keystone_y"] = _clamp(proj.get("keystone_y"), -0.3, 0.3, 0.0)
    proj["edge_feather"] = _clamp(proj.get("edge_feather"), 0.0, 0.5, 0.14)
    proj["contrails"] = bool(proj.get("contrails", True))
    proj["contrail_min_alt_ft"] = int(_clamp(proj.get("contrail_min_alt_ft"), 5000, 50000, 24000))
    proj["show_stars_in_black_mode"] = bool(proj.get("show_stars_in_black_mode", True))
    proj["calibration_grid"] = bool(proj.get("calibration_grid", False))
    proj["brightness"] = _clamp(proj.get("brightness"), 0.25, 1.5, 1.0)
    try:
        sb_raw = float(proj.get("spotter_bearing_deg", 100.0))
        proj["spotter_bearing_deg"] = (sb_raw % 360.0) if sb_raw == sb_raw else 100.0
    except (TypeError, ValueError):
        proj["spotter_bearing_deg"] = 100.0
    proj["spotter_auto_track"] = bool(proj.get("spotter_auto_track", True))
    proj["spotter_zoom"] = bool(proj.get("spotter_zoom", True))

    sl = merged["skylight"]
    sl["radiusMiles"] = _clamp(sl.get("radiusMiles"), 0.5, 100.0, 6.0)
    try:
        r_deg = float(sl.get("rotationDeg", 0.0))
        sl["rotationDeg"] = (r_deg % 360.0) if r_deg == r_deg else 0.0
    except (TypeError, ValueError):
        sl["rotationDeg"] = 0.0
    try:
        lr_deg = float(sl.get("labelRotationDeg", 0.0))
        sl["labelRotationDeg"] = (lr_deg % 360.0) if lr_deg == lr_deg else 0.0
    except (TypeError, ValueError):
        sl["labelRotationDeg"] = 0.0
    sl["mirrorX"] = bool(sl.get("mirrorX", True))
    sl["mirrorY"] = bool(sl.get("mirrorY", False))
    if sl.get("projectionMode") not in ("map", "sky"):
        sl["projectionMode"] = "map"
    sl["minAltitudeFt"] = int(_clamp(sl.get("minAltitudeFt"), 0, 50000, 100))
    sl["maxAltitudeFt"] = int(_clamp(sl.get("maxAltitudeFt"), 500, 70000, 60000))
    sl["hideOnGround"] = bool(sl.get("hideOnGround", True))
    sl["interpolate"] = bool(sl.get("interpolate", True))
    sl["maxExtrapolationSec"] = _clamp(sl.get("maxExtrapolationSec"), 0.0, 15.0, 5.0)
    sl["staleSec"] = _clamp(sl.get("staleSec"), 5.0, 90.0, 20.0)
    sl["smoothing"] = _clamp(sl.get("smoothing"), 0.0, 0.95, 0.18)
    sl["maxFps"] = int(_clamp(sl.get("maxFps"), 0, 144, 0))
    if sl.get("theme") not in ("ambient", "telemetry", "focus"):
        sl["theme"] = "ambient"
    sl["glyphSizePx"] = int(_clamp(sl.get("glyphSizePx"), 6, 48, 22))
    sl["altitudeColor"] = bool(sl.get("altitudeColor", True))
    sl["trailSeconds"] = int(_clamp(sl.get("trailSeconds"), 0, 180, 45))
    sl["brightness"] = _clamp(sl.get("brightness"), 0.1, 1.0, 1.0)
    if sl.get("labelDensity") not in ("all", "nearestN", "nearestOnly"):
        sl["labelDensity"] = "all"
    sl["nearestN"] = int(_clamp(sl.get("nearestN"), 1, 30, 5))
    if sl.get("nameDisplay") not in ("airline", "flight"):
        sl["nameDisplay"] = "flight"
    if sl.get("locationDisplay") not in ("name", "iata"):
        sl["locationDisplay"] = "name"
    if sl.get("speedUnit") not in ("kt", "mph", "kmh"):
        sl["speedUnit"] = "kt"
    if sl.get("altitudeUnit") not in ("ft", "m"):
        sl["altitudeUnit"] = "ft"
    if sl.get("distanceUnit") not in ("mi", "km"):
        sl["distanceUnit"] = "mi"
    sl["rangeRings"] = bool(sl.get("rangeRings", True))
    sl["compass"] = bool(sl.get("compass", True))
    sl["highlightEmergency"] = bool(sl.get("highlightEmergency", True))
    sl["showAirport"] = bool(sl.get("showAirport", True))
    sl["showHud"] = bool(sl.get("showHud", False))
    sl["planetariumMode"] = bool(sl.get("planetariumMode", False))
    sl["showStars"] = bool(sl.get("showStars", True))
    sl["showSun"] = bool(sl.get("showSun", True))
    sl["showMoon"] = bool(sl.get("showMoon", True))
    sl["showSatellites"] = bool(sl.get("showSatellites", True))
    sl["satelliteLabels"] = bool(sl.get("satelliteLabels", False))
    sl["showPlanets"] = bool(sl.get("showPlanets", True))
    sl["starMagLimit"] = _clamp(sl.get("starMagLimit"), 0.5, 4.5, 2.6)
    sl["starLabelMagLimit"] = _clamp(sl.get("starLabelMagLimit"), -1.5, 3.5, 0.3)
    sl["skyTimeOffsetMin"] = int(_clamp(sl.get("skyTimeOffsetMin"), -720, 720, 0))
    sl["showDestArc"] = bool(sl.get("showDestArc", True))
    sl["showRouteDetail"] = bool(sl.get("showRouteDetail", True))

    sf = sl.get("showFields")
    if isinstance(sf, dict):
        for k, dflt in DEFAULT_CONFIG["skylight"]["showFields"].items():
            sf[k] = bool(sf.get(k, dflt))
    else:
        sl["showFields"] = copy.deepcopy(DEFAULT_CONFIG["skylight"]["showFields"])

    pal = sl.get("palette")
    if isinstance(pal, dict):
        for k, dflt in DEFAULT_CONFIG["skylight"]["palette"].items():
            val = str(pal.get(k) or dflt).strip()
            pal[k] = val if (val.startswith("#") and len(val) in (4, 7)) else dflt
    else:
        sl["palette"] = copy.deepcopy(DEFAULT_CONFIG["skylight"]["palette"])

    consts = sl.get("constellations")
    if isinstance(consts, dict):
        sl["constellations"] = {str(k): bool(v) for k, v in consts.items()}
    else:
        sl["constellations"] = copy.deepcopy(DEFAULT_CONFIG["skylight"]["constellations"])

    raw_profiles = sl.get("locationProfiles")
    if isinstance(raw_profiles, list):
        clean_profiles = []
        for item in raw_profiles[:24]:
            if not isinstance(item, dict):
                continue
            try:
                plat = _clamp(item["lat"], -90.0, 90.0, 0.0)
                plon = _clamp(item["lon"], -180.0, 180.0, 0.0)
            except (KeyError, TypeError, ValueError):
                continue
            prof: dict[str, Any] = {
                "id": str(item.get("id") or f"p{len(clean_profiles)}"),
                "name": str(item.get("name") or f"{plat:.3f}, {plon:.3f}").strip(),
                "lat": plat,
                "lon": plon,
                "radiusMiles": _clamp(item.get("radiusMiles"), 0.5, 100.0, 6.0),
            }
            if isinstance(item.get("airport"), dict):
                prof["airport"] = item["airport"]
            if "showAirport" in item:
                prof["showAirport"] = bool(item["showAirport"])
            clean_profiles.append(prof)
        sl["locationProfiles"] = clean_profiles
    else:
        sl["locationProfiles"] = copy.deepcopy(DEFAULT_CONFIG["skylight"]["locationProfiles"])

    ap = sl.get("airport")
    if not (isinstance(ap, dict) and isinstance(ap.get("runways"), list) and "lat" in ap and "lon" in ap):
        sl["airport"] = None

    return merged


class ConfigStore:
    def __init__(self, path: str | Path):
        self.path = Path(path)
        self._lock = threading.Lock()
        self._cfg = self._load_initial()

    @staticmethod
    def _env_overrides() -> dict[str, Any]:
        """Optional SKY_* environment variables used to seed initial config in Docker."""
        patch: dict[str, Any] = {"sources": {}, "observer": {}, "projector": {}}
        env = os.environ
        if env.get("SKY_SOURCE_MODE"):
            patch["sources"]["mode"] = env["SKY_SOURCE_MODE"]
        if env.get("SKY_MATRIX_URL"):
            patch["sources"]["matrix_url"] = env["SKY_MATRIX_URL"]
        if env.get("SKY_MATRIX_API_KEY"):
            patch["sources"]["matrix_api_key"] = env["SKY_MATRIX_API_KEY"]
        if env.get("SKY_DIRECT_HTTP_URLS"):
            patch["sources"]["direct_http_urls"] = [
                u.strip() for u in env["SKY_DIRECT_HTTP_URLS"].split(",") if u.strip()
            ]
        if env.get("SKY_SBS_HOST"):
            patch["sources"]["sbs_host"] = env["SKY_SBS_HOST"]
        if env.get("SKY_SBS_PORT"):
            patch["sources"]["sbs_port"] = env["SKY_SBS_PORT"]
        if env.get("SKY_MLAT_HOST"):
            patch["sources"]["mlat_host"] = env["SKY_MLAT_HOST"]
        if env.get("SKY_MLAT_PORT"):
            patch["sources"]["mlat_port"] = env["SKY_MLAT_PORT"]
        if env.get("SKY_OBS_NAME"):
            patch["observer"]["name"] = env["SKY_OBS_NAME"]
        if env.get("SKY_OBS_LAT"):
            patch["observer"]["lat"] = env["SKY_OBS_LAT"]
        if env.get("SKY_OBS_LON"):
            patch["observer"]["lon"] = env["SKY_OBS_LON"]
        if env.get("SKY_OBS_ELEV_FT"):
            patch["observer"]["elev_ft"] = env["SKY_OBS_ELEV_FT"]
        if env.get("SKY_MODE"):
            patch["projector"]["sky_mode"] = env["SKY_MODE"]
        if env.get("SKY_LABELS"):
            patch["projector"]["labels"] = env["SKY_LABELS"]
        if env.get("SKY_NORTH_OFFSET_DEG"):
            patch["projector"]["north_offset_deg"] = env["SKY_NORTH_OFFSET_DEG"]
        if env.get("SKY_FOV_DEG"):
            patch["projector"]["fov_deg"] = env["SKY_FOV_DEG"]
        return {k: v for k, v in patch.items() if v}

    def _load_initial(self) -> dict[str, Any]:
        if self.path.exists():
            try:
                with self.path.open("r", encoding="utf-8") as f:
                    data = json.load(f)
                if isinstance(data, dict):
                    return _sanitize_config(data)
            except Exception:
                pass
        env_patch = self._env_overrides()
        return _sanitize_config(_deep_merge(DEFAULT_CONFIG, env_patch)) if env_patch else copy.deepcopy(DEFAULT_CONFIG)

    def get(self) -> dict[str, Any]:
        with self._lock:
            return copy.deepcopy(self._cfg)

    def get_public(self) -> dict[str, Any]:
        """Return config safe for browser UI (API key masked)."""
        cfg = self.get()
        key = cfg["sources"].get("matrix_api_key", "")
        cfg["sources"]["matrix_api_key"] = MASK if key else ""
        return cfg

    def update(self, patch: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            # Preserve existing API key if client echoed the mask
            patch_copy = copy.deepcopy(patch)
            src_patch = patch_copy.get("sources")
            if isinstance(src_patch, dict) and src_patch.get("matrix_api_key") == MASK:
                src_patch["matrix_api_key"] = self._cfg["sources"].get("matrix_api_key", "")

            self._cfg = _sanitize_config(_deep_merge(self._cfg, patch_copy))
            self._save_locked()
            return copy.deepcopy(self._cfg)

    def reset_skylight(self) -> dict[str, Any]:
        """Reset only the Skylight display settings back to defaults while preserving data sources."""
        with self._lock:
            self._cfg["skylight"] = copy.deepcopy(DEFAULT_CONFIG["skylight"])
            self._save_locked()
            return copy.deepcopy(self._cfg)

    def _save_locked(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(f".{os.getpid()}.tmp")
        with tmp.open("w", encoding="utf-8") as f:
            json.dump(self._cfg, f, indent=2)
        os.replace(tmp, self.path)
