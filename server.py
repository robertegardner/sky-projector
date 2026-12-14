#!/usr/bin/env python3
"""
Sky Projector — Local WebGL Kiosk Host & ADS-B / Matrix Server Telemetry Bridge

Zero third-party Python dependencies (pure Python 3 standard library).

Usage:
    python3 server.py --port 8090 --config config.json

Endpoints:
    GET  /              -> Fullscreen 3D WebGL Ceiling Projection
    GET  /control       -> Remote Calibration & Settings Console (open from phone/laptop)
    GET  /events        -> Live Server-Sent Events (SSE) stream
    GET  /api/sky       -> Current sky snapshot JSON
    GET  /api/config    -> Current configuration (API key masked)
    POST /api/config    -> Update configuration & immediately broadcast to ceiling view
    POST /api/test-matrix         -> Verify connectivity to robertegardner/flights server
    POST /api/sync-matrix         -> Import home location & ADS-B host from Matrix Server
    POST /api/calibration-flight  -> Toggle temporary optics alignment pass
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import queue
import socket
import threading
import time
import urllib.request
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from airports_data import compute_runway_spotter_site, find_nearest_airport, lookup_airport
from config_store import ConfigStore
from telemetry import TelemetryEngine

APP_DIR = Path(__file__).resolve().parent
STATIC_DIR = APP_DIR / "static"

_FALLBACK_TLES: list[dict[str, str]] = [
    {
        "name": "ISS (ZARYA)",
        "line1": "1 25544U 98067A   26347.51000000  .00016717  00000+0  30000-3 0  9995",
        "line2": "2 25544  51.6412 184.2150 0005120  92.3400 267.8100 15.49815000485001",
    },
    {
        "name": "CSS (TIANHE)",
        "line1": "1 48274U 21035A   26347.51000000  .00021000  00000+0  25000-3 0  9992",
        "line2": "2 48274  41.4740  64.1200 0006200 140.2000 219.9000 15.60500000321008",
    },
]
_TLE_CACHE: dict[str, Any] = {"ts": 0.0, "tles": _FALLBACK_TLES}
_TLE_LOCK = threading.Lock()


def _fetch_station_tles() -> list[dict[str, str]]:
    now = time.time()
    with _TLE_LOCK:
        if now - _TLE_CACHE["ts"] < 6 * 3600 and _TLE_CACHE["tles"]:
            return _TLE_CACHE["tles"]
    try:
        req = urllib.request.Request(
            "https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=tle",
            headers={"User-Agent": "sky-projector/1.0"},
        )
        with urllib.request.urlopen(req, timeout=4.5) as resp:
            lines = [ln.strip() for ln in resp.read().decode("utf-8", errors="replace").splitlines() if ln.strip()]
        parsed: list[dict[str, str]] = []
        i = 0
        while i + 2 < len(lines):
            if lines[i + 1].startswith("1 ") and lines[i + 2].startswith("2 "):
                parsed.append({"name": lines[i], "line1": lines[i + 1], "line2": lines[i + 2]})
                i += 3
            else:
                i += 1
        if parsed:
            with _TLE_LOCK:
                _TLE_CACHE["ts"] = now
                _TLE_CACHE["tles"] = parsed[:24]
            return _TLE_CACHE["tles"]
    except Exception:
        pass
    with _TLE_LOCK:
        _TLE_CACHE["ts"] = now
        return _TLE_CACHE["tles"]


class EventBroker:
    """Thread-safe fan-out broker for SSE clients."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subscribers: set[queue.Queue[str]] = set()

    def subscribe(self) -> queue.Queue[str]:
        q: queue.Queue[str] = queue.Queue(maxsize=4)
        with self._lock:
            self._subscribers.add(q)
        return q

    def unsubscribe(self, q: queue.Queue[str]) -> None:
        with self._lock:
            self._subscribers.discard(q)

    def publish(self, event_name: str, payload: dict[str, Any]) -> None:
        msg = f"event: {event_name}\ndata: {json.dumps(payload, separators=(',', ':'))}\n\n"
        with self._lock:
            dead: list[queue.Queue[str]] = []
            for q in self._subscribers:
                try:
                    if q.full():
                        try:
                            q.get_nowait()
                        except queue.Empty:
                            pass
                    q.put_nowait(msg)
                except Exception:
                    dead.append(q)
            for q in dead:
                self._subscribers.discard(q)


class SkyProjectorServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], config_path: str | Path, auto_start_poller: bool = True):
        self.config_store = ConfigStore(config_path)
        self.broker = EventBroker()
        self.telemetry = TelemetryEngine(
            self.config_store,
            on_snapshot=lambda snap: self.broker.publish("sky", snap),
        )
        super().__init__(server_address, SkyRequestHandler)
        if auto_start_poller:
            self.telemetry.start()

    def server_close(self) -> None:
        self.telemetry.stop()
        super().server_close()


class SkyRequestHandler(BaseHTTPRequestHandler):
    server: SkyProjectorServer  # type: ignore[assignment]

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Keep console quiet for high-frequency SSE/API traffic
        return

    def _send_json(self, data: Any, status: int = 200) -> None:
        raw = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _send_file(self, file_path: Path) -> None:
        resolved = file_path.resolve()
        try:
            resolved.relative_to(STATIC_DIR.resolve())
        except ValueError:
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        if not resolved.is_file():
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        mime, _ = mimetypes.guess_type(str(resolved))
        if resolved.suffix == ".js":
            mime = "application/javascript; charset=utf-8"
        elif resolved.suffix == ".css":
            mime = "text/css; charset=utf-8"
        elif resolved.suffix == ".html":
            mime = "text/html; charset=utf-8"
        data = resolved.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", mime or "application/octet-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 128 * 1024:
            return {}
        raw = self.rfile.read(length).decode("utf-8", errors="replace")
        try:
            obj = json.loads(raw)
            return obj if isinstance(obj, dict) else {}
        except json.JSONDecodeError:
            return {}

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path in ("/", "/projector", "/spotter"):
            self._send_file(STATIC_DIR / "projector.html")
            return
        if path == "/control":
            self._send_file(STATIC_DIR / "control.html")
            return
        if path == "/compare":
            self._send_file(STATIC_DIR / "compare.html")
            return
        if path == "/skylight":
            self._send_file(STATIC_DIR / "skylight.html")
            return
        if path in ("/skylight/control", "/skylight-control"):
            self._send_file(STATIC_DIR / "skylight_control.html")
            return
        if path.startswith("/static/"):
            rel = path[len("/static/"):]
            self._send_file(STATIC_DIR / rel)
            return
        if path == "/healthz":
            snap = self.server.telemetry.latest()
            self._send_json({"ok": True, "status": snap.get("status", "STARTING"), "count": snap.get("count", 0)})
            return
        if path == "/api/sky":
            self._send_json(self.server.telemetry.latest())
            return
        if path == "/api/config":
            self._send_json(self.server.config_store.get_public())
            return
        if path == "/api/geocode":
            qs = parse_qs(parsed.query)
            q = (qs.get("q") or [""])[0].strip()
            if not q:
                self._send_json({"ok": True, "results": []})
                return
            try:
                results = self.server.telemetry.remote_sky.geocode(q)
                self._send_json({"ok": True, "results": results})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc), "results": []}, status=502)
            return
        if path == "/api/airport":
            qs = parse_qs(parsed.query)
            code = (qs.get("code") or [""])[0].strip()
            if not code:
                self._send_json({"error": "missing query parameter code"}, status=400)
                return
            try:
                ap = lookup_airport(code, cache_dir=self.server.config_store.path.parent)
                self._send_json(ap)
            except ValueError as exc:
                self._send_json({"error": str(exc)}, status=404)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=502)
            return
        if path == "/api/tle":
            self._send_json(_fetch_station_tles())
            return
        if path == "/events":
            self._handle_sse()
            return

        self.send_error(HTTPStatus.NOT_FOUND)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        body = self._read_json_body()

        if path == "/api/config":
            self.server.config_store.update(body)
            snap = self.server.telemetry.poll_once()
            self._send_json({"ok": True, "config": self.server.config_store.get_public(), "sky": snap})
            return

        if path == "/api/skylight/reset":
            self.server.config_store.reset_skylight()
            snap = self.server.telemetry.poll_once()
            self._send_json({"ok": True, "config": self.server.config_store.get_public(), "sky": snap})
            return

        if path == "/api/test-matrix":
            cfg = self.server.config_store.get()
            url = str(body.get("matrix_url") or cfg["sources"]["matrix_url"])
            key = str(body.get("matrix_api_key") or "")
            if key in ("", "***"):
                key = cfg["sources"]["matrix_api_key"]
            res = self.server.telemetry.test_matrix(url, key)
            self._send_json(res, status=200 if res.get("ok") else 502)
            return

        if path == "/api/sync-matrix":
            cfg = self.server.config_store.get()
            url = str(body.get("matrix_url") or cfg["sources"]["matrix_url"])
            key = str(body.get("matrix_api_key") or "")
            if key in ("", "***"):
                key = cfg["sources"]["matrix_api_key"]
            res = self.server.telemetry.fetch_matrix_config(url, key)
            if not res.get("ok"):
                self._send_json(res, status=502)
                return
            mcfg = res["config"]
            patch = {
                "sources": {
                    "matrix_url": url.strip(),
                    "matrix_api_key": key.strip(),
                    "sbs_host": mcfg.get("adsb_host") or cfg["sources"]["sbs_host"],
                    "sbs_port": mcfg.get("adsb_port") or cfg["sources"]["sbs_port"],
                },
                "observer": {
                    "name": mcfg.get("home_name") or cfg["observer"]["name"],
                    "lat": mcfg.get("home_lat") if mcfg.get("home_lat") is not None else cfg["observer"]["lat"],
                    "lon": mcfg.get("home_lon") if mcfg.get("home_lon") is not None else cfg["observer"]["lon"],
                },
            }
            self.server.config_store.update(patch)
            self.server.telemetry.poll_once()
            self._send_json({"ok": True, "config": self.server.config_store.get_public()})
            return

        if path == "/api/calibration-flight":
            enabled = bool(body.get("enabled", True))
            duration = float(body.get("duration_sec", 90.0))
            cal_mode = str(body.get("mode") or "optics").strip().lower()
            self.server.telemetry.set_calibration_flight(enabled, duration_sec=duration, mode=cal_mode)
            self._send_json({"ok": True, "calibration_active": enabled, "mode": cal_mode})
            return

        if path == "/api/spotter-preset":
            raw_code = str(body.get("airport") or "auto").strip().upper()
            target = str(body.get("target") or "both").strip().lower()
            proj_mode = str(body.get("mode") or "flyover").strip().lower()
            if proj_mode not in ("flyover", "spotter"):
                proj_mode = "flyover"
            offset_mi = 0.38 if proj_mode == "flyover" else 0.55
            cache_dir = self.server.config_store.path.parent
            cfg_now = self.server.config_store.get()

            ap: dict[str, Any] | None = None
            best_rows: list[dict[str, Any]] = []
            best_site: dict[str, Any] | None = None

            if raw_code and raw_code != "AUTO":
                try:
                    ap = lookup_airport(raw_code, cache_dir=cache_dir)
                except ValueError as exc:
                    self._send_json({"ok": False, "error": str(exc)}, status=404)
                    return
                except Exception as exc:
                    self._send_json({"ok": False, "error": str(exc)}, status=502)
                    return
                try:
                    _, best_rows = self.server.telemetry.remote_sky.fetch_aircraft(ap["lat"], ap["lon"], 14.0)
                except Exception:
                    best_rows = []
                best_site = compute_runway_spotter_site(ap, best_rows, offset_miles=offset_mi)
            else:
                # Auto-pick: if user already teleported to an airport address, check it first; otherwise scan major jet hubs
                vp_now = cfg_now["viewpoint"]
                near_cur = None
                if vp_now.get("mode") == "address" and vp_now.get("lat") is not None and vp_now.get("lon") is not None:
                    near_cur = cfg_now.get("skylight", {}).get("airport") or find_nearest_airport(
                        float(vp_now["lat"]), float(vp_now["lon"]), max_miles=18.0
                    )

                hub_codes = ["KLAX", "KSFO", "KORD", "KDCA", "KSAN"]
                candidates_ap: list[dict[str, Any]] = []
                if isinstance(near_cur, dict) and near_cur.get("runways"):
                    candidates_ap.append(near_cur)
                for hc in hub_codes:
                    try:
                        hap = lookup_airport(hc, cache_dir=cache_dir)
                        if not any(x.get("icao") == hap.get("icao") for x in candidates_ap):
                            candidates_ap.append(hap)
                    except Exception:
                        pass

                for cand_ap in candidates_ap:
                    rows: list[dict[str, Any]] = []
                    try:
                        _, rows = self.server.telemetry.remote_sky.fetch_aircraft(cand_ap["lat"], cand_ap["lon"], 14.0)
                    except Exception:
                        rows = []
                    site = compute_runway_spotter_site(cand_ap, rows, offset_miles=offset_mi)
                    if best_site is None or site["inbound_count"] > best_site["inbound_count"]:
                        ap = cand_ap
                        best_rows = rows
                        best_site = site
                    if site["inbound_count"] >= 2:
                        break

            assert ap is not None and best_site is not None
            rwy_label = f"{ap['name']} Runway {best_site['runway_ident']} Threshold"

            patch_cfg: dict[str, Any] = {
                "viewpoint": {
                    "mode": "address",
                    "address": ap.get("fullName") or rwy_label,
                    "label": rwy_label,
                    "lat": best_site["spotter_lat"],
                    "lon": best_site["spotter_lon"],
                    "elev_ft": 0.0,
                },
            }
            if target in ("both", "3d"):
                if proj_mode == "flyover":
                    # Fixed-zenith ceiling projector flyover: pure #000000 black, life-size 3D underbelly (~45% of ceiling),
                    # aligned across the wide 16:9 ceiling axis with soft radial edge feathering!
                    patch_cfg["projector"] = {
                        "visual_style": "photoreal",
                        "projection_mode": "flyover",
                        "sky_mode": "true_black",
                        "labels": "subtle",
                        "north_offset_deg": round((best_site["landing_course_deg"] - 62.0) % 360.0, 1),
                        "fov_deg": 68.0,
                        "max_range_miles": 2.2,
                        "min_elevation_deg": 0.0,
                        "scale_boost": 1.0,
                        "trail_seconds": 0,
                        "edge_feather": 0.16,
                        "show_stars_in_black_mode": True,
                        "show_spotlight": False,
                        "calibration_grid": False,
                        "spotter_bearing_deg": best_site["approach_from_deg"],
                    }
                else:
                    patch_cfg["projector"] = {
                        "visual_style": "photoreal",
                        "projection_mode": "spotter",
                        "sky_mode": "full_sky",
                        "labels": "detailed",
                        "max_range_miles": 6.5,
                        "min_elevation_deg": 0.0,
                        "trail_seconds": 35,
                        "spotter_bearing_deg": best_site["approach_from_deg"],
                        "spotter_auto_track": True,
                        "spotter_zoom": True,
                    }
            if target in ("both", "skylight"):
                patch_cfg["skylight"] = {
                    "radiusMiles": 2.5,
                    "projectionMode": "sky",
                    "glyphSizePx": 30,
                    "trailSeconds": 35,
                    "minAltitudeFt": 0,
                    "hideOnGround": False,
                    "showAirport": True,
                    "airport": ap,
                    "rangeRings": False,
                    "compass": True,
                    "showDestArc": True,
                    "showRouteDetail": True,
                    "theme": "ambient",
                }

            self.server.config_store.update(patch_cfg)

            want_demo = bool(body.get("demo_pass", False)) or (
                best_site["inbound_count"] == 0 and bool(body.get("demo_if_empty", True))
            )
            if want_demo:
                self.server.telemetry.set_calibration_flight(True, duration_sec=120.0, mode="landing")
            else:
                self.server.telemetry.set_calibration_flight(False)

            snap = self.server.telemetry.poll_once()
            self._send_json({
                "ok": True,
                "spotter": best_site,
                "demo_landing_active": want_demo,
                "config": self.server.config_store.get_public(),
                "sky": snap,
            })
            return

        if path == "/api/viewpoint":
            mode = str(body.get("mode") or "address").strip().lower()
            if mode == "home":
                self.server.config_store.update({
                    "viewpoint": {"mode": "home", "address": "", "label": "", "lat": None, "lon": None, "elev_ft": 0.0}
                })
                snap = self.server.telemetry.poll_once()
                self._send_json({"ok": True, "config": self.server.config_store.get_public(), "sky": snap})
                return

            lat = body.get("lat")
            lon = body.get("lon")
            address = str(body.get("address") or "").strip()
            label = str(body.get("label") or "").strip()
            elev_ft = float(body.get("elev_ft") or 0.0)

            if (lat is None or lon is None) and address:
                try:
                    hits = self.server.telemetry.remote_sky.geocode(address)
                except Exception as exc:
                    self._send_json({"ok": False, "error": f"Geocoding failed: {exc}"}, status=502)
                    return
                if not hits:
                    self._send_json({"ok": False, "error": f"No matching location found for '{address}'"}, status=404)
                    return
                top = hits[0]
                lat = top["lat"]
                lon = top["lon"]
                label = label or top["label"]
                address = top["display_name"]

            if lat is None or lon is None:
                self._send_json({"ok": False, "error": "Provide an address or lat/lon coordinates"}, status=400)
                return

            self.server.config_store.update({
                "viewpoint": {
                    "mode": "address",
                    "address": address or label,
                    "label": label or address,
                    "lat": float(lat),
                    "lon": float(lon),
                    "elev_ft": elev_ft,
                }
            })
            snap = self.server.telemetry.poll_once()
            self._send_json({"ok": True, "config": self.server.config_store.get_public(), "sky": snap})
            return

        self.send_error(HTTPStatus.NOT_FOUND)

    def _handle_sse(self) -> None:
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        sub = self.server.broker.subscribe()
        try:
            # Send immediate initial snapshot
            initial = self.server.telemetry.latest()
            init_msg = f"event: sky\ndata: {json.dumps(initial, separators=(',', ':'))}\n\n"
            self.wfile.write(init_msg.encode("utf-8"))
            self.wfile.flush()

            while True:
                try:
                    msg = sub.get(timeout=15.0)
                    self.wfile.write(msg.encode("utf-8"))
                    self.wfile.flush()
                except queue.Empty:
                    self.wfile.write(b": keepalive\n\n")
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            self.server.broker.unsubscribe(sub)


def _local_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "localhost"


def main() -> None:
    parser = argparse.ArgumentParser(description="Sky Projector — Photorealistic Ceiling Air Traffic Host")
    parser.add_argument("--bind", default=os.environ.get("SKY_BIND", "0.0.0.0"), help="Bind interface (default 0.0.0.0)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("SKY_PORT", "8090")), help="HTTP port (default 8090)")
    parser.add_argument(
        "--config",
        default=os.environ.get("SKY_CONFIG", str(APP_DIR / "config.json")),
        help="Path to config.json",
    )
    args = parser.parse_args()

    srv = SkyProjectorServer((args.bind, args.port), config_path=args.config)
    ip = _local_ip()
    print(f"[sky-projector] Ceiling Projection: http://{ip}:{args.port}/")
    print(f"[sky-projector] Remote Control UI:  http://{ip}:{args.port}/control")
    print(f"[sky-projector] Config file:        {args.config}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n[sky-projector] Shutting down...")
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
