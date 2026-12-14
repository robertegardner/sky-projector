"""Unit and end-to-end HTTP/SSE integration tests for Sky Projector."""

from __future__ import annotations

import datetime as dt
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from airports_data import compute_runway_spotter_site, lookup_airport
from astronomy import (
    apply_time_override,
    bearing_deg,
    elevation_deg,
    haversine_miles,
    latlon_alt_to_enu_meters,
    solar_position,
)
from config_store import MASK, ConfigStore
from remote_sky import RemoteSkyProvider, RouteResolver, parse_readsb_remote, pick_route_leg, wmo_code_to_condition
from server import SkyProjectorServer
from telemetry import (
    SbsStore,
    TelemetryEngine,
    clean_aircraft_type,
    is_route_plausible,
    merge_aircraft,
    parse_dump1090_payload,
    parse_sbs_line,
    weather_to_cloud_cover,
)


class _MockMatrixHandler(BaseHTTPRequestHandler):
    expected_key = "test-secret-xyz"

    def log_message(self, format, *args):  # noqa: A002
        return

    def do_GET(self):
        if self.headers.get("X-API-Key") != self.expected_key:
            self.send_response(401)
            self.end_headers()
            self.wfile.write(b'{"error":"unauthorized"}')
            return

        if self.path.startswith("/api/aircraft"):
            payload = {
                "status": "LIVE",
                "aircraft": [
                    {
                        "hex": "A4F102",
                        "callsign": "DAL412",
                        "lat": 37.36,
                        "lon": -89.51,
                        "altitude": 33000,
                        "speed": 468.0,
                        "heading": 45.0,
                        "vert_rate": 0,
                        "aircraft_type": "B77W",
                        "airline": "Delta Air Lines",
                        "origin_iata": "DFW",
                        "dest_iata": "DTW",
                        "mlat": False,
                    }
                ],
            }
        elif self.path.startswith("/api/weather"):
            payload = {"configured": True, "weather": {"condition": "partlycloudy", "wind_speed": 14.0, "temp": 68}}
        elif self.path.startswith("/api/status"):
            payload = {"feed_status": "LIVE", "home_name": "Cape Girardeau", "uptime": "04:12:00"}
        elif self.path.startswith("/api/config"):
            payload = {
                "home_name": "Cape Girardeau",
                "home_lat": 37.336,
                "home_lon": -89.5353,
                "adsb_host": "192.168.6.141",
                "adsb_port": 30003,
            }
        else:
            self.send_response(404)
            self.end_headers()
            return

        raw = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class SkyProjectorTestSuite(unittest.TestCase):
    def test_dockerfile_copies_all_root_python_modules(self):
        root = Path(__file__).resolve().parents[1]
        dockerfile_lines = (root / "Dockerfile").read_text(encoding="utf-8").splitlines()
        copied_tokens: set[str] = set()
        for raw in dockerfile_lines:
            line = raw.strip()
            if line.upper().startswith("COPY "):
                parts = [p for p in line.split()[1:] if not p.startswith("--")]
                if len(parts) >= 2:
                    copied_tokens.update(parts[:-1])

        root_py_files = {p.name for p in root.glob("*.py")}
        self.assertGreaterEqual(len(root_py_files), 6)
        if "*.py" not in copied_tokens and "." not in copied_tokens:
            missing = sorted(root_py_files - copied_tokens)
            self.assertEqual(missing, [], f"Dockerfile COPY is missing runtime modules: {missing}")
        self.assertIn("static", copied_tokens)

    def test_astronomy_and_enu_geometry(self):
        self.assertAlmostEqual(haversine_miles(37.336, -89.5353, 37.336, -89.5353), 0.0, places=3)
        self.assertAlmostEqual(bearing_deg(37.0, -89.5, 38.0, -89.5), 0.0, delta=0.5)
        self.assertAlmostEqual(bearing_deg(37.0, -89.5, 37.0, -88.5), 90.0, delta=1.0)
        self.assertAlmostEqual(elevation_deg(5620, 1.0, 340.0), 45.0, delta=0.2)

        east, up, north = latlon_alt_to_enu_meters(37.336, -89.5353, 340.0, 37.346, -89.5253, 10340.0)
        self.assertGreater(east, 700.0)
        self.assertGreater(north, 900.0)
        self.assertAlmostEqual(up, 3048.0, delta=25.0)

        # Solar noon in central US (~18:00 UTC) should be well above horizon
        noon = solar_position(37.336, -89.5353, dt.datetime(2026, 6, 21, 18, 0, tzinfo=dt.timezone.utc))
        self.assertGreater(noon["sun_elevation_deg"], 65.0)
        self.assertEqual(noon["sky_phase"], "day")

        midnight = solar_position(37.336, -89.5353, dt.datetime(2026, 6, 21, 6, 0, tzinfo=dt.timezone.utc))
        self.assertLess(midnight["sun_elevation_deg"], -15.0)
        self.assertEqual(midnight["sky_phase"], "night")

        # Near New Moon on 2026-12-12 06:00 UTC (midnight CST): Moon is near Sun -> below horizon & low illumination
        new_moon_night = solar_position(37.336, -89.5353, dt.datetime(2026, 12, 12, 6, 0, tzinfo=dt.timezone.utc))
        self.assertLess(new_moon_night["moon_elevation_deg"], 0.0)
        self.assertLess(new_moon_night["moon_illumination"], 0.2)
        self.assertIn("lst_deg", new_moon_night)
        self.assertGreaterEqual(new_moon_night["lst_deg"], 0.0)
        self.assertLess(new_moon_night["lst_deg"], 360.0)
        self.assertIsInstance(new_moon_night["planets"], list)
        for pl in new_moon_night["planets"]:
            self.assertIn(pl["name"], ("Mercury", "Venus", "Mars", "Jupiter", "Saturn"))
            self.assertGreater(pl["elev"], 0.0)

        sunset_ov = apply_time_override(noon, "sunset")
        self.assertEqual(sunset_ov["sky_phase"], "sunset")

    def test_config_store_masking_and_persistence(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "config.json"
            store = ConfigStore(cfg_path)
            store.update({
                "sources": {"matrix_url": "http://192.168.6.62:5000", "matrix_api_key": "super-secret"},
                "projector": {
                    "visual_style": "photoreal",
                    "projection_mode": "map",
                    "sky_mode": "true_black",
                    "north_offset_deg": 405.0,
                    "fov_deg": 999,
                    "trail_seconds": 90,
                },
            })

            pub = store.get_public()
            self.assertEqual(pub["sources"]["matrix_api_key"], MASK)
            self.assertEqual(pub["projector"]["visual_style"], "photoreal")
            self.assertEqual(pub["projector"]["projection_mode"], "map")
            self.assertEqual(pub["projector"]["trail_seconds"], 90)
            self.assertEqual(pub["projector"]["sky_mode"], "true_black")
            self.assertEqual(pub["projector"]["north_offset_deg"], 45.0)
            self.assertEqual(pub["projector"]["fov_deg"], 145.0)

            # Invalid enum values sanitize back to Skylight Flat Sky Plan defaults
            store.update({"projector": {"visual_style": "bogus", "projection_mode": "bogus"}})
            self.assertEqual(store.get()["projector"]["visual_style"], "skylight")
            self.assertEqual(store.get()["projector"]["projection_mode"], "map")

            # Echoing "***" back from browser must NOT overwrite stored key
            store.update({"sources": {"matrix_api_key": MASK}, "projector": {"labels": "subtle"}})
            self.assertEqual(store.get()["sources"]["matrix_api_key"], "super-secret")
            self.assertEqual(store.get()["projector"]["labels"], "subtle")

            # Reloading from disk preserves settings
            reloaded = ConfigStore(cfg_path)
            self.assertEqual(reloaded.get()["sources"]["matrix_api_key"], "super-secret")
            self.assertEqual(reloaded.get()["projector"]["labels"], "subtle")

            # Verify SKY_* env bootstrap seeds a brand-new Docker config cleanly
            env_cfg_path = Path(tmp) / "env_config.json"
            prev_env = {k: os.environ.get(k) for k in ("SKY_SBS_HOST", "SKY_MODE", "SKY_OBS_NAME")}
            try:
                os.environ["SKY_SBS_HOST"] = "10.0.0.50"
                os.environ["SKY_MODE"] = "true_black"
                os.environ["SKY_OBS_NAME"] = "DockerHome"
                env_store = ConfigStore(env_cfg_path)
                self.assertEqual(env_store.get()["sources"]["sbs_host"], "10.0.0.50")
                self.assertEqual(env_store.get()["projector"]["sky_mode"], "true_black")
                self.assertEqual(env_store.get()["observer"]["name"], "DockerHome")
            finally:
                for k, v in prev_env.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v

    def test_sbs_and_dump1090_parsers_and_merge(self):
        store = SbsStore(max_seen_sec=60.0, max_pos_age_sec=45.0)
        now = 1000.0
        for line in (
            "MSG,1,1,1,A01234,1,2026/12/11,10:00:00,2026/12/11,10:00:00,UAL99,,,,,,,,,,,",
            "MSG,3,1,1,A01234,1,2026/12/11,10:00:01,2026/12/11,10:00:01,,31000,,,37.35,-89.52,,,,,,",
            "MSG,4,1,1,A01234,1,2026/12/11,10:00:02,2026/12/11,10:00:02,,,455.0,120.0,,,600,,,,,",
            "MSG,6,1,1,A01234,1,2026/12/11,10:00:03,2026/12/11,10:00:03,,,,,,,,7700,,,,",
        ):
            rec = parse_sbs_line(line)
            self.assertIsNotNone(rec)
            store.upsert(rec, now=now)

        snap = store.snapshot(now=now + 1.0)
        self.assertEqual(len(snap), 1)
        self.assertEqual(snap[0]["callsign"], "UAL99")
        self.assertEqual(snap[0]["altitude"], 31000)
        self.assertEqual(snap[0]["squawk"], "7700")
        self.assertEqual(len(store.snapshot(now=now + 50.0)), 0)

        http_rows = parse_dump1090_payload({
            "aircraft": [
                {"hex": "a01234", "flight": "UAL99 ", "lat": 37.36, "lon": -89.51, "alt_baro": 31200, "gs": 460, "track": 122, "t": "B739", "category": "A3", "seen_pos": 0.4},
                {"hex": "ae0001", "flight": "RCH12", "lat": 37.34, "lon": -89.53, "alt_baro": "ground", "type": "adsb_icao", "mlat": ["lat"]},
            ]
        })
        self.assertEqual(len(http_rows), 2)
        self.assertEqual(http_rows[0]["category"], "A3")
        self.assertEqual(http_rows[1]["altitude"], 0)
        self.assertEqual(http_rows[1]["aircraft_type"], "")
        self.assertEqual(clean_aircraft_type("adsb_icao"), "")
        self.assertEqual(clean_aircraft_type("E75L"), "E75L")
        self.assertTrue(http_rows[1]["mlat"])

        # Fresher dump1090 packet with link type="adsb_icao" must NEVER overwrite Matrix Server's "E75L"
        ej_merged = merge_aircraft(
            {"hex": "AE0001", "aircraft_type": "E75L", "airline": "SkyWest", "pos_age": 3.0, "source": "matrix"},
            http_rows[1],
        )
        self.assertEqual(ej_merged["aircraft_type"], "E75L")

        # Terminal downwind approach leg 8 miles north of ORD flying 90° East (YUL -> ORD) MUST stay plausible
        self.assertTrue(is_route_plausible({
            "lat": 42.0916, "lon": -87.8618, "altitude": 6800, "heading": 90.0,
            "origin_lat": 45.4706, "origin_lon": -73.7408,
            "dest_lat": 41.9786, "dest_lon": -87.9048,
        }, 41.9799, -87.9098))
        self.assertTrue(is_route_plausible({
            "lat": 37.36, "lon": -89.51, "altitude": 33000, "heading": 45.0,
            "origin_lat": 32.8998, "origin_lon": -97.0403,
            "dest_lat": 42.2124, "dest_lon": -83.3534,
        }, 37.336, -89.5353))
        self.assertFalse(is_route_plausible({
            "lat": 37.36, "lon": -89.51, "altitude": 6500, "heading": 225.0,
            "origin_lat": 32.8998, "origin_lon": -97.0403,
            "dest_lat": 42.2124, "dest_lon": -83.3534,
        }, 37.336, -89.5353))

        merged = merge_aircraft(
            {"hex": "A01234", "airline": "United Airlines", "origin_iata": "ORD", "dest_iata": "IAH", "pos_age": 4.0, "source": "matrix"},
            http_rows[0],
        )
        self.assertEqual(merged["airline"], "United Airlines")
        self.assertEqual(merged["altitude"], 31200)
        self.assertEqual(merged["source"], "matrix")

        w = weather_to_cloud_cover({"condition": "overcast", "wind_speed": 18}, "weather")
        self.assertGreater(w["cloud_cover"], 0.8)

    def test_route_resolver_resolves_and_caches_routes(self):
        def fake_get(url, timeout=3.5):
            if "SKW5685" in url:
                return {
                    "response": {
                        "flightroute": {
                            "airline": {"name": "SkyWest Airlines"},
                            "origin": {"iata_code": "YUL", "municipality": "Montréal", "latitude": 45.4706, "longitude": -73.7408},
                            "destination": {"iata_code": "ORD", "municipality": "Chicago", "latitude": 41.9786, "longitude": -87.9048},
                        }
                    }
                }
            return {}

        def fake_post(url, body, timeout=6.0):
            return [
                {
                    "callsign": "BAW117",
                    "plausible": True,
                    "_airports": [
                        {"iata": "LHR", "location": "London", "lat": 51.47, "lon": -0.45},
                        {"iata": "JFK", "location": "New York", "lat": 40.64, "lon": -73.78},
                    ],
                },
                {
                    "callsign": "BAD999",
                    "plausible": False,
                    "_airports": [
                        {"iata": "XWA", "location": "Williston", "lat": 48.25, "lon": -103.75},
                        {"iata": "DEN", "location": "Denver", "lat": 39.86, "lon": -104.67},
                    ],
                },
            ]

        resolver = RouteResolver(http_post=fake_post, http_get=fake_get)
        # First-sight enrich_sync_and_queue resolves SKW5685 via adsbdb within the initial wait window
        skw = [{"callsign": "SKW5685", "lat": 42.09, "lon": -87.86, "heading": 90.0}]
        resolver.enrich_sync_and_queue(skw)
        self.assertEqual(skw[0]["origin_iata"], "YUL")
        self.assertEqual(skw[0]["dest_iata"], "ORD")
        self.assertEqual(skw[0]["airline"], "SkyWest Airlines")

        # Fallback to http://adsb.im/api/0/routeset when adsbdb misses, ignoring plausible=False entries
        resolved = resolver.resolve_batch_now([
            ("BAW117", 51.48, -0.44, 270.0),
            ("BAD999", 42.09, -87.86, 90.0),
        ])
        self.assertEqual(resolved["BAW117"]["origin_iata"], "LHR")
        self.assertEqual(resolved["BAW117"]["dest_iata"], "JFK")
        self.assertEqual(resolved["BAW117"]["origin_name"], "London")
        self.assertEqual(resolved["BAW117"]["dest_name"], "New York")
        self.assertNotIn("BAD999", resolved)

        planes = [{"callsign": "BAW117", "lat": 51.48, "lon": -0.44, "heading": 270.0}]
        resolver.enrich_sync_and_queue(planes)
        self.assertEqual(planes[0]["origin_iata"], "LHR")
        self.assertEqual(planes[0]["dest_iata"], "JFK")
        self.assertEqual(planes[0]["dest_name"], "New York")
        self.assertAlmostEqual(planes[0]["dest_lat"], 40.64, places=2)
        self.assertAlmostEqual(planes[0]["dest_lon"], -73.78, places=2)

    def test_end_to_end_server_with_mock_matrix_and_sse(self):
        mock_matrix = HTTPServer(("127.0.0.1", 0), _MockMatrixHandler)
        mock_port = mock_matrix.server_address[1]
        mt = threading.Thread(target=mock_matrix.serve_forever, daemon=True)
        mt.start()

        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "config.json"
            srv = SkyProjectorServer(("127.0.0.1", 0), config_path=cfg_path, auto_start_poller=False)

            def fake_routeset(url, body, timeout=6.0):
                return [
                    {
                        "callsign": "DAL412",
                        "_airports": [
                            {"iata": "DFW", "location": "Dallas/Fort Worth", "lat": 32.8998, "lon": -97.0403},
                            {"iata": "DTW", "location": "Detroit", "lat": 42.2124, "lon": -83.3534},
                        ],
                    },
                    {
                        "callsign": "BAW117",
                        "_airports": [
                            {"iata": "LHR", "location": "London", "lat": 51.47, "lon": -0.45},
                            {"iata": "JFK", "location": "New York", "lat": 40.64, "lon": -73.78},
                        ],
                    },
                ]

            srv.telemetry.route_resolver = RouteResolver(http_post=fake_routeset)
            srv.telemetry.route_resolver.resolve_batch_now([
                ("DAL412", 37.36, -89.51, 45.0),
                ("BAW117", 51.48, -0.44, 270.0),
            ])
            srv_port = srv.server_address[1]
            st = threading.Thread(target=srv.serve_forever, daemon=True)
            st.start()

            try:
                base = f"http://127.0.0.1:{srv_port}"

                # Health check endpoint for Docker HEALTHCHECK
                hz = json.loads(urllib.request.urlopen(f"{base}/healthz").read().decode("utf-8"))
                self.assertTrue(hz["ok"])

                # Static HTML + bundled offline Three.js
                html = urllib.request.urlopen(f"{base}/").read().decode("utf-8")
                self.assertIn("gl-canvas", html)
                self.assertIn("sky-canvas", html)
                self.assertIn("craft-canvas", html)
                ctrl = urllib.request.urlopen(f"{base}/control").read().decode("utf-8")
                self.assertIn("Sky Projector Remote Control", ctrl)
                cmp_html = urllib.request.urlopen(f"{base}/compare").read().decode("utf-8")
                self.assertIn("VerbatimSkylightRenderer", cmp_html)
                sl_html = urllib.request.urlopen(f"{base}/skylight").read().decode("utf-8")
                self.assertIn("skylight-canvas", sl_html)
                self.assertIn("plane-card", sl_html)
                sl_ctrl = urllib.request.urlopen(f"{base}/skylight/control").read().decode("utf-8")
                self.assertIn("Ceiling Tracker", sl_ctrl)
                self.assertIn("Planetarium mode", sl_ctrl)
                spotter_html = urllib.request.urlopen(f"{base}/spotter").read().decode("utf-8")
                self.assertIn("gl-canvas", spotter_html)
                three_js = urllib.request.urlopen(f"{base}/static/vendor/three.module.min.js").read()
                self.assertGreater(len(three_js), 500_000)

                # Verify bundled /api/airport and /api/tle endpoints for Skylight replica
                sfo_ap = json.loads(urllib.request.urlopen(f"{base}/api/airport?code=KSFO").read().decode("utf-8"))
                self.assertEqual(sfo_ap["name"], "SFO")
                self.assertGreaterEqual(len(sfo_ap["runways"]), 4)
                tles = json.loads(urllib.request.urlopen(f"{base}/api/tle").read().decode("utf-8"))
                self.assertTrue(any("ISS" in t["name"] for t in tles))

                # Verify OurAirports CSV parser for non-bundled worldwide airports
                def fake_ourairports_get(url: str) -> str:
                    if url.endswith("airports.csv"):
                        return (
                            "id,ident,type,name,latitude_deg,longitude_deg,icao_code,iata_code\n"
                            '1,EDDF,large_airport,"Frankfurt am Main Airport",50.0333,8.5705,EDDF,FRA\n'
                        )
                    if url.endswith("runways.csv"):
                        return (
                            "id,airport_ref,airport_ident,length_ft,width_ft,surface,lighted,closed,"
                            "le_ident,le_latitude_deg,le_longitude_deg,he_ident,he_latitude_deg,he_longitude_deg\n"
                            "10,1,EDDF,13123,197,ASP,1,0,07C,50.0326,8.5346,25C,50.0451,8.5870\n"
                        )
                    raise AssertionError(url)

                eddf = lookup_airport("FRA", cache_dir=Path(tmp), http_get_text=fake_ourairports_get)
                self.assertEqual(eddf["icao"], "EDDF")
                self.assertEqual(eddf["name"], "FRA")
                self.assertEqual(len(eddf["runways"]), 1)

                # Verify Skylight config patch & reset preserve data source credentials
                sl_req = urllib.request.Request(
                    f"{base}/api/config",
                    data=json.dumps({
                        "skylight": {
                            "theme": "focus",
                            "radiusMiles": 8.5,
                            "labelRotationDeg": 180,
                            "skyTimeOffsetMin": 120,
                        }
                    }).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(sl_req) as resp:
                    sl_body = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(sl_body["sky"]["skylight"]["theme"], "focus")
                self.assertAlmostEqual(sl_body["sky"]["skylight"]["radiusMiles"], 8.5)
                self.assertEqual(sl_body["sky"]["skylight"]["labelRotationDeg"], 180.0)
                self.assertEqual(sl_body["sky"]["skylight"]["skyTimeOffsetMin"], 120)

                rst_req = urllib.request.Request(
                    f"{base}/api/skylight/reset",
                    data=b"{}",
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(rst_req) as resp:
                    rst_body = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(rst_body["sky"]["skylight"]["theme"], "ambient")
                self.assertEqual(rst_body["sky"]["skylight"]["skyTimeOffsetMin"], 0)

                # Configure Matrix Server via POST /api/config
                req = urllib.request.Request(
                    f"{base}/api/config",
                    data=json.dumps({
                        "sources": {
                            "mode": "matrix",
                            "matrix_url": f"http://127.0.0.1:{mock_port}",
                            "matrix_api_key": "test-secret-xyz",
                        },
                        "projector": {"sky_mode": "true_black", "labels": "subtle"},
                    }).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req) as resp:
                    body = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(body["ok"])
                self.assertEqual(body["sky"]["status"], "LIVE")
                self.assertEqual(body["sky"]["count"], 1)
                self.assertEqual(body["sky"]["aircraft"][0]["callsign"], "DAL412")
                self.assertGreater(body["sky"]["aircraft"][0]["up_m"], 9000.0)
                self.assertGreater(body["sky"]["aircraft"][0]["miles_to_go"], 400)
                self.assertIn("dest_bearing", body["sky"]["aircraft"][0])
                self.assertEqual(body["sky"]["weather"]["condition"], "partlycloudy")

                # Verify SSE /events delivers immediate sky frame
                with urllib.request.urlopen(f"{base}/events", timeout=3.0) as sse:
                    ev_line = sse.readline().decode("utf-8").strip()
                    data_line = sse.readline().decode("utf-8").strip()
                self.assertEqual(ev_line, "event: sky")
                self.assertTrue(data_line.startswith("data: "))
                sse_snap = json.loads(data_line[6:])
                self.assertEqual(sse_snap["aircraft"][0]["callsign"], "DAL412")

                # Verify calibration flight toggle
                cal_req = urllib.request.Request(
                    f"{base}/api/calibration-flight",
                    data=b'{"enabled": true, "duration_sec": 30}',
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(cal_req) as resp:
                    cal_body = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(cal_body["calibration_active"])
                sky_cal = json.loads(urllib.request.urlopen(f"{base}/api/sky").read().decode("utf-8"))
                self.assertGreaterEqual(sky_cal["count"], 3)

                # Verify remote address viewpoint switching with stubbed RemoteSkyProvider
                def fake_http(url, timeout=5.0):
                    if "nominatim" in url:
                        return [{
                            "lat": "51.4700",
                            "lon": "-0.4543",
                            "name": "Heathrow Airport",
                            "display_name": "Heathrow Airport, London, UK",
                            "address": {"city": "London", "country": "United Kingdom"},
                        }]
                    if "adsb.lol" in url:
                        return {
                            "ac": [{
                                "hex": "40093b",
                                "flight": "BAW117 ",
                                "lat": 51.48,
                                "lon": -0.44,
                                "alt_baro": 14500,
                                "gs": 340.0,
                                "track": 270.0,
                                "t": "B77W",
                                "seen_pos": 0.5,
                            }]
                        }
                    if "open-meteo" in url:
                        return {
                            "elevation": 25.0,
                            "current": {"cloud_cover": 64, "wind_speed_10m": 15.0, "weather_code": 2, "temperature_2m": 49.0},
                        }
                    raise RuntimeError(f"Unexpected URL {url}")

                srv.telemetry.remote_sky = RemoteSkyProvider(http_get=fake_http)

                geo_resp = json.loads(urllib.request.urlopen(f"{base}/api/geocode?q=Heathrow").read().decode("utf-8"))
                self.assertTrue(geo_resp["ok"])
                self.assertEqual(geo_resp["results"][0]["label"], "Heathrow Airport, London")

                vp_req = urllib.request.Request(
                    f"{base}/api/viewpoint",
                    data=json.dumps({"mode": "address", "address": "Heathrow"}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(vp_req) as resp:
                    vp_body = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(vp_body["ok"])
                self.assertEqual(vp_body["sky"]["viewpoint"]["mode"], "address")
                self.assertEqual(vp_body["sky"]["airport"]["name"], "LHR")
                self.assertEqual(vp_body["sky"]["weather"]["cloud_cover"], 0.64)
                baw = next(a for a in vp_body["sky"]["aircraft"] if a["callsign"] == "BAW117")
                self.assertAlmostEqual(baw["pos_age"], 0.5, delta=0.2)

                # Verify cached remote calls advance pos_age smoothly instead of freezing it
                now_box = [1000.0]
                provider = RemoteSkyProvider(http_get=fake_http, clock=lambda: now_box[0])
                _, first_rows = provider.fetch_aircraft(51.47, -0.45, 25.0)
                now_box[0] = 1004.0
                _, cached_rows = provider.fetch_aircraft(51.47, -0.45, 25.0)
                self.assertAlmostEqual(cached_rows[0]["pos_age"], first_rows[0]["pos_age"] + 4.0, delta=0.1)

                # Verify one-click Runway Spotter auto-preset & active threshold solver
                ksan = lookup_airport("KSAN")
                east_flow = compute_runway_spotter_site(
                    ksan,
                    [{"lat": 32.742, "lon": -117.245, "altitude": 950, "heading": 105.0}],
                )
                self.assertEqual(east_flow["runway_ident"], "09")
                self.assertEqual(east_flow["inbound_count"], 1)

                sp_req = urllib.request.Request(
                    f"{base}/api/spotter-preset",
                    data=json.dumps({"airport": "KSAN", "target": "both", "demo_pass": True}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(sp_req) as resp:
                    sp_body = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(sp_body["ok"])
                self.assertEqual(sp_body["config"]["projector"]["projection_mode"], "flyover")
                self.assertEqual(sp_body["config"]["projector"]["sky_mode"], "true_black")
                self.assertEqual(sp_body["config"]["projector"]["visual_style"], "photoreal")
                self.assertAlmostEqual(sp_body["config"]["skylight"]["radiusMiles"], 2.5)
                self.assertEqual(sp_body["config"]["skylight"]["projectionMode"], "sky")
                self.assertTrue(any(a["callsign"] == "SWA3115" for a in sp_body["sky"]["aircraft"]))

                # Return to home sky cleanly
                home_req = urllib.request.Request(
                    f"{base}/api/viewpoint",
                    data=b'{"mode": "home"}',
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(home_req) as resp:
                    home_body = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(home_body["sky"]["viewpoint"]["mode"], "home")
            finally:
                srv.shutdown()
                srv.server_close()
                mock_matrix.shutdown()
                mock_matrix.server_close()


if __name__ == "__main__":
    unittest.main()
