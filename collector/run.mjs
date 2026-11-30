/* Background collector: runs the same js/core.js the app uses, in Node, with an in-memory
 * IndexedDB restored from / saved to a state file. Sends each alert to an ntfy topic.
 *
 * env: NTFY_TOPIC (required to send), NTFY_SERVER (default https://ntfy.sh),
 *      STATE_FILE (default ./state/state.json.gz), QW_SETTINGS (optional JSON overrides),
 *      DRY_RUN=1 (print instead of sending)
 */
import 'fake-indexeddb/auto';
import { readFile, writeFile, mkdir, unlink, rename } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { gzipSync, gunzipSync } from 'node:zlib';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const STATE = resolve(process.env.STATE_FILE || `${here}/state/state.json.gz`);
const SERVER = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/$/, '');
const TOPIC = process.env.NTFY_TOPIC;
const DRY = process.env.DRY_RUN === '1';
const APP_URL = process.env.APP_URL || '';
const KEEP_MS = 10 * 864e5; // keep 10 days of raw samples (index needs 7-day baselines)
const LONG = 400 * 864e5; // the self-tuner replays idx/storm and the model learns from ml.* (hourly feature log)
const keepFrom = s => s === 'idx' || s === 'storm' || s.startsWith('ml.') ? Date.now() - LONG : Date.now() - KEEP_MS;
const CALIBRATION = resolve(process.env.CALIBRATION_FILE || `${here}/../calibration.json`);
const FEED = resolve(process.env.FEED_FILE || `${here}/../feed.json`);
// Last 7 days of every chart series, for the phone app to load at startup. Pushed to the `data` branch.
const HISTORY = resolve(process.env.HISTORY_FILE || `${here}/state/history.json`);

globalThis.self = globalThis;
vm.runInThisContext(await readFile(`${here}/../js/core.js`, 'utf8'), { filename: 'core.js' });
const QW = globalThis.QW;

// ---------- state in/out ----------
function storeAll(name) {
  return QW.db().then(d => new Promise((res, rej) => {
    const t = d.transaction(name, 'readonly'), st = t.objectStore(name), out = [];
    const c = st.openCursor();
    c.onsuccess = () => { const cur = c.result; if (!cur) return res(out); out.push([cur.key, cur.value]); cur.continue(); };
    c.onerror = () => rej(c.error);
  }));
}
function putRaw(name, rows, withKey) {
  return QW.db().then(d => new Promise((res, rej) => {
    const t = d.transaction(name, 'readwrite'), st = t.objectStore(name);
    for (const [k, v] of rows) withKey ? st.put(v, k) : st.put(v);
    t.oncomplete = res; t.onerror = () => rej(t.error);
  }));
}
async function load() {
  let s;
  try { s = JSON.parse(gunzipSync(await readFile(STATE)).toString()); }
  catch { console.log('No saved state; starting fresh.'); return; }
  await putRaw('samples', s.samples.map(([se, t, v]) => [null, { s: se, t, v }]));
  await putRaw('quakes', s.quakes.map(q => [null, q]));
  await putRaw('alerts', s.alerts.map(a => [null, a]));
  await putRaw('forecasts', s.forecasts.map(f => [null, f]));
  await putRaw('meta', s.meta, true);
  console.log(`Restored ${s.samples.length} samples, ${s.forecasts.length} forecasts.`);
}
async function save() {
  const samples = (await storeAll('samples')).map(([, r]) => r).filter(r => r.t >= keepFrom(r.s)).map(r => [r.s, r.t, r.v]);
  const quakes = (await storeAll('quakes')).map(([, q]) => q).filter(q => q.t >= Date.now() - 60 * 864e5);
  const alerts = (await storeAll('alerts')).map(([, a]) => a).sort((x, y) => y.t - x.t).slice(0, 300);
  const forecasts = (await storeAll('forecasts')).map(([, f]) => f);
  const meta = await storeAll('meta');
  await mkdir(dirname(STATE), { recursive: true });
  await writeFile(STATE, gzipSync(JSON.stringify({ v: 1, saved: Date.now(), samples, quakes, alerts, forecasts, meta })));
  console.log(`Saved ${samples.length} samples.`);
}

// ---------- ntfy ----------
const STYLE = {
  forecast:    { priority: 'high',    tags: 'crystal_ball' },
  coincidence: { priority: 'high',    tags: 'sunny,warning' },
  anomaly:     { priority: 'default', tags: 'zap' },
  quake:       { priority: 'high',    tags: 'rotating_light' },
  verify:      { priority: 'default', tags: 'white_check_mark' },
};
async function send(a) {
  const st = STYLE[a.kind] || { priority: 'default', tags: 'bell' };
  if (DRY || !TOPIC) { console.log(`[${DRY ? 'dry-run' : 'no NTFY_TOPIC'}] ${a.title} — ${a.body}`); return; }
  const headers = { Title: a.title, Priority: st.priority, Tags: st.tags };
  if (APP_URL) headers.Click = APP_URL;
  const r = await fetch(`${SERVER}/${encodeURIComponent(TOPIC)}`, { method: 'POST', body: a.body || a.title, headers });
  if (!r.ok) throw new Error(`ntfy ${r.status}: ${await r.text()}`);
}

// ---------- earth-signal snippet ----------
// When a warning fires, record the stream so the forecast page can play what the antenna heard.
// Saved under snippets/ at the repo root (the workflow commits it; GitHub Pages serves it next to the app).
const SNIP_DIR = resolve(process.env.SNIPPET_DIR || `${here}/../snippets`);
const SNIP_SEC = 30;
const run = (cmd, args) => new Promise(res => {
  const p = spawn(cmd, args); let err = '';
  p.stderr.on('data', d => err += d); p.on('error', () => res({ ok: false, err: '' })); p.on('close', c => res({ ok: c === 0, err }));
});
async function recordStream(url, t) {
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), (SNIP_SEC + 5) * 1000);
  const chunks = []; let n = 0;
  try {
    const r = await fetch(url, { signal: ac.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const rd = r.body.getReader(), end = Date.now() + SNIP_SEC * 1000;
    while (Date.now() < end && n < 2e6) { const { done, value } = await rd.read(); if (done) break; chunks.push(value); n += value.length; }
  } catch (e) { if (!n) throw e; } finally { clearTimeout(timer); ac.abort(); }
  if (n < 4096) throw new Error('stream sent no audio');
  await mkdir(SNIP_DIR, { recursive: true });
  const name = new Date(t).toISOString().replace(/[:.]/g, '-') + '.mp3', out = `${SNIP_DIR}/${name}`;
  const raw = `${out}.raw`;
  await writeFile(raw, Buffer.concat(chunks));
  // Re-encode small (mono 48 kb/s) and measure loudness, if ffmpeg is available; otherwise keep the raw MP3.
  let db = null;
  const enc = await run('ffmpeg', ['-hide_banner', '-y', '-i', raw, '-t', String(SNIP_SEC), '-ac', '1', '-b:a', '48k', '-af', 'volumedetect', out]);
  if (enc.ok) { const m = enc.err.match(/max_volume: (-?[\d.]+) dB/); db = m ? +m[1] : null; await unlink(raw); }
  else if (/\.mp3(\?|$)/.test(url)) await rename(raw, out);
  else { await unlink(raw); throw new Error('ffmpeg is needed to convert this stream to MP3'); }
  return { url: `snippets/${name}`, sec: SNIP_SEC, maxDb: db, source: url };
}
QW.onSnapshot = async (snap, st) => {
  if (!st.streamUrl || DRY && !process.env.RECORD) return;
  try { snap.audio = await recordStream(st.streamUrl, snap.t); console.log(`Recorded ${snap.audio.url} (max ${snap.audio.maxDb ?? '?'} dB).`); }
  catch (e) { snap.audio = { error: e.message }; console.warn('Stream recording failed:', e.message); }
};

// ---------- run ----------
await load();
if (process.env.QW_SETTINGS) {
  const cur = await QW.getMeta('settings', {});
  await QW.setMeta('settings', Object.assign(cur, JSON.parse(process.env.QW_SETTINGS)));
}
if (process.argv.includes('--test')) {
  await send({ kind: 'verify', title: 'Quake Watch test', body: 'Background alerts are connected.' });
} else {
  const r = await QW.collect();
  if (r.errors.length) console.warn('Source errors:', r.errors.join('; '));
  const a = r.analysis;
  console.log(`Level ${a.level}, index ${a.index == null ? '—' : a.index.toFixed(2)}, solar: ${a.solarWhy.join(', ') || 'normal'}, quakes 3d: ${a.q3}`);
  // Only a newly issued forecast pushes a notification; everything else just goes in the log.
  const push = r.alerts.filter(al => al.kind === 'forecast');
  for (const al of push) await send(al);
  console.log(`${r.alerts.length} alert(s) logged, ${push.length} forecast notification(s).`);
  // Re-tune once a day and publish the result for the phone app (the workflow commits it if it changed).
  const cal = await QW.getMeta('calibration');
  if (!cal || Date.now() - cal.t > 864e5 || process.argv.includes('--calibrate')) {
    try {
      const c = await QW.calibrate();
      console.log(`Calibration: ${c.status} — ${c.note}`);
      if (c.model) console.log(`Model: ${c.model.status} — ${c.model.note}`);
      await writeFile(CALIBRATION, JSON.stringify(c, null, 1) + '\n');
    } catch (err) { console.warn('Calibration failed:', err.message); }
  }
}
await save();
// Publish 7 days of chart history: per series, times as second deltas and values to 5 significant digits.
{
  const from = Date.now() - 7 * 864e5, by = {};
  for (const [, r] of await storeAll('samples')) {
    if (r.t < from || r.s === 'storm' || r.s.startsWith('ml.') || !Number.isFinite(r.v)) continue;
    (by[r.s] ||= []).push([r.t, r.v]);
  }
  const series = {};
  for (const [s, pts] of Object.entries(by)) {
    pts.sort((a, b) => a[0] - b[0]);
    let prev = 0; const dt = [], v = [];
    for (const [t, x] of pts) { const sec = Math.round(t / 1000); dt.push(sec - prev); prev = sec; v.push(+x.toPrecision(5)); }
    series[s] = { dt, v };
  }
  await writeFile(HISTORY, JSON.stringify({ v: 1, saved: Date.now(), series }));
}
// Publish forecasts and recent alerts for the phone app (the workflow commits it when it changes).
{
  const forecasts = (await storeAll('forecasts')).map(([, f]) => f).sort((x, y) => y.t - x.t);
  const alerts = (await storeAll('alerts')).map(([, a]) => a).filter(a => a.t >= Date.now() - 30 * 864e5).sort((x, y) => y.t - x.t);
  await writeFile(FEED, JSON.stringify({ v: 1, saved: Date.now(), forecasts, alerts }, null, 1) + '\n');
}
