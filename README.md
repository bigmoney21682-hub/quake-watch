# Quake Watch Florida

A real-time earthquake forecasting system for Florida, built on Eric Dollard's electrical theory of the Earth: the crust carries telluric currents, and the ionosphere acts as the upper plate of a planetary capacitor. Quake Watch streams telluric, ionospheric and geomagnetic signals, scores each against its own baseline, issues forecasts when they move out of range, and alerts on anomalies and on earthquakes nearby. Installs as a PWA.

## Data sources (all public, CORS-enabled, no API keys)

| Signal | Source | Cadence |
|---|---|---|
| Telluric / geoelectric field Ex, Ey, \|E\| (FL grid mean) | NOAA SWPC `US-Canada-1D` geoelectric model | 1 min |
| Ionospheric TEC + TEC anomaly (FL grid mean) | NOAA SWPC GloTEC | 10 min |
| Geomagnetic H, Z | USGS Geomagnetism, BSL (Stennis, MS) by default | 1 min |
| ULF Z/H polarization ratio | derived from H, Z (60-min rolling std of 1-min diffs) | 30 min |
| Kp, Dst, solar wind speed, IMF Bz | NOAA SWPC | 1 min to 3 h |
| Solar flux F10.7, GOES X-ray (flare class), running a-index | NOAA SWPC | 1 min to daily |
| Earth-signal audio (optional, e.g. EPD Laboratories ELF/VLF) | URL you paste into Settings | live |
| Earthquakes within radius of central FL | USGS FDSN event API | live |

## How the index works

Each local signal (telluric |E|, TEC anomaly, Z/H ratio) gets a robust z-score (median/MAD) against its trailing 7 days. The **precursor index** is the RMS of those z-scores. Levels: `baseline` (not enough history) → `quiet` → `watch` (≥ ⅔ threshold) → `elevated` (≥ threshold, default 3). When Kp ≥ 5 or Dst ≤ −50 nT the level shows as `storm`. In Dollard's model the sun is the charging source of the Earth capacitor, so by default a storm still counts toward a forecast (`stormGate: false`). The self-tuner tests the other choice too.

## Forecasts and scoring

Four triggers open a **forecast window** (default: M2.5+ within 500 miles in the next 7 days). Several can be active at once, but only one per trigger, so each trigger keeps its own record:

1. **Telluric/ionospheric anomaly**: the precursor index crosses the threshold, meaning the capacitor's plates (crust and ionosphere) are off baseline together.
2. **Solar charging**: the sun's electrical input surges (an M-class flare or larger in 24 h, F10.7 ≥ 20% above its 30-day median, Kp ≥ 5, solar wind ≥ 370 mi/s, or IMF Bz ≤ −10 nT) while at least one Florida signal responds with |z| ≥ 2.
3. **Solar/seismic coincidence**: solar input rising while quakes inside the radius run at ≥ 2× their 30-day rate.
4. **Learned model**: the machine-learned probability (below) reaches 2× the usual rate. This trigger only fires once the model has proven skill.

Every active forecast is listed on the Monitor tab. When its window closes it leaves the Monitor tab and stays on the Events tab's scorecard. Each forecast is scored automatically against USGS as a **hit** or **miss**, and the scorecard breaks the results down by trigger. It compares the hit rate with the chance of a quake by luck alone, a Poisson estimate from the last 5 years of USGS counts (about 14% per 7-day window at the default settings). The method only earns trust if it beats that rate over many forecasts.

**Notifications go out only for newly issued forecasts.** Quakes, index changes and hit/miss results are logged on the Events tab without a notification.

## Self-tuning and machine learning

Once a day the cloud collector:

- **Replays** its stored precursor-index history (kept for 400 days) against real USGS quakes for every combination of threshold {2, 2.5, 3, 3.5, 4, 5} × window {3, 5, 7, 10, 14 days} × storms counted or gated. It scores each combination by skill over luck, z = (hits − expected) / √Σp(1−p). The best one is adopted only if it has at least 8 replayed forecasts and z ≥ 3.2 (about p 0.04 after correcting for the 60 combinations tried). Otherwise the defaults stay.
- **Retrains a logistic-regression model** on an hourly feature log (kept for 400 days): telluric, TEC and ULF z-scores, Kp, flare flux, F10.7 ratio, solar wind speed, IMF Bz, the local quake rate, and the lunar tide (new/full moon). The label is whether a qualifying quake followed within the forecast window. It trains on the oldest 70%, skips one window so overlapping labels can't leak, and tests on the newest 30%. The model is used only if its Brier skill against the base rate is ≥ 0.05 on that unseen stretch. Its learned weights show which signals carry information.

The result is committed as `calibration.json`, and the app picks it up when *Auto-tune from results* is on. Radius and forecast magnitude are never tuned, because widening them only makes hits easier by chance.

## Background alerts on iPhone (ntfy)

iOS gives Home Screen apps no background time, so a GitHub Actions workflow (`.github/workflows/collector.yml`) runs the same `js/core.js` every 15 minutes in Node (`collector/run.mjs`) and pushes each newly issued forecast to an [ntfy](https://ntfy.sh) topic. History is carried between runs in the Actions cache.

1. Install the **ntfy** app on the phone and subscribe to the topic stored in the repo secret `NTFY_TOPIC`. Anyone who knows the topic name can read it, so keep it unguessable.
2. Send a test from Actions → Background alerts → Run workflow → tick *Only send a test notification*.
3. Optional: change thresholds with a repo variable `QW_SETTINGS`, e.g. `{"forecastMag":3,"radiusKm":1000}`.

GitHub turns off scheduled workflows in a public repo after 60 days without commits. Re-enable it from the Actions tab if that happens.

## Run locally

```sh
python3 -m http.server 8765
# open http://localhost:8765
```

## Deploy

A PWA has to be served over HTTPS. Any static host works (GitHub Pages, Netlify, Cloudflare Pages). There's no build step: upload the folder as it is.

## Files

- `js/core.js`: sources, IndexedDB history, analysis. Shared by the page and the service worker.
- `js/app.js`: UI, charts (uPlot), settings, export/import.
- `sw.js`: offline shell, periodic background sync, notifications.

## Limits

- History is stored only on the device (IndexedDB). Export it from Settings to keep it or move it.
- Background collection relies on Periodic Background Sync, which only installed Chrome/Edge PWAs support. The browser chooses the cadence, often hours apart. iOS collects only while the app is open. For a continuous 24/7 log, run a small server-side collector (see next steps).
- The "telluric" series is NOAA's *modeled* geoelectric field. No real-time public electrode (telluric) station exists in Florida.
