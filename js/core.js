/* Quake Watch core: data sources, storage, anomaly analysis.
 * Plain script (no modules) so it loads in both the page and the service worker
 * via <script> / importScripts. Everything hangs off self.QW. */
(function (G) {
  'use strict';
  const QW = (G.QW = G.QW || {});

  // ---------- Config ----------
  QW.FL = { lat: 27.8, lon: -81.7, bbox: { w: -87.7, e: -79.8, s: 24.4, n: 31.1 } };
  QW.DEFAULTS = {
    radiusKm: 804.672,      // earthquake watch radius around central Florida (500 miles; stored in km for USGS)
    minMag: 2.5,            // log quakes at/above this magnitude (only new forecasts send notifications)
    anomalyThreshold: 3,    // composite robust z-score that raises an "Elevated" alert
    notify: true,
    magStation: 'BSL',      // Stennis Space Center, MS — closest USGS observatory to Florida
    forecastDays: 7,        // a precursor alert predicts a quake within this many days…
    forecastMag: 2.5,       // …at or above this magnitude, inside radiusKm
    streamUrl: 'https://dk7fc.info/live-stream.php?stream=vlf44', // VLF receiver in Pennsylvania, via dk7fc.info (Ogg Vorbis)
    autoTune: true,         // let the backtest below pick anomalyThreshold + forecastDays
    stormGate: false,       // Dollard: a geomagnetic storm is the sun charging the Earth capacitor, so it does not cancel a forecast
  };
  // Settings the self-tuner may change. Radius and forecast magnitude stay fixed on purpose:
  // widening them only makes hits easier by luck, which is not learning.
  QW.TUNED = ['anomalyThreshold', 'forecastDays', 'stormGate'];
  // Live earth-signal (natural VLF radio) streams. The dk7fc.info set is listed at https://dk7fc.info/vlfstreams.html.
  QW.STREAMS = [
    { name: 'Pennsylvania, USA (VLF)', url: 'https://dk7fc.info/live-stream.php?stream=vlf44', ogg: true },
    { name: 'Cumiana, Italy (VLF)', url: 'https://dk7fc.info/live-stream.php?stream=vlf15', ogg: true },
    { name: 'Heidelberg, Germany (VLF)', url: 'https://dk7fc.info/live-stream.php?stream=vlf41', ogg: true },
    { name: 'Heathcote, Australia (VLF)', url: 'https://dk7fc.info/live-stream.php?stream=vlf39', ogg: true },
    { name: 'Tonopah, Nevada (EPD Labs, MP3)', url: 'https://hakasays.com:3448/EPDAntennaField.mp3' },
  ];
  const OLD_DEFAULT_STREAM = 'https://hakasays.com:3448/EPDAntennaField.mp3';
  // The cloud collector publishes what it learned here so the phone uses the same settings.
  QW.CALIBRATION_URL = 'https://raw.githubusercontent.com/bigmoney21682-hub/quake-watch/main/calibration.json';
  // ...and its forecasts and alerts here, so ones sent to ntfy while the app was closed show up in it.
  QW.FEED_URL = 'https://raw.githubusercontent.com/bigmoney21682-hub/quake-watch/main/feed.json';
  // ...and the last 7 days of every chart series, so a freshly opened app has a full week to show.
  QW.HISTORY_URL = 'https://raw.githubusercontent.com/bigmoney21682-hub/quake-watch/data/history.json';
  const SWPC = 'https://services.swpc.noaa.gov';
  const DAY = 864e5, HOUR = 36e5, MIN = 6e4;
  QW.DAY = DAY; QW.HOUR = HOUR; QW.MIN = MIN;

  // ---------- Imperial display (data stays metric internally: USGS queries take km) ----------
  QW.KM_PER_MI = 1.609344;
  QW.mi = km => Math.round(km / QW.KM_PER_MI);
  // Rewrites any "12 km" / "12.3 km" in a string (USGS place names, stored alert text) to miles.
  QW.imperial = s => s == null ? s : String(s).replace(/(\d+(?:\.\d+)?)\s?km\b(?!\/)/g, (_, n) => `${QW.mi(+n)} mi`);

  // Series catalogue: id -> label/unit/group. "local" series feed the anomaly index.
  QW.SERIES = {
    'tell.E':   { label: 'Telluric |E| (FL mean)', unit: 'mV/km', group: 'telluric', local: true },
    'tell.Ex':  { label: 'Telluric Ex (north)', unit: 'mV/km', group: 'telluric' },
    'tell.Ey':  { label: 'Telluric Ey (east)', unit: 'mV/km', group: 'telluric' },
    'geo.H':    { label: 'Horizontal field H', unit: 'nT', group: 'magnetic' },
    'geo.Z':    { label: 'Vertical field Z', unit: 'nT', group: 'magnetic' },
    'iono.TEC': { label: 'Ionospheric TEC (FL mean)', unit: 'TECU', group: 'ionosphere' },
    'iono.dTEC':{ label: 'TEC anomaly vs. baseline', unit: 'TECU', group: 'ionosphere', local: true },
    'idx':      { label: 'Precursor index (RMS |z|)', unit: '', group: 'index' },
    'sw.Kp':    { label: 'Planetary Kp', unit: '', group: 'space' },
    'sw.Dst':   { label: 'Dst ring current', unit: 'nT', group: 'space' },
    'sw.speed': { label: 'Solar wind speed', unit: 'mi/s', group: 'space' },
    'sw.Bz':    { label: 'IMF Bz (GSM)', unit: 'nT', group: 'space' },
    'sw.Ap':    { label: 'Running a-index', unit: '', group: 'space' },
    'sun.F107': { label: 'Solar flux F10.7', unit: 'sfu', group: 'sun' },
    'sun.Xray': { label: 'GOES X-ray 0.1–0.8 nm', unit: 'W/m²', group: 'sun' },
  };
  // GOES flare class from 0.1–0.8 nm flux.
  QW.xrayClass = f => {
    if (!(f > 0)) return '—';
    const [c, b] = f >= 1e-4 ? ['X', 1e-4] : f >= 1e-5 ? ['M', 1e-5] : f >= 1e-6 ? ['C', 1e-6] : f >= 1e-7 ? ['B', 1e-7] : ['A', 1e-8];
    return c + (f / b).toFixed(1);
  };

  // ---------- IndexedDB ----------
  let dbp;
  QW.db = function () {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('quake-watch', 2);
      r.onupgradeneeded = e => {
        const d = r.result;
        if (e.oldVersion < 1) {
          d.createObjectStore('samples', { keyPath: ['s', 't'] });
          d.createObjectStore('quakes', { keyPath: 'id' }).createIndex('t', 't');
          d.createObjectStore('alerts', { keyPath: 'id', autoIncrement: true }).createIndex('t', 't');
          d.createObjectStore('meta');
        }
        if (e.oldVersion < 2) d.createObjectStore('forecasts', { keyPath: 'id', autoIncrement: true });
      };
      r.onsuccess = () => {
        const d = r.result;
        // Let a newer app version (another tab or the service worker) upgrade the schema.
        d.onversionchange = () => { d.close(); dbp = null; };
        res(d);
      };
      r.onblocked = () => console.warn('Quake Watch DB upgrade waiting: close other open copies of the app.');
      r.onerror = () => rej(r.error);
    });
    return dbp;
  };
  function tx(store, mode, fn) {
    return QW.db().then(d => new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const out = fn(t.objectStore(store));
      t.oncomplete = () => res(out instanceof IDBRequest ? out.result : out);
      t.onerror = () => rej(t.error);
    }));
  }
  QW.putSamples = (s, pts) => pts.length ? tx('samples', 'readwrite', st => {
    for (const [t, v] of pts) if (Number.isFinite(t) && Number.isFinite(v)) st.put({ s, t, v });
  }) : Promise.resolve();
  QW.getSeries = (s, from = 0, to = Date.now() + DAY) => tx('samples', 'readonly', st =>
    st.getAll(IDBKeyRange.bound([s, from], [s, to]))).then(rows => rows.map(r => [r.t, r.v]));
  QW.allSamples = () => tx('samples', 'readonly', st => st.getAll());
  QW.getMeta = (k, dflt) => tx('meta', 'readonly', st => st.get(k)).then(v => v === undefined ? dflt : v);
  QW.setMeta = (k, v) => tx('meta', 'readwrite', st => st.put(v, k));
  QW.settings = async () => {
    const s = Object.assign({}, QW.DEFAULTS, await QW.getMeta('settings', {}));
    const cal = await QW.getMeta('calibration');
    // EPD was the old default and went silent; move people who never picked a station on purpose.
    if (s.streamUrl === OLD_DEFAULT_STREAM && !s.streamPicked) s.streamUrl = QW.DEFAULTS.streamUrl;
    if (s.autoTune && cal && cal.values) for (const k of QW.TUNED) if (cal.values[k] != null) s[k] = cal.values[k];
    return s;
  };
  QW.putQuakes = qs => tx('quakes', 'readwrite', st => qs.forEach(q => st.put(q)));
  QW.getQuakes = () => tx('quakes', 'readonly', st => st.getAll()).then(a => a.sort((x, y) => y.t - x.t));
  QW.addAlert = a => tx('alerts', 'readwrite', st => st.add(Object.assign({ t: Date.now() }, a)));
  QW.getAlerts = () => tx('alerts', 'readonly', st => st.getAll()).then(a => a.sort((x, y) => y.t - x.t));
  QW.addForecast = f => tx('forecasts', 'readwrite', st => st.add(f));
  QW.putForecast = f => tx('forecasts', 'readwrite', st => st.put(f));
  QW.getForecasts = () => tx('forecasts', 'readonly', st => st.getAll()).then(a => a.sort((x, y) => y.t - x.t));
  QW.clearAll = async () => {
    await Promise.all(['samples', 'quakes', 'alerts', 'forecasts'].map(s => tx(s, 'readwrite', st => st.clear())));
    for (const k of ['geo.last', 'iono.last', 'initialized', 'lastLevel', 'lastCoincidence', 'lastCollect', 'lastAbove', 'lastCharge', 'lastMl', 'ml.last']) await tx('meta', 'readwrite', st => st.delete(k));
  };

  // ---------- Fetch helpers ----------
  async function getJSON(url) {
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error(r.status + ' ' + url);
    return r.json();
  }
  const ts = s => Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z');
  const inFL = ([lon, lat]) => { const b = QW.FL.bbox; return lon >= b.w && lon <= b.e && lat >= b.s && lat <= b.n; };
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
  QW.distKm = q => { // great-circle distance from central Florida
    const R = Math.PI / 180, dLat = (q.lat - QW.FL.lat) * R, dLon = (q.lon - QW.FL.lon) * R;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(QW.FL.lat * R) * Math.cos(q.lat * R) * Math.sin(dLon / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(h));
  };

  // ---------- Sources ----------
  // 1. Telluric: NOAA SWPC modeled geoelectric field (1-min), averaged over Florida grid points.
  async function efieldFile(name) {
    const d = await getJSON(`${SWPC}/json/lists/rgeojson/US-Canada-1D/${name}`);
    const pts = d.features.filter(f => inFL(f.geometry.coordinates)).map(f => f.properties);
    if (!pts.length) return null;
    // time_tag in these files is date-only; the filename carries the full timestamp.
    const m = name.match(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/);
    const t = m ? Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6]) : ts(d.time_tag);
    const Ex = mean(pts.map(p => p.Ex)), Ey = mean(pts.map(p => p.Ey));
    const E = mean(pts.map(p => Math.hypot(p.Ex, p.Ey)));
    return { t, E, Ex, Ey };
  }
  async function efieldList() {
    const html = await (await fetch(`${SWPC}/json/lists/rgeojson/US-Canada-1D/`, { cache: 'no-store' })).text();
    return [...new Set(html.match(/\d{8}T\d{6}-\d+-Efield-US-Canada\.json/g) || [])].sort();
  }
  async function storeE(r) {
    if (!r) return;
    await QW.putSamples('tell.E', [[r.t, r.E]]);
    await QW.putSamples('tell.Ex', [[r.t, r.Ex]]);
    await QW.putSamples('tell.Ey', [[r.t, r.Ey]]);
  }
  QW.fetchTelluric = async () => { const l = await efieldList(); await storeE(await efieldFile(l[l.length - 1])); };

  // 2. Geomagnetic: USGS observatory 1-min H and Z (Stennis, MS by default).
  QW.fetchGeomag = async (station, hours = 6) => {
    const end = new Date(), start = new Date(end - hours * HOUR);
    const iso = d => d.toISOString().slice(0, 19) + 'Z';
    const d = await getJSON(`https://geomag.usgs.gov/ws/data/?id=${station}&elements=H,Z&sampling_period=60&format=json&starttime=${iso(start)}&endtime=${iso(end)}`);
    const times = d.times.map(ts);
    for (const el of d.values) {
      const pts = [];
      el.values.forEach((v, i) => v != null && pts.push([times[i], v]));
      await QW.putSamples('geo.' + el.id, pts);
    }
  };

  // 3. Ionosphere: NOAA GloTEC total electron content + anomaly, averaged over Florida.
  async function glotecFile(url) {
    const d = await getJSON(SWPC + url);
    const pts = d.features.filter(f => inFL(f.geometry.coordinates)).map(f => f.properties);
    if (!pts.length) return;
    const t = ts(d.time_tag);
    await QW.putSamples('iono.TEC', [[t, mean(pts.map(p => p.tec))]]);
    await QW.putSamples('iono.dTEC', [[t, mean(pts.map(p => p.anomaly))]]);
  }
  QW.fetchIono = async () => {
    const l = await getJSON(`${SWPC}/products/glotec/geojson_2d_urt.json`);
    const last = l[l.length - 1];
    if (await QW.getMeta('iono.last') === last.url) return;
    await glotecFile(last.url);
    await QW.setMeta('iono.last', last.url);
  };

  // 4. Space-weather context: separates sun-driven disturbances from local ones.
  QW.fetchSpace = async () => {
    const [kp, dst, wind, mag, f107, xray] = await Promise.allSettled([
      getJSON(`${SWPC}/products/noaa-planetary-k-index.json`),
      getJSON(`${SWPC}/products/kyoto-dst.json`),
      getJSON(`${SWPC}/json/rtsw/rtsw_wind_1m.json`),
      getJSON(`${SWPC}/json/rtsw/rtsw_mag_1m.json`),
      getJSON(`${SWPC}/json/f107_cm_flux.json`),
      getJSON(`${SWPC}/json/goes/primary/xrays-1-day.json`),
    ]);
    if (kp.value) {
      await QW.putSamples('sw.Kp', kp.value.map(r => [ts(r.time_tag), +r.Kp]));
      await QW.putSamples('sw.Ap', kp.value.map(r => [ts(r.time_tag), +r.a_running]));
    }
    if (f107.value) await QW.putSamples('sun.F107', f107.value.filter(r => r.frequency === 2800 && r.flux > 0).map(r => [ts(r.time_tag), +r.flux]));
    if (xray.value) await QW.putSamples('sun.Xray', xray.value.filter(r => r.energy === '0.1-0.8nm' && r.flux > 0).map(r => [ts(r.time_tag), r.flux]));
    if (dst.value) await QW.putSamples('sw.Dst', dst.value.map(r => [ts(r.time_tag), +r.dst]));
    if (wind.value) await QW.putSamples('sw.speed', wind.value.filter(r => r.active).map(r => [ts(r.time_tag), r.proton_speed]));
    if (mag.value) await QW.putSamples('sw.Bz', mag.value.filter(r => r.active).map(r => [ts(r.time_tag), r.bz_gsm]));
  };

  // 5. Ground truth: USGS earthquakes within the watch radius (last 30 days).
  QW.fetchQuakes = async (radiusKm) => {
    const start = new Date(Date.now() - 30 * DAY).toISOString().slice(0, 10);
    const d = await getJSON(`https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&latitude=${QW.FL.lat}&longitude=${QW.FL.lon}&maxradiuskm=${radiusKm}&starttime=${start}&minmagnitude=1`);
    const known = new Set((await QW.getQuakes()).map(q => q.id));
    const qs = d.features.map(f => ({
      id: f.id, t: f.properties.time, mag: f.properties.mag, place: f.properties.place,
      url: f.properties.url, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], depth: f.geometry.coordinates[2],
    }));
    await QW.putQuakes(qs);
    return qs.filter(q => !known.has(q.id));
  };

  // Base rate: how often a qualifying quake happens anyway (USGS, last 5 years), cached for a week.
  // A forecast method only means something if its hit rate beats this.
  QW.baseRate = async (st) => {
    const key = `base:${st.radiusKm}:${st.forecastMag}`, c = await QW.getMeta(key);
    if (c && Date.now() - c.t < 7 * DAY) return c;
    const start = new Date(Date.now() - 5 * 365 * DAY).toISOString().slice(0, 10);
    const r = await fetch(`https://earthquake.usgs.gov/fdsnws/event/1/count?latitude=${QW.FL.lat}&longitude=${QW.FL.lon}&maxradiuskm=${st.radiusKm}&minmagnitude=${st.forecastMag}&starttime=${start}`);
    if (!r.ok) throw new Error(r.status + ' base rate');
    const n = +(await r.text());
    const out = { t: Date.now(), n, perDay: n / (5 * 365) };
    await QW.setMeta(key, out);
    return out;
  };
  QW.chance = (perDay, days) => 1 - Math.exp(-perDay * days); // Poisson P(≥1 quake in window)

  // One-time / on-demand backfill of the heavy gridded products (≈1–2.5 MB per file).
  QW.backfill = async (onProgress = () => {}) => {
    const l = await getJSON(`${SWPC}/products/glotec/geojson_2d_urt.json`);
    const g = l.filter((x, i) => (l.length - 1 - i) % 6 === 0).slice(-24); // hourly, last 24 h
    const e = (await efieldList()).filter((x, i, a) => (a.length - 1 - i) % 30 === 0).slice(-24); // every 30 min
    const jobs = [...g.map(x => () => glotecFile(x.url)), ...e.map(n => async () => storeE(await efieldFile(n)))];
    for (let i = 0; i < jobs.length; i++) {
      try { await jobs[i](); } catch (err) { console.warn(err); }
      onProgress(i + 1, jobs.length);
    }
  };

  // ---------- Analysis ----------
  const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  function robustStats(baseline) {
    if (baseline.length < 12) return null;
    const m = median(baseline);
    return { median: m, sigma: median(baseline.map(v => Math.abs(v - m))) * 1.4826 || 1e-9, n: baseline.length };
  }
  function robustZ(value, baseline) {
    const b = robustStats(baseline);
    return b && (value - b.median) / b.sigma;
  }
  /* The band a signal is judged against: its trailing-7-day median ± k robust sigmas,
   * using the same points analyze() uses (last 8 days, excluding the most recent hour). */
  QW.baselineBand = (pts, k, now = Date.now()) => {
    const b = robustStats(pts.filter(p => p[0] > now - 8 * DAY && p[0] <= now - HOUR).map(p => p[1]));
    return b && Object.assign(b, { k, lo: b.median - k * b.sigma, hi: b.median + k * b.sigma });
  };
  // Rolling 60-min std of 1-min first differences (ULF-band activity proxy).
  const lowerBound = (pts, t) => { let lo = 0, hi = pts.length; while (lo < hi) { const m = (lo + hi) >> 1; if (pts[m][0] < t) lo = m + 1; else hi = m; } return lo; };
  function ulfStd(pts, endT) { // pts are time-sorted, so slice the window instead of scanning everything
    const w = pts.slice(lowerBound(pts, endT - HOUR + 1), lowerBound(pts, endT + 1));
    if (w.length < 30) return null;
    const d = w.slice(1).map((p, i) => p[1] - w[i][1]);
    const m = mean(d);
    return Math.sqrt(mean(d.map(x => (x - m) ** 2)));
  }
  // Z/H polarization ratio — the ULF "precursor" metric used by Hayakawa et al.
  QW.polarization = function (H, Z, step = 30 * MIN) {
    if (!H.length) return [];
    const out = [];
    for (let t = H[0][0] + HOUR; t <= H[H.length - 1][0]; t += step) {
      const sh = ulfStd(H, t), sz = ulfStd(Z, t);
      if (sh && sz) out.push([t, sz / sh]);
    }
    return out;
  };

  /* Score every local signal against its own trailing 7-day baseline (excluding the last hour).
   * Returns { scores:{name:{z,value}}, index, storm, level, reason }. */
  QW.analyze = async function () {
    const now = Date.now(), from = now - 8 * DAY;
    const scores = {};
    const scoreSeries = (name, pts, recentWindow = HOUR) => {
      const recent = pts.filter(p => p[0] > now - recentWindow);
      const base = pts.filter(p => p[0] <= now - HOUR).map(p => p[1]);
      if (!recent.length) return;
      const v = recent[recent.length - 1][1];
      scores[name] = { value: v, z: robustZ(v, base), n: base.length };
    };
    scoreSeries('Telluric |E|', await QW.getSeries('tell.E', from), 30 * MIN);
    scoreSeries('TEC anomaly', await QW.getSeries('iono.dTEC', from), 2 * HOUR);
    const [H, Z] = await Promise.all([QW.getSeries('geo.H', from), QW.getSeries('geo.Z', from)]);
    scoreSeries('ULF Z/H ratio', QW.polarization(H, Z), 2 * HOUR);

    const kp = (await QW.getSeries('sw.Kp', now - DAY)).pop();
    const dst = (await QW.getSeries('sw.Dst', now - DAY)).pop();
    const storm = (kp && kp[1] >= 5) || (dst && dst[1] <= -50);

    const zs = Object.values(scores).map(s => s.z).filter(z => z != null).map(Math.abs);
    const index = zs.length ? Math.sqrt(mean(zs.map(z => z * z))) : null; // RMS of |z|
    const st = await QW.settings();
    let level = 'baseline', reason = 'Collecting baseline (needs a few hours of history per signal).';
    if (index != null) {
      if (index >= st.anomalyThreshold) { level = storm ? 'storm' : 'elevated'; }
      else if (index >= st.anomalyThreshold * 0.66) level = storm ? 'storm' : 'watch';
      else level = 'quiet';
      reason = {
        quiet: 'Local signals within normal range.',
        watch: 'Local signals drifting from baseline.',
        elevated: 'Multiple local signals strongly off baseline with quiet space weather.',
        storm: 'Signals disturbed during a geomagnetic storm: in Dollard\'s model the sun is charging the Earth capacitor.',
      }[level];
    }
    // Dollard-style coincidence: solar input rising while local seismic reports rise.
    const f107 = await QW.getSeries('sun.F107', now - 30 * DAY);
    const xr = (await QW.getSeries('sun.Xray', now - DAY)).map(p => p[1]);
    const xmax = xr.length ? Math.max(...xr) : null;
    const fNow = f107.length ? f107[f107.length - 1][1] : null;
    const fMed = f107.length >= 5 ? median(f107.map(p => p[1])) : null;
    const solarWhy = [];
    if (xmax != null && xmax >= 1e-5) solarWhy.push(`${QW.xrayClass(xmax)} flare in 24 h`);
    if (fNow != null && fMed && fNow >= fMed * 1.2) solarWhy.push(`F10.7 ${fNow.toFixed(0)} (+${Math.round((fNow / fMed - 1) * 100)}% vs 30-d median)`);
    if (kp && kp[1] >= 5) solarWhy.push(`Kp ${kp[1].toFixed(1)}`);
    // Solar wind and a southward IMF are the sun's charge arriving at the ionosphere (the upper plate).
    const wind = (await QW.getSeries('sw.speed', now - 3 * HOUR)).map(p => p[1]);
    const bz = (await QW.getSeries('sw.Bz', now - 3 * HOUR)).map(p => p[1]);
    const windNow = wind.length ? median(wind.slice(-30)) : null, bzMin = bz.length ? Math.min(...bz) : null;
    if (windNow != null && windNow >= 600) solarWhy.push(`solar wind ${QW.mi(windNow)} mi/s`);
    if (bzMin != null && bzMin <= -10) solarWhy.push(`IMF Bz ${bzMin.toFixed(0)} nT (south)`);
    const qs = (await QW.getQuakes()).filter(q => q.t > now - 30 * DAY && q.mag >= st.minMag);
    const q3 = qs.filter(q => q.t > now - 3 * DAY).length;
    const expected3 = (qs.length / 30) * 3;
    const seismicRising = q3 >= 2 && q3 >= 2 * Math.max(expected3, 0.5);
    const coincidence = solarWhy.length > 0 && seismicRising
      ? `${solarWhy.join(', ')} + ${q3} quakes (M≥${st.minMag}) in 3 days vs ~${expected3.toFixed(1)} expected` : null;
    const ap = (await QW.getSeries('sw.Ap', now - DAY)).pop();
    // Dollard's capacitor: the crust (telluric) and the ionosphere (TEC) are its two plates.
    const zOf = n => scores[n] && scores[n].z;
    const plates = ['Telluric |E|', 'TEC anomaly', 'ULF Z/H ratio'].filter(n => zOf(n) != null && Math.abs(zOf(n)) >= 2);
    const out = { scores, index, storm, kp: kp && kp[1], dst: dst && dst[1], ap: ap && ap[1], f107: fNow, f107Med: fMed, xray: xr.length ? xr[xr.length - 1] : null,
      xmax, wind: windNow, bzMin, solarWhy, plates, q3, expected3, coincidence, level, reason, t: now };
    const cal = await QW.getMeta('calibration');
    if (cal && cal.model && cal.model.w) out.ml = { p: QW.mlPredict(cal.model, QW.mlFeatures(out)), base: cal.model.base, status: cal.model.status };
    return out;
  };

  // ---------- Machine learning ----------
  /* Every hour the collector logs a feature vector: the two capacitor plates (telluric, ionosphere), ULF,
   * the sun's electrical input (flares, F10.7, Kp, solar wind, IMF Bz), local seismic rate and the lunar
   * tide. Once a day a logistic regression learns P(qualifying quake in the next forecastDays) from that log,
   * is tested on the most recent stretch it never saw, and is only used if it beats the base rate there. */
  QW.ML_FEATURES = ['tell', 'tec', 'ulf', 'kp', 'xray', 'f107', 'wind', 'bz', 'seis', 'tide'];
  const SYNODIC = 29.530588853 * DAY, NEW_MOON = Date.UTC(2000, 0, 6, 18, 14);
  // +1 at new and full moon (strongest tides), −1 at the quarters.
  QW.tide = t => Math.cos(4 * Math.PI * (((t - NEW_MOON) % SYNODIC) / SYNODIC));
  QW.mlFeatures = a => {
    const z = n => a.scores[n] && a.scores[n].z != null ? Math.max(-20, Math.min(20, a.scores[n].z)) : null;
    return { tell: z('Telluric |E|'), tec: z('TEC anomaly'), ulf: z('ULF Z/H ratio'), kp: a.kp ?? null,
      xray: a.xmax > 0 ? Math.log10(a.xmax) : null, f107: a.f107 && a.f107Med ? a.f107 / a.f107Med - 1 : null,
      wind: a.wind != null ? a.wind / 100 : null, bz: a.bzMin ?? null,
      seis: Math.log((a.q3 + 0.5) / (a.expected3 + 0.5)), tide: QW.tide(a.t) };
  };
  QW.recordFeatures = async a => {
    if (a.t - await QW.getMeta('ml.last', 0) < HOUR - 5 * MIN) return;
    const f = QW.mlFeatures(a);
    for (const k of QW.ML_FEATURES) if (f[k] != null && k !== 'tide') await QW.putSamples('ml.' + k, [[a.t, f[k]]]);
    await QW.setMeta('ml.last', a.t);
  };
  const sigm = x => 1 / (1 + Math.exp(-x));
  const vecOf = (m, f) => m.features.map((k, j) => f[k] == null || !Number.isFinite(f[k]) ? 0 : (f[k] - m.mu[j]) / m.sd[j]);
  QW.mlPredict = (m, f) => sigm(m.b + vecOf(m, f).reduce((s, x, j) => s + x * m.w[j], 0));
  function fitLogistic(X, y, lambda = 1, iters = 400, lr = 0.5) {
    const n = X.length, d = X[0].length, w = new Array(d).fill(0);
    const pos = y.reduce((s, v) => s + v, 0) / n;
    let b = Math.log((pos + 1e-3) / (1 - pos + 1e-3));
    for (let it = 0; it < iters; it++) {
      const gw = new Array(d).fill(0); let gb = 0;
      for (let i = 0; i < n; i++) {
        const e = sigm(b + X[i].reduce((s, x, j) => s + x * w[j], 0)) - y[i];
        gb += e; for (let j = 0; j < d; j++) gw[j] += e * X[i][j];
      }
      b -= lr * gb / n;
      for (let j = 0; j < d; j++) w[j] -= lr * (gw[j] / n + lambda * w[j] / n);
    }
    return { w, b };
  }
  function standardize(rows, features) {
    const mu = features.map(k => { const v = rows.map(r => r[k]).filter(Number.isFinite); return v.length ? mean(v) : 0; });
    const sd = features.map((k, j) => { const v = rows.map(r => r[k]).filter(Number.isFinite); return v.length > 1 ? Math.sqrt(mean(v.map(x => (x - mu[j]) ** 2))) || 1 : 1; });
    return { features, mu, sd };
  }
  // qt: sorted times of qualifying quakes since the log began.
  QW.learn = async function (st, qt) {
    const now = Date.now(), win = st.forecastDays * DAY, names = QW.ML_FEATURES.filter(k => k !== 'tide');
    const byHour = new Map();
    for (const k of names) for (const [t, v] of await QW.getSeries('ml.' + k, 0)) {
      const h = Math.round(t / HOUR); let r = byHour.get(h);
      if (!r) byHour.set(h, r = { t }); r[k] = v;
    }
    const rows = [...byHour.values()].sort((a, b) => a.t - b.t).filter(r => r.t + win <= now);
    for (const r of rows) { r.tide = QW.tide(r.t); r.y = qt.some(q => q > r.t && q <= r.t + win) ? 1 : 0; }
    const m = { t: now, n: rows.length, days: rows.length ? (rows[rows.length - 1].t - rows[0].t) / DAY : 0, window: st.forecastDays };
    if (m.days < 21) return Object.assign(m, { status: 'learning', note: `Needs 21+ days of scored feature history (has ${m.days.toFixed(1)}).` });
    // Train on the older 70%, skip one window (its labels overlap the test period), test on the rest.
    const cut = rows[Math.floor(rows.length * 0.7)].t;
    const train = rows.filter(r => r.t < cut - win), test = rows.filter(r => r.t >= cut);
    const posTr = train.filter(r => r.y).length, posTe = test.filter(r => r.y).length;
    if (!posTr || posTr === train.length || !posTe || posTe === test.length)
      return Object.assign(m, { status: 'learning', note: 'Needs both quake and no-quake periods in the training and test stretches.' });
    const fit = (rs) => { const s = standardize(rs, QW.ML_FEATURES); const mod = Object.assign(s, fitLogistic(rs.map(r => vecOf(s, r)), rs.map(r => r.y))); return mod; };
    const mt = fit(train), clim = posTr / train.length;
    const brier = ps => mean(ps.map((p, i) => (p - test[i].y) ** 2));
    const bsModel = brier(test.map(r => QW.mlPredict(mt, r))), bsClim = brier(test.map(() => clim));
    m.skill = +(1 - bsModel / bsClim).toFixed(3);
    const full = fit(rows);
    Object.assign(m, { features: full.features, mu: full.mu.map(sig), sd: full.sd.map(sig), w: full.w.map(sig), b: sig(full.b), base: +(rows.filter(r => r.y).length / rows.length).toFixed(4) });
    m.weights = Object.fromEntries(m.features.map((k, j) => [k, +m.w[j].toFixed(3)]));
    if (m.skill >= 0.05) return Object.assign(m, { status: 'skilled', note: `Beats the base rate on unseen data (Brier skill ${m.skill}).` });
    return Object.assign(m, { status: 'no-skill', note: `Not beating the base rate on unseen data yet (Brier skill ${m.skill}); not used to forecast.` });
  };

  // ---------- Self-tuning ----------
  /* Replays the stored precursor-index history against real USGS quakes for a grid of
   * (threshold, window) pairs, the way collect() would have issued forecasts, and scores each
   * pair by skill over luck: z = (hits − expected) / √Σp(1−p), with p the Poisson chance of a
   * qualifying quake in that window. Raising the threshold or shortening the window lowers the
   * luck baseline, so a pair only wins if the signal really lines up with quakes.
   * The grid also tries gating storms out (the mainstream view) versus counting them (Dollard's), so the data decides.
   * Guards against fitting noise: ≥ MIN_N replayed forecasts, z ≥ Z_ADOPT to adopt anything, a
   * margin of 0.5 over the current pick to switch, and a fall back to defaults when nothing
   * beats chance. */
  QW.TUNE_GRID = { anomalyThreshold: [2, 2.5, 3, 3.5, 4, 5], forecastDays: [3, 5, 7, 10, 14], stormGate: [false, true] };
  const Z_ADOPT = 3.2; // ≈ p 0.04 after correcting for the 60 settings tried
  const MIN_N = 8;
  QW.calibrate = async function () {
    const st = await QW.settings(), now = Date.now();
    const prev = await QW.getMeta('calibration');
    const idx = await QW.getSeries('idx', 0), storm = await QW.getSeries('storm', 0);
    const out = { t: now, values: prev?.values || null, historyDays: idx.length ? (now - idx[0][0]) / DAY : 0, candidates: [] };
    const done = (status, note) => QW.setMeta('calibration', Object.assign(out, { status, note })).then(() => out);
    const feat = await QW.getSeries('ml.tell', 0);
    const t0 = Math.min(idx.length ? idx[0][0] : now, feat.length ? feat[0][0] : now);
    let qt = [];
    if (now - t0 > DAY) {
      const start = new Date(t0).toISOString().slice(0, 19);
      const d = await getJSON(`https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&latitude=${QW.FL.lat}&longitude=${QW.FL.lon}&maxradiuskm=${st.radiusKm}&starttime=${start}&minmagnitude=${st.forecastMag}`);
      qt = d.features.map(f => f.properties.time).sort((a, b) => a - b);
    }
    try { out.model = await QW.learn(st, qt); } catch (err) { out.model = { status: 'error', note: err.message }; }
    if (out.historyDays < 14 || idx.length < 50)
      return done('learning', `Needs 14+ days of index history to replay (has ${out.historyDays.toFixed(1)}).`);

    const perDay = (await QW.baseRate(st)).perDay;
    let si = 0, stormNow = 0;

    for (const gate of QW.TUNE_GRID.stormGate) for (const k of QW.TUNE_GRID.anomalyThreshold) for (const days of QW.TUNE_GRID.forecastDays) {
      const p = QW.chance(perDay, days);
      let open = null, wasAbove = false, n = 0, hits = 0; si = 0; stormNow = 0;
      for (const [t, v] of idx) {
        while (si < storm.length && storm[si][0] <= t) stormNow = storm[si++][1];
        const above = v >= k && !(gate && stormNow);
        if (above && !wasAbove && !(open && t <= open.until)) {
          open = { t, until: t + days * DAY };
          if (open.until <= now) { n++; if (qt.some(q => q >= t && q <= open.until)) hits++; } // only score closed windows
        }
        wasAbove = above;
      }
      const z = n ? (hits - n * p) / Math.sqrt(n * p * (1 - p)) : null;
      out.candidates.push({ anomalyThreshold: k, forecastDays: days, stormGate: gate, n, hits, expected: +(n * p).toFixed(2), z: z == null ? null : +z.toFixed(2) });
    }
    const ok = out.candidates.filter(c => c.n >= MIN_N).sort((a, b) => b.z - a.z);
    const cur = prev?.values && out.candidates.find(c => c.anomalyThreshold === prev.values.anomalyThreshold && c.forecastDays === prev.values.forecastDays && c.stormGate === !!prev.values.stormGate);
    const best = ok[0];
    if (!best) return done('learning', `No setting has ${MIN_N}+ replayable forecasts yet.`);
    if (best.z < Z_ADOPT) { out.values = null; return done('chance', `Best replay is z ${best.z.toFixed(1)}: not clearly better than luck, so defaults stay.`); }
    if (cur && cur.n >= MIN_N && cur.z >= best.z - 0.5) return done('tuned', `Keeping current settings (z ${cur.z.toFixed(1)}).`);
    out.values = { anomalyThreshold: best.anomalyThreshold, forecastDays: best.forecastDays, stormGate: best.stormGate };
    return done('tuned', `Threshold ${best.anomalyThreshold}, ${best.forecastDays}-day window, storms ${best.stormGate ? 'gated' : 'count'}: ${best.hits}/${best.n} hits vs ${best.expected} by luck (z ${best.z.toFixed(1)}).`);
  };
  // Phone side: adopt the cloud collector's calibration when it is newer than ours.
  QW.syncCalibration = async function () {
    const r = await fetch(QW.CALIBRATION_URL + '?t=' + Math.floor(Date.now() / 3e5), { cache: 'no-store' });
    if (!r.ok) return null;
    const c = await r.json(), mine = await QW.getMeta('calibration');
    if (!mine || c.t > mine.t) await QW.setMeta('calibration', c);
    return c;
  };

  // Phone side: merge the cloud collector's forecasts and alerts into the local log.
  // Cloud forecasts carry cid = their id in the collector's store; they are updated in place as the cloud scores them.
  QW.syncFeed = async function () {
    const r = await fetch(QW.FEED_URL + '?t=' + Math.floor(Date.now() / 6e4), { cache: 'no-store' });
    if (!r.ok) return null;
    const feed = await r.json();
    const mine = await QW.getForecasts(), fresh = [];
    // The first sync on a device only loads the history; after that, newly seen open forecasts are reported.
    const primed = await QW.getMeta('feedPrimed', false);
    for (const cf of feed.forecasts || []) {
      const cid = 'cloud:' + cf.id;
      const local = mine.find(f => f.cid === cid)
        || mine.find(f => !f.cid && Math.abs(f.t - cf.t) < 36e5 && f.trigger === cf.trigger); // same window issued by both sides
      const rec = Object.assign({}, cf, { cid, src: 'cloud' });
      delete rec.id;
      if (local) {
        // Keep a local verdict if the cloud has not scored it yet.
        if (cf.status === 'open' && local.status !== 'open') continue;
        rec.id = local.id; if (!local.cid) { rec.t = local.t; rec.until = local.until; }
        if (!rec.snap && local.snap) rec.snap = local.snap;
        await QW.putForecast(rec);
      } else {
        rec.id = await QW.addForecast(rec);
        if (primed && rec.status === 'open' && rec.until > Date.now()) fresh.push(rec);
      }
    }
    await QW.setMeta('feedPrimed', true);
    feed.fresh = fresh;
    const seen = new Set((await QW.getAlerts()).map(a => a.title + '|' + Math.round(a.t / 6e5)));
    for (const ca of feed.alerts || []) {
      if (seen.has(ca.title + '|' + Math.round(ca.t / 6e5))) continue;
      const a = Object.assign({}, ca, { src: 'cloud' }); delete a.id;
      await QW.addAlert(a);
    }
    return feed;
  };

  /* Freeze what every chart looked like when a warning fired, so it can be reviewed later.
   * Series cover the 48 h before t, thinned to keep each bucket's low and high points (spikes survive). */
  QW.SNAP_SERIES = ['tell.E', 'tell.Ex', 'tell.Ey', 'iono.TEC', 'iono.dTEC', 'geo.H', 'geo.Z', 'sun.Xray', 'sun.F107', 'sw.Kp', 'sw.speed', 'idx'];
  const thin = (pts, n = 120) => {
    if (pts.length <= n * 2) return pts;
    const out = [], size = Math.ceil(pts.length / n);
    for (let i = 0; i < pts.length; i += size) {
      const b = pts.slice(i, i + size);
      let lo = b[0], hi = b[0];
      for (const p of b) { if (p[1] < lo[1]) lo = p; if (p[1] > hi[1]) hi = p; }
      if (lo === hi) out.push(lo); else out.push(...(lo[0] < hi[0] ? [lo, hi] : [hi, lo]));
    }
    return out;
  };
  const sig = v => v == null ? v : +v.toPrecision(5);
  // light: skip the 8-day baseline bands (used when rebuilding old warnings on the phone, where that read is slow).
  QW.snapshot = async function (t = Date.now(), a = null, k = null, { light = false } = {}) {
    const from = t - 2 * DAY, from8 = light ? from - HOUR : t - 8 * DAY;
    const st = await QW.settings();
    k = k ?? st.anomalyThreshold;
    const series = {};
    for (const s of QW.SNAP_SERIES) series[s] = thin(await QW.getSeries(s, from, t)).map(([x, v]) => [x, sig(v)]);
    const [E8, T8, H8, Z8] = await Promise.all(['tell.E', 'iono.dTEC', 'geo.H', 'geo.Z'].map(s => QW.getSeries(s, from8, t)));
    const pol = QW.polarization(H8, Z8);
    series.ulf = pol.filter(p => p[0] >= from).map(([x, v]) => [x, sig(v)]);
    const band = b => b && { lo: sig(b.lo), hi: sig(b.hi), median: sig(b.median), k: b.k };
    const snap = { t, k, series, bands: light ? {} : { 'tell.E': band(QW.baselineBand(E8, k, t)), 'iono.dTEC': band(QW.baselineBand(T8, k, t)), ulf: band(QW.baselineBand(pol, k, t)) } };
    if (a) Object.assign(snap, { index: a.index, level: a.level, reason: a.reason, storm: !!a.storm, kp: a.kp, ap: a.ap, dst: a.dst, f107: a.f107, xray: a.xray,
      xmax: a.xmax, solarWhy: a.solarWhy, q3: a.q3, expected3: a.expected3, coincidence: a.coincidence,
      scores: Object.fromEntries(Object.entries(a.scores).map(([n, x]) => [n, { z: x.z == null ? null : +x.z.toFixed(2), value: sig(x.value), n: x.n }])) });
    return snap;
  };

  // Phone side: load the cloud's 7-day history into the local store (samples are keyed by series+time, so repeats overwrite).
  QW.syncHistory = async function () {
    const r = await fetch(QW.HISTORY_URL + '?t=' + Math.floor(Date.now() / 6e4), { cache: 'no-store' });
    if (!r.ok) return null;
    const h = await r.json();
    let n = 0;
    for (const [s, { dt, v }] of Object.entries(h.series || {})) {
      let sec = 0; const pts = dt.map((d, i) => { sec += d; return [sec * 1000, v[i]]; });
      await QW.putSamples(s, pts); n += pts.length;
    }
    return { saved: h.saved, n };
  };

  // ---------- Full collection cycle ----------
  // phone: true on the phone, which leaves issuing and scoring forecasts to the cloud collector
  // (it runs around the clock, so its log is the one record) and only shows them via syncFeed.
  QW.collect = async function ({ full = false, phone = false } = {}) {
    const st = await QW.settings();
    const lastGeo = await QW.getMeta('geo.last', 0);
    const geoHours = lastGeo ? Math.min(7 * 24, Math.ceil((Date.now() - lastGeo) / HOUR) + 1) : 7 * 24;
    const res = await Promise.allSettled([
      QW.fetchTelluric(),
      QW.fetchGeomag(st.magStation, geoHours).then(() => QW.setMeta('geo.last', Date.now())),
      QW.fetchIono(),
      QW.fetchSpace(),
      QW.fetchQuakes(st.radiusKm),
    ]);
    const names = ['telluric', 'magnetic', 'ionosphere', 'space', 'quakes'];
    const errors = res.map((r, i) => r.status === 'rejected' ? names[i] + ': ' + r.reason.message : null).filter(Boolean);
    const newQuakes = res[4].status === 'fulfilled' ? res[4].value : [];
    const a = await QW.analyze();
    const alerts = [];
    if (a.index != null) await QW.putSamples('idx', [[a.t, a.index]]);
    await QW.putSamples('storm', [[a.t, a.storm ? 1 : 0]]); // lets the self-tuner replay storm gating

    const firstRun = !(await QW.getMeta('initialized', false));
    await QW.setMeta('initialized', true);
    if (!firstRun) {
      for (const q of newQuakes.filter(q => q.mag >= st.minMag && q.t > Date.now() - 2 * DAY))
        alerts.push({ kind: 'quake', title: `M${q.mag.toFixed(1)} earthquake`, body: QW.imperial(q.place), ref: q.id });
    }
    const prevCo = await QW.getMeta('lastCoincidence', false);
    const prevAbove = await QW.getMeta('lastAbove', false), prevCharge = await QW.getMeta('lastCharge', false), prevMl = await QW.getMeta('lastMl', false);
    const isOpen = f => f.status === 'open' && f.until > a.t;
    const openFcs = (await QW.getForecasts()).filter(isOpen);
    let snap = null; // taken once per cycle, only when a warning fires
    const takeSnap = async () => {
      if (snap) return snap;
      snap = await QW.snapshot(a.t, a, st.anomalyThreshold).catch(() => null);
      // The cloud collector hooks this to record the earth-signal stream at the trigger.
      if (snap && QW.onSnapshot) await QW.onSnapshot(snap, st).catch(err => console.warn('Snapshot hook failed:', err.message));
      return snap;
    };
    /* Several forecasts can be active at once, but only one per trigger, so each trigger keeps its own
     * independently scored record (the scorecard breaks hits down by trigger). */
    const issue = async (trigger, detail) => {
      if (phone || openFcs.some(f => f.trigger === trigger)) return;
      const f = { t: a.t, until: a.t + st.forecastDays * DAY, mag: st.forecastMag, radiusKm: st.radiusKm,
        trigger, detail, index: a.index, threshold: st.anomalyThreshold, status: 'open', snap: await takeSnap() };
      if (a.ml) f.mlProb = +a.ml.p.toFixed(4);
      try { f.baseChance = QW.chance((await QW.baseRate(st)).perDay, st.forecastDays); } catch {}
      f.id = await QW.addForecast(f); openFcs.push(f);
      alerts.push({ kind: 'forecast', ft: f.t, title: `Forecast: M${st.forecastMag}+ within ${QW.mi(st.radiusKm)} miles in ${st.forecastDays} days`,
        body: `${trigger}: ${detail}` + (f.baseChance != null ? ` · chance by luck alone ≈ ${Math.round(f.baseChance * 100)}%` : '') });
    };
    const zList = () => Object.entries(a.scores).filter(([, s]) => s.z != null && Math.abs(s.z) >= 2)
      .map(([k, s]) => `${k} z${s.z >= 0 ? '+' : ''}${s.z.toFixed(1)}`).join(', ');
    // 1. Capacitor stress: the local plates together far off baseline. Storms count unless the tuner finds gating them works better.
    const above = a.index != null && a.index >= st.anomalyThreshold && !(st.stormGate && a.storm);
    if (above && !prevAbove) {
      alerts.push({ kind: 'anomaly', title: 'Precursor index elevated', body: `Index ${a.index.toFixed(2)} — ${a.reason}`, ft: a.t });
      await issue('telluric/ionospheric anomaly', `Index ${a.index.toFixed(2)}${a.storm ? ' (during storm)' : ''}: ` + zList());
    }
    // 2. Solar charging: the sun's electrical input surging while Florida's plates respond to it.
    const charge = a.solarWhy.length > 0 && a.plates.length > 0;
    if (charge && !prevCharge) await issue('solar charging', `${a.solarWhy.join(', ')} → ${zList()}`);
    // 3. Solar + seismic coincidence: solar input rising while local quake reports rise.
    if (a.coincidence && !prevCo) {
      alerts.push({ kind: 'coincidence', title: 'Solar + seismic activity rising together', body: a.coincidence, ft: a.t });
      await issue('solar/seismic coincidence', a.coincidence);
    }
    // 4. Learned model: only once it has beaten the base rate on data it never trained on.
    const mlHigh = !!(a.ml && a.ml.status === 'skilled' && a.ml.p >= 2 * a.ml.base);
    if (mlHigh && !prevMl) await issue('learned model', `P(quake) ${Math.round(a.ml.p * 100)}% vs ${Math.round(a.ml.base * 100)}% usual`);
    await QW.setMeta('lastLevel', a.level);
    await QW.setMeta('lastAbove', above);
    await QW.setMeta('lastCharge', charge);
    await QW.setMeta('lastMl', mlHigh);
    await QW.setMeta('lastCoincidence', !!a.coincidence);
    if (!phone) await QW.recordFeatures(a);

    // Score forecasts against what actually happened.
    const allQ = await QW.getQuakes();
    for (const f of phone ? [] : await QW.getForecasts()) {
      if (f.status !== 'open') continue;
      const hit = allQ.filter(q => q.t >= f.t && q.t <= f.until && q.mag >= f.mag && QW.distKm(q) <= f.radiusKm).sort((x, y) => x.t - y.t)[0];
      if (hit) {
        Object.assign(f, { status: 'hit', quake: { id: hit.id, mag: hit.mag, place: hit.place, t: hit.t }, lead: hit.t - f.t });
        alerts.push({ kind: 'verify', title: 'Forecast HIT', body: `M${hit.mag.toFixed(1)} ${QW.imperial(hit.place)} — ${((hit.t - f.t) / DAY).toFixed(1)} days after the alert` });
      } else if (Date.now() > f.until) {
        f.status = 'miss';
        alerts.push({ kind: 'verify', title: 'Forecast window closed: miss', body: `No M${f.mag}+ within ${QW.mi(f.radiusKm)} miles in ${Math.round((f.until - f.t) / DAY)} days` });
      } else continue;
      await QW.putForecast(f);
    }
    for (const al of alerts) await QW.addAlert(al);
    await QW.setMeta('lastCollect', Date.now());
    return { analysis: a, alerts, errors, newQuakes };
  };
})(self);
