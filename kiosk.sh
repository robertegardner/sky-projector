#!/usr/bin/env bash
# Launch Sky Projector in frameless fullscreen WebGL kiosk mode on Raspberry Pi / Linux HDMI projector.
set -euo pipefail

URL="${1:-http://127.0.0.1:8090/}"
BROWSER="$(command -v chromium-browser || command -v chromium || command -v google-chrome || true)"

if [ -z "$BROWSER" ]; then
  echo "Error: chromium or google-chrome not found. Install with: sudo apt install chromium" >&2
  exit 1
fi

# Prevent X11 screen blanking if running under Xorg
if command -v xset >/dev/null 2>&1 && [ -n "${DISPLAY:-}" ]; then
  xset s off || true
  xset -dpms || true
  xset s noblank || true
fi

exec "$BROWSER" \
  --kiosk \
  --app="$URL" \
  --start-fullscreen \
  --noerrdialogs \
  --disable-infobars \
  --disable-session-crashed-bubble \
  --disable-features=TranslateUI \
  --autoplay-policy=no-user-gesture-required \
  --ignore-gpu-blocklist \
  --enable-gpu-rasterization \
  --enable-zero-copy \
  --overscroll-history-navigation=0
