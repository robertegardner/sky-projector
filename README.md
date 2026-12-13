# Sky Projector — Photorealistic Overhead Ceiling Projection

A real-time 60 FPS WebGL ceiling projection system that turns any small HDMI/USB-C projector into a photorealistic window to the air traffic flying overhead. Powered by your [`robertegardner/flights`](https://github.com/robertegardner/flights) Matrix Server (`/api/aircraft`, `/api/weather`), direct local ADS-B feeders (`dump1090`/`readsb` HTTP `aircraft.json` + SBS TCP `:30003` / MLAT `:31003`), or **any address on Earth** (`adsb.lol`/`adsb.fi` + Open-Meteo live clouds & elevation).

Zero external Python dependencies and locally bundled Three.js (`static/vendor/three.module.min.js`) — works 100% offline on your home LAN.

---

## Features

- **Skylight Animation Engine & Straight Flight Paths**: Uses [`cpaczek/skylight`](https://github.com/cpaczek/skylight)'s past-time ground-space fix interpolator (`RENDER_DELAY_SEC`), real-fix polyline comet trails, route plausibility filtering, and **Flat Sky Plan** ceiling geometry by default (true straight flight paths & destination vectors, plus optional **Look-Up Sky Dome** via `P` key).
- **Dual Aircraft Imagery Styles (`V` key)**:
  - **Skylight Luminous** (inspired by [`cpaczek/skylight`](https://github.com/cpaczek/skylight)): Altitude-graded glowing swept-wing glyphs (7 airframe classes + spinning props/rotors), tapering comet trails, curved great-circle destination arcs with miles-to-go, J2000 bright stars + constellations + naked-eye planets, collision-free hairline-leader labels, and a corner overhead spotlight banner.
  - **Photorealistic Airframe**: Shaded airline belly liveries, winglets, turbofans, blinking port/starboard/tail nav lights, 1.05 Hz anti-collision red beacon, twin-burst xenon strobes, automatic landing-light beams below 10,500 ft, and twin billowing contrails.
- **True-Black Ceiling & Full Photorealistic Sky Modes (`B` key)**: Pure `#000000` ceiling background with radial edge-vignette feathering so mini-projectors cast zero gray rectangle glare, or custom GLSL Rayleigh/Mie atmospheric scattering with NOAA solar/lunar ephemeris and live weather-driven volumetric clouds.
- **Replicate Sky from Any Address**: Search any street address, city, landmark, or airport on `/control` (or press `A` on `/`) to teleport your ceiling to that location's real-time Sun/Moon/planets, live Open-Meteo cloud deck, automatic `adsb.im` flight routes, and live overhead air traffic.
- **Separate Remote Control (`/control`)**: Calibrate imagery style, dome vs. map geometry, North rotation (`0–360°`), mirror X/Y (preserving upright readable text), keystone X/Y, glyph scale, comet trails, labels, and sources from your phone without ever displaying menus on your ceiling.

---

## Production Deployment (Docker — `amd64` & `arm64`)

Multi-arch images (`linux/amd64` and `linux/arm64` for Raspberry Pi 4/5 and x86_64 servers) are published automatically to GitHub Container Registry on every push to `main`:

```bash
mkdir -p sky-projector/data && cd sky-projector
curl -fsSLO https://raw.githubusercontent.com/robertegardner/sky-projector/main/docker-compose.yml
docker compose up -d
```

Or run directly with `docker run`:

```bash
docker run -d \
  --name sky-projector \
  --restart unless-stopped \
  -p 8090:8090 \
  -v $(pwd)/data:/data \
  -e SKY_MATRIX_URL="http://192.168.6.62:5000" \
  -e SKY_MATRIX_API_KEY="your-shared-secret" \
  -e SKY_SBS_HOST="192.168.6.141" \
  ghcr.io/robertegardner/sky-projector:latest
```

To build locally instead of pulling from GHCR:

```bash
docker compose up -d --build
```

- **Ceiling Projection (Projector / Fullscreen Browser)**: `http://<host-ip>:8090/`
- **Remote Control & Calibration (Phone / Laptop)**: `http://<host-ip>:8090/control`
- **Health Check**: `http://<host-ip>:8090/healthz`

### Environment Variables (First-Boot Bootstrap)

Variables are applied when `/data/config.json` does not exist yet; subsequent changes made in `/control` persist in `/data/config.json`:

| Variable | Default | Description |
|---|---|---|
| `SKY_PORT` | `8090` | HTTP listen port |
| `SKY_CONFIG` | `/data/config.json` | Persistent config file path |
| `SKY_SOURCE_MODE` | `auto` | `auto` \| `matrix` \| `direct` |
| `SKY_MATRIX_URL` | `""` | `robertegardner/flights` server URL |
| `SKY_MATRIX_API_KEY` | `""` | `X-API-Key` shared secret |
| `SKY_DIRECT_HTTP_URLS` | `""` | Comma-separated `dump1090`/`readsb` `aircraft.json` URLs |
| `SKY_SBS_HOST` / `SKY_SBS_PORT` | `""` / `30003` | Local BaseStation/SBS TCP ADS-B feeder |
| `SKY_MLAT_HOST` / `SKY_MLAT_PORT` | `""` / `31003` | Local MLAT SBS TCP feeder |
| `SKY_OBS_NAME` | `Home` | Home station display name |
| `SKY_OBS_LAT` / `SKY_OBS_LON` | `37.336` / `-89.5353` | Home receiver coordinates |
| `SKY_OBS_ELEV_FT` | `340` | Receiver elevation above sea level (ft) |
| `SKY_MODE` | `full_sky` | `full_sky` \| `true_black` |
| `SKY_LABELS` | `off` | `off` \| `subtle` \| `detailed` |

---

## Running Without Docker (Bare Python 3)

```bash
cp config.example.json config.json
python3 -B server.py --port 8090
```

### Raspberry Pi Kiosk Auto-Launch

```bash
chmod +x kiosk.sh
./kiosk.sh http://127.0.0.1:8090/
```

---

## Projector Keyboard Shortcuts

| Key | Action |
|---|---|
| `F` or double-click | Toggle Fullscreen |
| `A` | Open / close quick Address Sky Teleport bar |
| `V` | Toggle Imagery Style (`Skylight Luminous` ↔ `Photorealistic Airframe`) |
| `P` | Toggle Projection Geometry (`Look-Up Sky Dome` ↔ `Top-Down Radar Map`) |
| `B` | Toggle True-Black Ceiling vs. Full Photorealistic Sky Backdrop |
| `L` | Cycle Flight Labels (`Off` → `Subtle` → `Detailed`) |
| `C` | Toggle N/E/S/W Compass Calibration Grid |
| `T` | Cycle Sky Time (`Live Sun` → `Day` → `Sunset` → `Twilight` → `Night`) |
| `[` / `]` | Nudge North Rotation `-5°` / `+5°` |
| `H` | Briefly show `/control` URL and shortcut hint |

## Running Tests

```bash
python3 -B -m unittest discover -s tests -v
```
