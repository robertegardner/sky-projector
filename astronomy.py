"""Astronomical sun/moon ephemeris and local East-North-Up (ENU) aviation geometry."""

from __future__ import annotations

import datetime as dt
import math
from typing import Any

EARTH_RADIUS_MILES = 3958.7613
EARTH_RADIUS_METERS = 6_371_000.0
FEET_TO_METERS = 0.3048
FEET_PER_MILE = 5280.0


def haversine_miles(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    rlat1 = math.radians(lat1)
    rlat2 = math.radians(lat2)
    a = math.sin(dlat / 2.0) ** 2 + math.cos(rlat1) * math.cos(rlat2) * math.sin(dlon / 2.0) ** 2
    c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))
    return EARTH_RADIUS_MILES * c


def bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    rlat1 = math.radians(lat1)
    rlat2 = math.radians(lat2)
    dlon = math.radians(lon2 - lon1)
    y = math.sin(dlon) * math.cos(rlat2)
    x = math.cos(rlat1) * math.sin(rlat2) - math.sin(rlat1) * math.cos(rlat2) * math.cos(dlon)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def elevation_deg(altitude_ft: float, distance_mi: float, observer_elev_ft: float = 0.0) -> float:
    ground_ft = max(distance_mi * FEET_PER_MILE, 1.0)
    agl_ft = max(float(altitude_ft) - float(observer_elev_ft), 0.0)
    return math.degrees(math.atan2(agl_ft, ground_ft))


def latlon_alt_to_enu_meters(
    obs_lat: float,
    obs_lon: float,
    obs_elev_ft: float,
    ac_lat: float,
    ac_lon: float,
    ac_alt_ft: float,
) -> tuple[float, float, float]:
    """Convert aircraft geodetic position to local tangent-plane (east_m, up_m, north_m)."""
    mean_lat_rad = math.radians((obs_lat + ac_lat) * 0.5)
    north_m = math.radians(ac_lat - obs_lat) * EARTH_RADIUS_METERS
    east_m = math.radians(ac_lon - obs_lon) * EARTH_RADIUS_METERS * math.cos(mean_lat_rad)
    # Account subtly for Earth curvature drop over range (~d^2 / 2R)
    horiz_sq = east_m * east_m + north_m * north_m
    curvature_drop_m = horiz_sq / (2.0 * EARTH_RADIUS_METERS)
    up_m = max(10.0, (float(ac_alt_ft) - float(obs_elev_ft)) * FEET_TO_METERS - curvature_drop_m)
    return round(east_m, 1), round(up_m, 1), round(north_m, 1)


def _julian_day(when_utc: dt.datetime) -> float:
    if when_utc.tzinfo is None:
        when_utc = when_utc.replace(tzinfo=dt.timezone.utc)
    else:
        when_utc = when_utc.astimezone(dt.timezone.utc)
    return when_utc.timestamp() / 86400.0 + 2440587.5


def _equatorial_to_horizontal(ra_rad: float, dec_rad: float, lst_rad: float, lat_rad: float) -> tuple[float, float]:
    """Convert equatorial (RA, Dec) in radians to (azimuth_deg, elevation_deg)."""
    ha = lst_rad - ra_rad
    sin_alt = math.sin(lat_rad) * math.sin(dec_rad) + math.cos(lat_rad) * math.cos(dec_rad) * math.cos(ha)
    elev = math.asin(max(-1.0, min(1.0, sin_alt)))
    cos_az = (math.sin(dec_rad) - math.sin(lat_rad) * sin_alt) / max(1e-6, math.cos(lat_rad) * math.cos(elev))
    az = math.acos(max(-1.0, min(1.0, cos_az)))
    if math.sin(ha) > 0:
        az = 2.0 * math.pi - az
    return math.degrees(az), math.degrees(elev)


# Low-precision J2000 orbital elements for naked-eye planets (Schlyter)
# (name, N0, Nd, i0, w0, wd, a, e0, M0, Md, base_mag)
_PLANET_ELEMENTS = (
    ("Mercury", 48.3313, 3.24587e-5, 7.0047, 29.1241, 1.01444e-5, 0.387098, 0.205635, 168.6562, 4.0923344368, -0.36),
    ("Venus", 76.6799, 2.46590e-5, 3.3946, 54.8910, 1.38374e-5, 0.723330, 0.006773, 48.0052, 1.6021302244, -4.34),
    ("Mars", 49.5574, 2.11081e-5, 1.8497, 286.5016, 2.92961e-5, 1.523688, 0.093405, 18.6021, 0.5240207766, -1.51),
    ("Jupiter", 100.4542, 2.76854e-5, 1.3030, 273.8777, 1.64505e-5, 5.20256, 0.048498, 19.8950, 0.0830853001, -2.20),
    ("Saturn", 113.6634, 2.38980e-5, 2.4886, 339.3939, 2.97661e-5, 9.55475, 0.055546, 316.9670, 0.0334442282, 0.40),
)


def _compute_planets(d: float, sun_lon_rad: float, sun_r: float, obl_rad: float, lst_rad: float, lat_rad: float) -> list[dict[str, Any]]:
    """Compute local azimuth/elevation and approximate magnitude for naked-eye planets above horizon."""
    xs = sun_r * math.cos(sun_lon_rad)
    ys = sun_r * math.sin(sun_lon_rad)
    cos_e, sin_e = math.cos(obl_rad), math.sin(obl_rad)
    out: list[dict[str, Any]] = []

    for name, n0, nd, i0, w0, wd, a, e0, m0, md, base_mag in _PLANET_ELEMENTS:
        N = math.radians((n0 + nd * d) % 360.0)
        inc = math.radians(i0)
        w = math.radians((w0 + wd * d) % 360.0)
        M = math.radians((m0 + md * d) % 360.0)
        E = M + e0 * math.sin(M) * (1.0 + e0 * math.cos(M))

        xv = a * (math.cos(E) - e0)
        yv = a * (math.sqrt(max(0.0, 1.0 - e0 * e0)) * math.sin(E))
        v = math.atan2(yv, xv)
        r = math.hypot(xv, yv)

        vw = v + w
        xh = r * (math.cos(N) * math.cos(vw) - math.sin(N) * math.sin(vw) * math.cos(inc))
        yh = r * (math.sin(N) * math.cos(vw) + math.cos(N) * math.sin(vw) * math.cos(inc))
        zh = r * (math.sin(vw) * math.sin(inc))

        # Geocentric ecliptic -> equatorial
        xg = xh + xs
        yg = yh + ys
        zg = zh
        delta = math.sqrt(xg * xg + yg * yg + zg * zg)

        xe = xg
        ye = yg * cos_e - zg * sin_e
        ze = yg * sin_e + zg * cos_e

        ra = math.atan2(ye, xe)
        dec = math.atan2(ze, math.hypot(xe, ye))
        az_deg, elev_deg = _equatorial_to_horizontal(ra, dec, lst_rad, lat_rad)
        if elev_deg > 0.5:
            mag = base_mag + 5.0 * math.log10(max(0.1, r * delta))
            out.append({
                "name": name,
                "az": round(az_deg, 2),
                "elev": round(elev_deg, 2),
                "mag": round(mag, 2),
            })
    return out


def solar_position(lat: float, lon: float, when_utc: dt.datetime | None = None) -> dict[str, Any]:
    """Compute real solar elevation, azimuth, lunar phase, sidereal time, and planets."""
    now = when_utc or dt.datetime.now(dt.timezone.utc)
    jd = _julian_day(now)
    d = jd - 2451545.0  # days since J2000.0

    # Mean longitude & mean anomaly of the Sun (deg)
    g_deg = (357.529 + 0.98560028 * d) % 360.0
    g = math.radians(g_deg)
    q = (280.459 + 0.98564736 * d) % 360.0
    l_sun = math.radians((q + 1.915 * math.sin(g) + 0.020 * math.sin(2.0 * g)) % 360.0)
    sun_r = 1.00014 - 0.01671 * math.cos(g) - 0.00014 * math.cos(2.0 * g)
    e = math.radians(23.439 - 0.00000036 * d)

    sin_l = math.sin(l_sun)
    cos_l = math.cos(l_sun)
    ra = math.atan2(math.cos(e) * sin_l, cos_l)
    decl = math.asin(max(-1.0, min(1.0, math.sin(e) * sin_l)))

    # Greenwich & Local Mean Sidereal Time
    gmst_deg = (280.46061837 + 360.98564736629 * d) % 360.0
    lst_deg = (gmst_deg + lon) % 360.0
    lst = math.radians(lst_deg)
    lat_rad = math.radians(lat)

    sun_az_deg, sun_elev_deg = _equatorial_to_horizontal(ra, decl, lst, lat_rad)

    # Real low-precision lunar ephemeris (Schlyter / Meeus, ~0.3 deg accuracy)
    l_moon = math.radians((218.316 + 13.176396 * d) % 360.0)
    m_moon = math.radians((134.963 + 13.064993 * d) % 360.0)
    f_moon = math.radians((93.272 + 13.229350 * d) % 360.0)

    lon_m = l_moon + math.radians(6.289 * math.sin(m_moon))
    lat_m = math.radians(5.128 * math.sin(f_moon))

    sin_lm, cos_lm = math.sin(lon_m), math.cos(lon_m)
    sin_bm, cos_bm = math.sin(lat_m), math.cos(lat_m)
    sin_e, cos_e = math.sin(e), math.cos(e)

    ra_m = math.atan2(sin_lm * cos_e - math.tan(lat_m) * sin_e, cos_lm)
    decl_m = math.asin(max(-1.0, min(1.0, sin_bm * cos_e + cos_bm * sin_e * sin_lm)))

    moon_az_deg, moon_elev_deg = _equatorial_to_horizontal(ra_m, decl_m, lst, lat_rad)

    # True lunar phase (0 = new, 0.25 = first quarter, 0.5 = full, 0.75 = last quarter)
    elong_rad = (lon_m - l_sun) % (2.0 * math.pi)
    moon_phase = elong_rad / (2.0 * math.pi)
    moon_illum = 0.5 * (1.0 - math.cos(elong_rad))
    moon_waning = moon_phase > 0.5

    planets = _compute_planets(d, l_sun, sun_r, e, lst, lat_rad)

    if sun_elev_deg >= 12.0:
        phase = "day"
    elif sun_elev_deg >= -2.5:
        phase = "sunset"
    elif sun_elev_deg >= -12.0:
        phase = "twilight"
    else:
        phase = "night"

    return {
        "sun_elevation_deg": round(sun_elev_deg, 2),
        "sun_azimuth_deg": round(sun_az_deg, 2),
        "moon_elevation_deg": round(moon_elev_deg, 2),
        "moon_azimuth_deg": round(moon_az_deg, 2),
        "moon_phase": round(moon_phase, 3),
        "moon_illumination": round(moon_illum, 3),
        "moon_waning": moon_waning,
        "lst_deg": round(lst_deg, 3),
        "obs_lat": round(lat, 5),
        "planets": planets,
        "sky_phase": phase,
    }


def apply_time_override(solar: dict[str, Any], override: str) -> dict[str, Any]:
    out = dict(solar)
    if override == "day":
        out.update({"sun_elevation_deg": 48.0, "sun_azimuth_deg": 165.0, "sky_phase": "day"})
    elif override == "sunset":
        out.update({"sun_elevation_deg": 3.5, "sun_azimuth_deg": 262.0, "sky_phase": "sunset"})
    elif override == "twilight":
        out.update({"sun_elevation_deg": -6.5, "sun_azimuth_deg": 280.0, "sky_phase": "twilight"})
    elif override == "night":
        out.update({"sun_elevation_deg": -28.0, "sun_azimuth_deg": 315.0, "sky_phase": "night"})
    return out
