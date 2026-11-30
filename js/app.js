/* Quake Watch page logic: polling loop, charts, history, settings. */
(function () {
  'use strict';
  const $ = s => document.querySelector(s);
  const POLL_MS = 5 * QW.MIN;
  const BUILD = '2026-11-30c';
  let rangeH = 24, charts = {}, busy = false, quakes = [];

  const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const fmtT = t => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const ago = t => { const m = Math.round((Date.now() - t) / 6e4); return m < 60 ? m + ' min ago' : m < 2880 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' d ago'; };
  function toast(msg) { const el = $('#toast'); el.textContent = msg; el.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => el.hidden = true, 3500); }

  // ---------- Navigation ----------
  document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => {
    document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
    document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + b.dataset.view));
    if (b.dataset.view === 'dash') renderCharts();
    if (b.dataset.view === 'events') renderEvents();
    if (b.dataset.view === 'settings') renderSettings();
  });
  $('#ranges').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    rangeH = +b.dataset.h;
    document.querySelectorAll('#ranges button').forEach(x => x.classList.toggle('on', x === b));
    renderCharts();
  };

  // ---------- Status card ----------
  async function renderStatus(a) {
    a = a || await QW.analyze();
    $('#idx').textContent = a.index == null ? '—' : a.index.toFixed(2);
    const lv = $('#level'); lv.className = 'pill ' + a.level; lv.textContent = a.level;
    $('#status').className = 'card status ' + a.level;
    $('#reason').textContent = a.reason;
    $('#chips').innerHTML = Object.entries(a.scores).map(([k, s]) => {
      const z = s.z == null ? `<span class="small">baseline ${s.n} pts</span>` : `z <b>${s.z >= 0 ? '+' : ''}${s.z.toFixed(2)}</b>`;
      return `<span class="chip ${s.z != null && Math.abs(s.z) >= 3 ? 'hot' : ''}">${k} ${z}</span>`;
    }).join('') || '<span class="small">No data yet.</span>';
    const last = await QW.getMeta('lastCollect', 0);
    $('#meta').textContent = [
      a.kp != null ? `Kp ${a.kp.toFixed(1)}` : null,
      a.ap != null ? `a ${a.ap}` : null,
      a.dst != null ? `Dst ${a.dst} nT` : null,
      a.f107 != null ? `F10.7 ${a.f107.toFixed(0)} sfu` : null,
      a.xray != null ? `X-ray ${QW.xrayClass(a.xray)}` : null,
      `quakes 3 d: ${a.q3} (≈${a.expected3.toFixed(1)} usual)`,
      last ? `updated ${ago(last)}` : 'not yet updated',
      'app v25',
    ].filter(Boolean).join(' · ');
  }

  // Forecasts come from the cloud collector only (see QW.collect's phone option); older phone-made ones are hidden.
  const cloudForecasts = async () => (await QW.getForecasts()).filter(f => f.src === 'cloud');

  // Measure a stream's loudness from a few seconds of it, separately from playback (the stream allows CORS).
  async function streamLevel(url) {
    const ac = new AbortController(), chunks = []; let n = 0;
    setTimeout(() => ac.abort(), 6000);
    try {
      const rd = (await fetch(url, { signal: ac.signal, cache: 'no-store' })).body.getReader();
      while (n < 80000) { const { done, value } = await rd.read(); if (done) break; chunks.push(value); n += value.length; }
    } catch (e) { if (n < 8000) throw e; } finally { ac.abort(); }
    const buf = new Uint8Array(n); let o = 0; for (const c of chunks) { buf.set(c, o); o += c.length; }
    const ctx = new (self.OfflineAudioContext || self.webkitOfflineAudioContext)(1, 44100, 44100);
    const audio = await new Promise((res, rej) => ctx.decodeAudioData(buf.buffer, res, rej));
    let peak = 0, sum = 0, cnt = 0;
    for (let ch = 0; ch < audio.numberOfChannels; ch++) for (const v of audio.getChannelData(ch)) { const a = Math.abs(v); if (a > peak) peak = a; sum += v * v; cnt++; }
    const db = x => Math.max(-91, 20 * Math.log10(x || 1e-10));
    return { peak: db(peak), rms: db(Math.sqrt(sum / cnt)) };
  }

  // ---------- Forecast + stream ----------
  async function renderForecast() {
    const st = await QW.settings();
    // Every forecast whose window is still running; once it closes it leaves this card and lives on in the scorecard.
    const active = (await cloudForecasts()).filter(f => f.status === 'open' && f.until > Date.now()).sort((x, y) => x.until - y.until);
    const a = await QW.analyze();
    let html = `<h2>${active.length > 1 ? `${active.length} active forecasts` : 'Forecast'}</h2>`;
    for (const f of active) {
      const left = Math.max(0, (f.until - Date.now()) / QW.DAY);
      html += `<div class="fc-item" data-fc="${f.id}"><p><b>Active:</b> M${f.mag}+ within ${QW.mi(f.radiusKm)} miles by ${fmtT(f.until)} <span class="small">(${left.toFixed(1)} days left)</span></p>
        <p class="small">Trigger: ${f.trigger} · ${f.detail}${f.baseChance != null ? ` · chance by luck alone ≈ ${Math.round(f.baseChance * 100)}%` : ''}</p>
        <p class="tap-hint">Tap for the charts and details ›</p></div>`;
    }
    if (!active.length)
      html += `<p class="small">No active forecast. One opens when the Earth capacitor's plates (telluric and ionosphere) break from baseline, when the sun's electrical input surges and Florida's plates respond, when solar and seismic activity rise together, or when the learned model sees high odds.</p>`;
    html += `<p class="small">Solar input: ${a.solarWhy.length ? '<b>rising</b>, ' + a.solarWhy.join(', ') : 'normal'} · Seismic reports: ${a.q3} in 3 days (≈${a.expected3.toFixed(1)} usual)</p>`;
    if (a.ml) html += `<p class="small">Learned model: ${a.ml.status === 'skilled' ? `<b>${Math.round(a.ml.p * 100)}%</b> chance of a qualifying quake vs ${Math.round(a.ml.base * 100)}% usual`
      : `still learning (not yet beating chance, so it isn't issuing forecasts; current estimate ${Math.round(a.ml.p * 100)}%)`}</p>`;
    $('#forecast').innerHTML = html;
    $('#forecast').classList.toggle('active', active.length > 0);
    const el = $('#stream');
    if (st.streamUrl) {
      if (el.dataset.src !== st.streamUrl) {
        el.dataset.src = st.streamUrl;
        const known = QW.STREAMS.find(x => x.url === st.streamUrl);
        const opts = QW.STREAMS.map(x => `<option value="${x.url}"${x === known ? ' selected' : ''}>${x.name}</option>`).join('')
          + (known ? '' : '<option selected value="">Custom (set in Settings)</option>');
        el.innerHTML = `<select id="stream-pick" class="wide">${opts}</select>
          <audio controls preload="none" src="${st.streamUrl.replace(/"/g, '&quot;')}"></audio><p class="small" id="stream-status">Tap play to connect.</p>`;
        const au = el.querySelector('audio'), ss = el.querySelector('#stream-status');
        const say = t => { ss.textContent = t; };
        el.querySelector('#stream-pick').onchange = e => {
          if (!e.target.value) return;
          saveSetting('streamUrl', e.target.value).then(() => saveSetting('streamPicked', true)).then(renderForecast);
        };
        const oggNoGo = (known?.ogg || /\.ogg(\?|$)/.test(st.streamUrl)) && !au.canPlayType('audio/ogg; codecs=vorbis');
        if (oggNoGo) say("This device can't play this station's Ogg format (iPhones need iOS 26 or newer). Pick the Tonopah MP3 station or update iOS. Warning clips on forecast pages still play: they're saved as MP3.");
        let stall = null;
        au.onplay = () => {
          say('Connecting…'); clearTimeout(stall);
          stall = setTimeout(() => { if (!au.paused && au.readyState < 3) say("This station hasn't started after 15 seconds. It may be offline, or this device may not handle its stream format: pick another station above (Tonopah is MP3)."); }, 15000);
        };
        au.onwaiting = () => say('Buffering…');
        let lvTimer = null;
        const check = async () => {
          const lv = await streamLevel(st.streamUrl).catch(() => null);
          if (au.paused) return;
          if (!lv) say('Connected and receiving audio. If you hear nothing, check your volume and the silent switch. Natural VLF is mostly crackle (sferics from lightning), with occasional whistles and dawn chorus.');
          else if (lv.peak <= -80) say(`Connected, but the station is sending silence right now (level ${lv.peak.toFixed(0)} dB, the digital floor). Nothing is wrong on your end; EPD Labs sometimes runs it this way between sessions. Checking again every 30 s.`);
          else say(`Connected and receiving audio · level ${lv.rms.toFixed(0)} dB average, ${lv.peak.toFixed(0)} dB peak. If you hear nothing, check your volume and the silent switch.`);
        };
        au.onplaying = () => { clearTimeout(stall); say('Connected. Measuring the signal level…'); check(); clearInterval(lvTimer); lvTimer = setInterval(check, 30000); };
        au.onpause = () => { clearInterval(lvTimer); say('Paused.'); };
        au.onerror = () => say(oggNoGo ? "This device can't play this station's Ogg format (iPhones need iOS 26 or newer). Pick the Tonopah MP3 station or update iOS."
          : "Couldn't play this stream: the station may be offline (try another one above), or the link points to a web page instead of the audio itself.");
      }
    } else {
      el.dataset.src = '';
      el.innerHTML = '<p class="small">Add an earth-signal stream URL in Settings (for example the EPD Laboratories ELF/VLF feed) to listen here.</p>';
    }
  }
  async function renderScore() {
    const st = await QW.settings();
    const fcs = await cloudForecasts();
    const done = fcs.filter(f => f.status !== 'open'), hits = done.filter(f => f.status === 'hit');
    const base = done.filter(f => f.baseChance != null);
    const expected = base.reduce((x, f) => x + f.baseChance, 0);
    let baseTxt = '';
    try { baseTxt = ` Luck alone: ≈${Math.round(QW.chance((await QW.baseRate(st)).perDay, st.forecastDays) * 100)}% per ${st.forecastDays}-day window at current settings.`; } catch {}
    $('#score').innerHTML = done.length
      ? `<p><b>${hits.length} hit${hits.length === 1 ? '' : 's'} / ${done.length} scored</b> (${Math.round(hits.length / done.length * 100)}%) · chance would give ≈${expected.toFixed(1)} hits.${baseTxt}</p>
         <p class="small">${done.length < 10 ? 'Too few forecasts to judge yet. It needs at least 10–20 before the comparison means anything.' : hits.length > expected * 1.5 ? 'Running ahead of chance so far.' : 'Not beating chance so far.'}</p>`
      : `<p class="small">No forecasts scored yet.${baseTxt}</p>`;
    // Per trigger, so it shows which of the Dollard signals is actually earning its keep.
    const byT = {};
    for (const f of done) { const b = byT[f.trigger] ||= { n: 0, hits: 0, exp: 0 }; b.n++; if (f.status === 'hit') b.hits++; b.exp += f.baseChance || 0; }
    if (Object.keys(byT).length > 1 || (done.length && Object.keys(byT)[0] !== 'telluric/ionospheric anomaly'))
      $('#score').innerHTML += `<table class="kv">${Object.entries(byT).map(([k, b]) => `<tr><th>${k}</th><td>${b.hits}/${b.n} hits · luck ≈${b.exp.toFixed(1)}</td></tr>`).join('')}</table>`;
    const cal = await QW.getMeta('calibration');
    if (cal?.model) $('#score').innerHTML += `<p class="small">Learned model: ${cal.model.note}</p>`;
    $('#forecasts').innerHTML = fcs.slice(0, 50).map(f =>
      `<li class="tap" data-fc="${f.id}"><span class="mag fc-${f.status}">${f.status.toUpperCase()}</span><span>M${f.mag}+ · ${QW.mi(f.radiusKm)} mi · ${f.trigger}<br><span class="small">${
        f.quake ? `M${f.quake.mag.toFixed(1)} ${QW.imperial(f.quake.place)}, ${(f.lead / QW.DAY).toFixed(1)} d lead` : f.detail || ''}</span></span><span class="when">${fmtT(f.t)}</span></li>`).join('');
  }

  // ---------- Charts ----------
  function quakeMarkers() {
    return {
      hooks: {
        draw: [u => {
          const { ctx } = u, [x0, x1] = [u.scales.x.min, u.scales.x.max];
          ctx.save();
          ctx.strokeStyle = css('--quake'); ctx.fillStyle = css('--quake');
          ctx.setLineDash([4, 4]); ctx.lineWidth = devicePixelRatio;
          ctx.font = `${11 * devicePixelRatio}px system-ui`;
          for (const q of quakes) {
            const t = q.t / 1000; if (t < x0 || t > x1) continue;
            const x = Math.round(u.valToPos(t, 'x', true));
            ctx.beginPath(); ctx.moveTo(x, u.bbox.top); ctx.lineTo(x, u.bbox.top + u.bbox.height); ctx.stroke();
            ctx.fillText('M' + (q.mag ?? 0).toFixed(1), x + 3 * devicePixelRatio, u.bbox.top + 12 * devicePixelRatio);
          }
          ctx.restore();
        }],
      },
    };
  }

  /* Spec zones, so anyone can tell at a glance whether a reading is normal. A def may carry
   *   band:   { lo, hi, median, k }  — green "normal" zone with red zones above and below it;
   *                                    readings outside it get red dots
   *   limits: [{ v, label, level }]  — fixed thresholds; the area above each one is shaded
   *                                    amber (level 'watch') or red (anything else) */
  function limitsPlugin(defs) {
    const y = (u, d, v) => Math.round(u.valToPos(v, d.scale || 'y', true));
    const clampY = (u, py) => Math.max(u.bbox.top, Math.min(u.bbox.top + u.bbox.height, py));
    const zone = (u, y0, y1, color, alpha) => {
      const { ctx } = u, { left, width } = u.bbox;
      y0 = clampY(u, y0); y1 = clampY(u, y1);
      if (Math.abs(y1 - y0) < 1) return;
      ctx.globalAlpha = alpha; ctx.fillStyle = color; ctx.fillRect(left, Math.min(y0, y1), width, Math.abs(y1 - y0)); ctx.globalAlpha = 1;
    };
    const line = (u, d, v, color, label, dash, width = 1) => {
      const { ctx } = u, py = y(u, d, v), { left, top, height } = u.bbox, dpr = devicePixelRatio;
      if (py < top || py > top + height) return;
      ctx.strokeStyle = color; ctx.setLineDash(dash); ctx.lineWidth = width * dpr;
      ctx.beginPath(); ctx.moveTo(left, py); ctx.lineTo(left + u.bbox.width, py); ctx.stroke();
      if (label) {
        ctx.font = `600 ${10 * dpr}px system-ui`; ctx.textAlign = 'left';
        const w = ctx.measureText(label).width + 6 * dpr, ty = py - 3 * dpr;
        ctx.globalAlpha = 0.85; ctx.fillStyle = css('--card'); ctx.fillRect(left + 2 * dpr, ty - 10 * dpr, w, 12 * dpr); ctx.globalAlpha = 1;
        ctx.fillStyle = color; ctx.fillText(label, left + 5 * dpr, ty);
      }
    };
    return {
      hooks: {
        drawAxes: [u => { // zones go under the data
          const { ctx } = u, { left, width, top, height } = u.bbox;
          ctx.save(); ctx.beginPath(); ctx.rect(left, top, width, height); ctx.clip();
          defs.forEach(d => {
            if (d.band) {
              const yHi = y(u, d, d.band.hi), yLo = y(u, d, d.band.lo);
              zone(u, top, yHi, css('--elevated'), 0.08);
              zone(u, yHi, yLo, css('--quiet'), 0.13);
              zone(u, yLo, top + height, css('--elevated'), 0.08);
            }
            const ls = [...(d.limits || [])].sort((p, q) => p.v - q.v);
            ls.forEach((l, i) => {
              const yTop = i + 1 < ls.length ? y(u, d, ls[i + 1].v) : top;
              zone(u, y(u, d, l.v), yTop, css(l.level === 'watch' ? '--watch' : '--elevated'), 0.10);
            });
            if (ls.length) zone(u, y(u, d, ls[0].v), top + height, css('--quiet'), 0.08);
          });
          ctx.restore();
        }],
        draw: [u => {
          const { ctx } = u, { left, width, top, height } = u.bbox, dpr = devicePixelRatio;
          ctx.save(); ctx.beginPath(); ctx.rect(left, top, width, height); ctx.clip();
          defs.forEach((d, i) => {
            if (d.band) {
              const b = d.band;
              line(u, d, b.median, css('--muted'), 'typical', [2 * dpr, 3 * dpr]);
              line(u, d, b.hi, css('--quiet'), 'normal high', [], 1.5);
              line(u, d, b.lo, css('--quiet'), 'normal low', [], 1.5);
              ctx.fillStyle = css('--elevated'); ctx.setLineDash([]);
              const xs = u.data[0], vs = u.data[i + 1];
              for (let j = 0; j < vs.length; j++) {
                const v = vs[j]; if (v == null || (v <= b.hi && v >= b.lo)) continue;
                const px = u.valToPos(xs[j], 'x', true), py = y(u, d, v);
                ctx.beginPath(); ctx.arc(px, py, 4 * dpr, 0, 2 * Math.PI); ctx.fill();
              }
            }
            (d.limits || []).forEach(l => line(u, d, l.v, css(l.level === 'watch' ? '--watch' : '--elevated'), l.label, [6 * dpr, 3 * dpr], 1.5));
          });
          ctx.restore();
        }],
      },
    };
  }

  /* Status badge on each chart title: where the latest reading sits against its spec. */
  function badge(id, level, text, detail) {
    const el = document.getElementById('b-' + id); if (!el) return;
    el.className = 'spec ' + level; el.innerHTML = `<b>${text}</b>${detail ? ` <span>${detail}</span>` : ''}`;
  }
  const last = pts => { for (let i = pts.length - 1; i >= 0; i--) if (pts[i][1] != null) return pts[i]; return null; };
  const fmtN = v => Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2);
  function bandBadge(id, pts, b, when = 'latest') {
    const p = last(pts);
    if (!p) return badge(id, 'none', 'NO DATA');
    if (!b) return when === 'latest' ? badge(id, 'none', 'LEARNING', 'needs more history for a normal range')
      : badge(id, 'none', 'NO RANGE', 'no normal range was recorded for this warning');
    const range = `${when} ${fmtN(p[1])} · normal ${fmtN(b.lo)} to ${fmtN(b.hi)}`;
    if (p[1] > b.hi) badge(id, 'bad', 'ABOVE NORMAL', range);
    else if (p[1] < b.lo) badge(id, 'bad', 'BELOW NORMAL', range);
    else badge(id, 'ok', 'NORMAL', range);
  }

  // Solid vertical line at the moment a warning fired.
  function markPlugin(t) {
    return { hooks: { draw: [u => {
      const { ctx } = u, dpr = devicePixelRatio, x = Math.round(u.valToPos(t / 1000, 'x', true));
      ctx.save(); ctx.strokeStyle = css('--s1'); ctx.fillStyle = css('--s1'); ctx.lineWidth = 2 * dpr; ctx.setLineDash([]);
      ctx.beginPath(); ctx.moveTo(x, u.bbox.top); ctx.lineTo(x, u.bbox.top + u.bbox.height); ctx.stroke();
      ctx.font = `bold ${10 * dpr}px system-ui`; ctx.textAlign = 'right'; ctx.fillText('trigger', x - 4 * dpr, u.bbox.top + u.bbox.height - 6 * dpr);
      ctx.restore();
    }] } };
  }

  async function plot(id, defs, opts = {}) {
    const el = document.getElementById(id);
    const from = opts.from ?? (rangeH ? Date.now() - rangeH * QW.HOUR : 0), to = opts.to ?? Date.now();
    const raw = await Promise.all(defs.map(d => d.data ? d.data(from) : QW.getSeries(d.s, from)));
    if (charts[id]) { charts[id].destroy(); delete charts[id]; }
    if (!raw.some(r => r.length)) { el.innerHTML = '<div class="empty">No data in this range yet — history builds up as the app runs.</div>'; return; }
    el.innerHTML = '';
    const tables = raw.map(r => [r.map(p => p[0] / 1000), r.map(p => p[1])]);
    const data = uPlot.join(tables.map(t => t[0].length ? t : [[from / 1000], [null]]));
    const axisStyle = { stroke: css('--muted'), grid: { stroke: css('--line'), width: 1 }, ticks: { stroke: css('--line') } };
    const xMin = from ? from / 1000 : Math.min(...tables.filter(t => t[0].length).map(t => t[0][0]));
    const scales = { x: { time: true, range: () => [xMin, to / 1000] } }, axes = [Object.assign({}, axisStyle)];
    const seen = new Set();
    defs.forEach(d => {
      const sc = d.scale || 'y';
      if (seen.has(sc)) return; seen.add(sc);
      // Stretch the axis so the baseline band / limit lines stay in view.
      const ext = defs.filter(x => (x.scale || 'y') === sc).flatMap(x => [...(x.band ? [x.band.lo, x.band.hi] : []), ...(x.limits || []).map(l => l.v)]);
      const decade = (v, f) => 10 ** f(Math.log10(v));
      scales[sc] = d.log ? { distr: 3, log: 10, ...(ext.length ? { range: (u, mn, mx) => [ // whole decades, with the limit lines in view
          decade(Math.min(mn ?? Infinity, ...ext) / 1.5, Math.floor), decade(Math.max(mx ?? 0, ...ext) * 1.5, Math.ceil)] } : {}) }
        : d.range ? { range: d.range }
        : ext.length ? { range: (u, mn, mx) => uPlot.rangeNum(Math.min(mn ?? Infinity, ...ext), Math.max(mx ?? -Infinity, ...ext), 0.1, true) } : {};
      axes.push(Object.assign({}, axisStyle, d.fmtAxis ? { values: (u, vs) => vs.map(d.fmtAxis) } : {}, { scale: sc, side: seen.size === 1 ? 3 : 1, size: 52, label: d.axis || '', labelSize: 18,
        grid: seen.size === 1 ? axisStyle.grid : { show: false } }));
    });
    const series = [{}].concat(defs.map(d => ({
      label: d.label, stroke: css(d.color), width: 1.5, scale: d.scale || 'y', spanGaps: true,
      points: { show: d.points || false, size: 4 }, paths: d.step ? uPlot.paths.stepped({ align: 1 }) : undefined,
      value: (u, v) => v == null ? '—' : d.fmt ? d.fmt(v) : v.toFixed(d.dp ?? 2),
    })));
    charts[id] = new uPlot({
      width: el.clientWidth, height: opts.height || 220, scales, axes, series,
      cursor: { sync: { key: opts.sync || 'qw' } }, legend: { live: true }, plugins: [limitsPlugin(defs), quakeMarkers(), ...(opts.mark ? [markPlugin(opts.mark)] : [])],
    }, data, el);
  }

  async function renderCharts() {
    quakes = await QW.getQuakes();
    const st = await QW.settings();
    $('#mag-hint').textContent = `USGS ${st.magStation}, 1-min`;
    // Bands use the same 8-day window and threshold the anomaly index uses, whatever range is shown.
    const k = st.anomalyThreshold, from8 = Date.now() - 8 * QW.DAY;
    const [pE, pTEC, pULF, pX, pKp, pDst, pIdx] = await Promise.all([
      QW.getSeries('tell.E', from8), QW.getSeries('iono.dTEC', from8),
      Promise.all([QW.getSeries('geo.H', from8), QW.getSeries('geo.Z', from8)]).then(([H, Z]) => QW.polarization(H, Z)),
      QW.getSeries('sun.Xray', Date.now() - QW.DAY), QW.getSeries('sw.Kp', Date.now() - QW.DAY),
      QW.getSeries('sw.Dst', Date.now() - QW.DAY), QW.getSeries('idx', Date.now() - QW.DAY),
    ]);
    // |E| and the Z/H ratio can't go below zero, so their normal range starts at 0 at most.
    const floor0 = b => b && Object.assign(b, { lo: Math.max(0, b.lo) });
    const bE = floor0(QW.baselineBand(pE, k)), bTEC = QW.baselineBand(pTEC, k), bULF = floor0(QW.baselineBand(pULF, k));
    // Status badges: where the latest reading sits against each chart's spec.
    bandBadge('tell', pE, bE); bandBadge('iono', pTEC, bTEC); bandBadge('ulf', pULF, bULF);
    const kp = last(pKp)?.[1], dst = last(pDst)?.[1], x = last(pX)?.[1], ix = last(pIdx)?.[1];
    const storm = (kp ?? 0) >= 5 || (dst ?? 0) <= -50;
    badge('mag', kp == null && dst == null ? 'none' : storm ? 'bad' : 'ok', kp == null && dst == null ? 'NO DATA' : storm ? 'STORM' : 'CALM',
      storm ? 'solar storm is shaking the field' : 'daily swings only');
    badge('sun', x == null ? 'none' : x >= 1e-5 ? 'bad' : x >= 1e-6 ? 'watch' : 'ok', x == null ? 'NO DATA' : x >= 1e-5 ? 'STRONG FLARE' : x >= 1e-6 ? 'MINOR FLARE' : 'QUIET',
      x == null ? '' : `X-ray ${QW.xrayClass(x)} · strong flares start at M`);
    badge('space', kp == null ? 'none' : kp >= 5 ? 'bad' : kp >= 4 ? 'watch' : 'ok', kp == null ? 'NO DATA' : kp >= 5 ? 'STORM' : kp >= 4 ? 'UNSETTLED' : 'CALM',
      kp == null ? '' : `Kp ${kp.toFixed(1)} · storm at 5`);
    badge('idx', ix == null ? 'none' : ix >= k ? 'bad' : ix >= k * 0.66 ? 'watch' : 'ok', ix == null ? 'NO DATA' : ix >= k ? 'ELEVATED' : ix >= k * 0.66 ? 'WATCH' : 'NORMAL',
      ix == null ? '' : `latest ${ix.toFixed(2)} · watch at ${(k * 0.66).toFixed(2)}, elevated at ${k}`);
    await Promise.all([
      plot('c-tell', [
        { s: 'tell.E', label: '|E| mV/km', color: '--s1', points: true, band: bE },
        { s: 'tell.Ex', label: 'Ex', color: '--s2' },
        { s: 'tell.Ey', label: 'Ey', color: '--s3' },
      ]),
      plot('c-iono', [
        { s: 'iono.TEC', label: 'TEC (TECU)', color: '--s2', axis: 'TECU', points: true },
        { s: 'iono.dTEC', label: 'Anomaly (TECU)', color: '--s1', scale: 'd', axis: 'Δ TECU', points: true, band: bTEC },
      ]),
      plot('c-mag', [
        { s: 'geo.H', label: 'H (nT)', color: '--s2', axis: 'H nT', dp: 1 },
        { s: 'geo.Z', label: 'Z (nT)', color: '--s3', scale: 'z', axis: 'Z nT', dp: 1 },
      ]),
      plot('c-ulf', [{
        label: 'Z/H ratio', color: '--s4', dp: 3, band: bULF,
        data: async from => QW.polarization(
          await QW.getSeries('geo.H', from - QW.HOUR), await QW.getSeries('geo.Z', from - QW.HOUR)).filter(p => p[0] >= from),
      }]),
      plot('c-sun', [
        { s: 'sun.Xray', label: 'X-ray', color: '--s1', scale: 'xr', log: true, axis: 'W/m²', fmt: QW.xrayClass, fmtAxis: v => QW.xrayClass(v),
          limits: [{ v: 1e-6, label: 'minor flare (C)', level: 'watch' }, { v: 1e-5, label: 'strong flare (M)' }] },
        { s: 'sun.F107', label: 'F10.7 sfu', color: '--s2', scale: 'f', axis: 'sfu', dp: 0, points: true },
      ]),
      plot('c-space', [
        { s: 'sw.Kp', label: 'Kp', color: '--s4', step: true, range: [0, 9], axis: 'Kp', dp: 2, limits: [{ v: 4, label: 'unsettled', level: 'watch' }, { v: 5, label: 'storm' }] },
        { label: 'Wind mi/s', color: '--s1', scale: 'v', axis: 'mi/s', dp: 0,
          data: async from => (await QW.getSeries('sw.speed', from)).map(([t, v]) => [t, v == null ? v : v / QW.KM_PER_MI]) },
      ]),
      plot('c-idx', [{ s: 'idx', label: 'Index', color: '--s1', points: true,
        limits: [{ v: k, label: 'elevated: forecast opens' }, { v: +(k * 0.66).toFixed(2), label: 'watch', level: 'watch' }] }], { height: 180 }),
    ]);
  }
  new ResizeObserver(() => { for (const [id, c] of Object.entries(charts)) c.setSize({ width: document.getElementById(id).clientWidth, height: c.height }); })
    .observe($('main'));
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', renderCharts);

  // ---------- Events ----------
  async function renderEvents() {
    const st = await QW.settings();
    quakes = (await QW.getQuakes()).filter(q => q.t > Date.now() - 30 * QW.DAY);
    $('#q-hint').textContent = `within ${QW.mi(st.radiusKm)} miles · last 30 days · USGS`;
    $('#quakes').innerHTML = quakes.length ? quakes.slice(0, 100).map(q =>
      `<li><span class="mag">M${(q.mag ?? 0).toFixed(1)}</span><a href="${q.url}" target="_blank" rel="noopener">${QW.imperial(q.place) || q.id}</a><span class="when">${fmtT(q.t)}</span></li>`).join('')
      : '<li class="empty">No earthquakes recorded in the radius yet.</li>';
    await renderScore();
    const al = await QW.getAlerts();
    $('#alerts').innerHTML = al.length ? al.slice(0, 200).map(a =>
      `<li${a.ft || a.snap ? ` class="tap" data-al="${a.id}"` : ''}><span class="mag">${{ quake: '⚑', forecast: '◎', verify: '✓', coincidence: '☉' }[a.kind] || '◆'}</span><span><b>${QW.imperial(a.title)}</b><br><span class="small">${QW.imperial(a.body) || ''}</span></span><span class="when">${fmtT(a.t)}</span></li>`).join('')
      : '<li class="empty">No alerts yet.</li>';
  }

  // Collapsible Events sections remember whether they were open.
  document.querySelectorAll('details.fold').forEach(d => {
    if (localStorage.getItem(d.id) === 'closed') d.open = false;
    d.addEventListener('toggle', () => localStorage.setItem(d.id, d.open ? 'open' : 'closed'));
  });

  // ---------- Warning snapshot ----------
  // Tapping the active forecast on the Monitor tab opens the same details as the scorecard.
  $('#forecast').onclick = async e => {
    const id = +e.target.closest('[data-fc]')?.dataset.fc; if (!id) return;
    const f = (await cloudForecasts()).find(x => x.id === id);
    if (f) showSnapshot({ f, title: `Forecast: M${f.mag}+ within ${QW.mi(f.radiusKm)} miles`, t: f.t });
  };
  $('#forecasts').onclick = async e => {
    const li = e.target.closest('[data-fc]'); if (!li) return;
    const f = (await cloudForecasts()).find(x => x.id === +li.dataset.fc);
    if (f) showSnapshot({ f, title: `Forecast: M${f.mag}+ within ${QW.mi(f.radiusKm)} miles`, t: f.t });
  };
  $('#alerts').onclick = async e => {
    const li = e.target.closest('[data-al]'); if (!li) return;
    const a = (await QW.getAlerts()).find(x => x.id === +li.dataset.al); if (!a) return;
    const f = a.ft ? (await cloudForecasts()).filter(x => Math.abs(x.t - a.ft) < QW.HOUR).sort((x, y) => Math.abs(x.t - a.ft) - Math.abs(y.t - a.ft))[0] : null;
    showSnapshot({ f, snap: a.snap, title: QW.imperial(a.title), body: QW.imperial(a.body), t: a.ft || a.t });
  };
  $('#snap-close').onclick = () => $('#snap').close();
  $('#snap').onclick = e => { if (e.target === e.currentTarget) $('#snap').close(); }; // tap outside the panel
  $('#snap').addEventListener('close', () => { document.body.classList.remove('modal-open'); snapGen++; if (fcMap) { fcMap.remove(); fcMap = null; } for (const id of Object.keys(charts)) if (id.startsWith('x-')) { charts[id].destroy(); delete charts[id]; } });

  let snapGen = 0, fcMap = null;
  // Map of a forecast's area (translucent red) and the qualifying quakes that landed in it during the window.
  async function drawForecastMap(f) {
    const el = $('#fc-map'); if (!el || !self.L) return;
    if (fcMap) fcMap.remove();
    const dark = matchMedia('(prefers-color-scheme: dark)').matches;
    fcMap = L.map(el, { zoomControl: true, attributionControl: true, scrollWheelZoom: false, zoomSnap: 0.25, minZoom: 4, maxZoom: 9, maxBoundsViscosity: 1,
      maxBounds: [[3, -112], [49, -50]], preferCanvas: false });
    el.style.background = dark ? '#0e2233' : '#cfe3f2'; // water
    // Built-in basemap (Natural Earth, public domain): no tile server, no API key, works offline.
    const bm = await (drawForecastMap.base ||= fetch('vendor/basemap.json').then(r => r.json()));
    if (!fcMap) return;
    const ll = pts => pts.map(([x, y]) => [y, x]);
    const land = dark ? '#273039' : '#f3f1ea', edge = dark ? '#566270' : '#a9b0b8';
    L.polygon(bm.land.map(ll), { stroke: false, fillColor: land, fillOpacity: 1, interactive: false }).addTo(fcMap);
    L.polygon(bm.lakes.map(ll), { stroke: false, fillColor: dark ? '#0e2233' : '#cfe3f2', fillOpacity: 1, interactive: false }).addTo(fcMap);
    L.polyline(bm.states.map(ll), { color: edge, weight: 0.6, opacity: 0.7, interactive: false }).addTo(fcMap);
    L.polyline(bm.countries.map(ll), { color: edge, weight: 1.2, interactive: false }).addTo(fcMap);
    fcMap.attributionControl.setPrefix(false).addAttribution('Map: <a href="https://www.naturalearthdata.com/" target="_blank" rel="noopener">Natural Earth</a>');
    // Frame the circle first (a circle can't report its bounds until the map has a view).
    const dLat = f.radiusKm / 111.32, dLon = dLat / Math.cos(QW.FL.lat * Math.PI / 180);
    fcMap.fitBounds([[QW.FL.lat - dLat, QW.FL.lon - dLon], [QW.FL.lat + dLat, QW.FL.lon + dLon]], { padding: [8, 8] });
    const red = '#e5484d';
    L.circle([QW.FL.lat, QW.FL.lon], { radius: f.radiusKm * 1000, color: red, weight: 2, fillColor: red, fillOpacity: 0.22 }).addTo(fcMap);
    const end = Math.min(f.until, Date.now());
    const qs = (await QW.getQuakes()).filter(q => q.t >= f.t && q.t <= end && q.mag >= f.mag && QW.distKm(q) <= f.radiusKm);
    if (f.quake && !qs.some(q => q.id === f.quake.id)) { const h = quakes.find(q => q.id === f.quake.id); if (h) qs.push(h); }
    for (const q of qs) {
      const hit = f.quake && q.id === f.quake.id;
      L.circleMarker([q.lat, q.lon], { radius: 3 + q.mag * 1.5, color: hit ? (dark ? '#fff' : '#000') : red, weight: hit ? 3 : 1, fillColor: red, fillOpacity: 0.85 })
        .bindTooltip(`M${q.mag.toFixed(1)} ${QW.imperial(q.place)} · ${fmtT(q.t)}`).addTo(fcMap);
    }
    // The dialog may still be laying out when the map is created.
    requestAnimationFrame(() => fcMap && fcMap.invalidateSize());
  }
  const frame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
  async function showSnapshot({ f, snap, title, body, t }) {
    const gen = ++snapGen;
    $('#snap-body').innerHTML = `<h2>${title}</h2><p class="small">Loading…</p>`;
    document.body.classList.add('modal-open');
    if (!$('#snap').open) $('#snap').showModal();
    $('#snap').scrollTop = 0;
    snap = snap || f?.snap;
    let rebuilt = false;
    if (!snap) { // older warnings: rebuild the charts from this device's own history if it has that period
      const s = await QW.snapshot(t, null, null, { light: true });
      if (gen !== snapGen) return;
      if (Object.values(s.series).some(p => p.length)) { snap = s; rebuilt = true; }
    }
    const sign = z => z == null ? '—' : (z >= 0 ? '+' : '') + z.toFixed(2);
    const row = (k, v) => v == null || v === '' ? '' : `<tr><th>${k}</th><td>${v}</td></tr>`;
    let html = `<h2>${title}</h2><p class="small">Triggered ${fmtT(t)}${f?.src === 'cloud' ? ' · issued by the cloud collector' : ''}</p>`;
    if (body) html += `<p>${body}</p>`;
    if (f) {
      const res = f.status === 'hit' ? `<b>HIT</b>: M${f.quake.mag.toFixed(1)} ${QW.imperial(f.quake.place)}, ${(f.lead / QW.DAY).toFixed(1)} days after`
        : f.status === 'miss' ? '<b>MISS</b>: no qualifying quake in the window' : `<b>OPEN</b> until ${fmtT(f.until)}`;
      html += `<table class="kv">${row('Prediction', `M${f.mag}+ within ${QW.mi(f.radiusKm)} miles by ${fmtT(f.until)}`)}${row('Result', res)}
        ${row('Trigger', `${f.trigger}${f.detail ? ' · ' + f.detail : ''}`)}${row('Chance by luck alone', f.baseChance != null ? `≈${Math.round(f.baseChance * 100)}%` : null)}</table>
        <h3>Forecast area</h3><div class="fc-map" id="fc-map"></div>
        <p class="small">Red: the ${QW.mi(f.radiusKm)}-mile forecast area around central Florida. Dots: M${f.mag}+ quakes inside it during the window${f.status === 'hit' ? ', with the hit ringed' : ''}.</p>`;
    }
    if (snap && snap.scores) {
      html += `<h3>Levels at trigger</h3><table class="kv">
        ${row('Precursor index', `<b>${snap.index == null ? '—' : snap.index.toFixed(2)}</b> (elevated at ${snap.k}, watch at ${(snap.k * 0.66).toFixed(2)}) · ${snap.level}`)}
        ${Object.entries(snap.scores).map(([n, x]) => row(n, `z <b class="${x.z != null && Math.abs(x.z) >= 3 ? 'hotz' : ''}">${sign(x.z)}</b> · value ${x.value ?? '—'} · ${x.n} baseline pts`)).join('')}
        ${row('Kp / Ap', [snap.kp?.toFixed(1), snap.ap].filter(v => v != null).join(' / ') || null)}${row('Dst', snap.dst != null ? snap.dst + ' nT' : null)}
        ${row('F10.7', snap.f107 != null ? snap.f107.toFixed(0) + ' sfu' : null)}${row('X-ray', snap.xray != null ? QW.xrayClass(snap.xray) + (snap.xmax ? ` (24 h max ${QW.xrayClass(snap.xmax)})` : '') : null)}
        ${row('Solar input', snap.solarWhy?.length ? snap.solarWhy.join(', ') : 'normal')}${row('Geomagnetic storm', snap.storm ? 'yes' : 'no')}
        ${row('Quakes in 3 days', snap.q3 != null ? `${snap.q3} (≈${snap.expected3.toFixed(1)} usual)` : null)}</table>
        <p class="small">${snap.reason || ''}</p>`;
    } else if (rebuilt) {
      html += `<p class="small">This warning was issued before snapshots were recorded. The charts below are rebuilt from this device's own history for that period, so the exact scores at the trigger aren't available.</p>`;
    } else {
      html += `<p class="small">No snapshot is available: this warning was issued before snapshots were recorded, and this device has no history for that period.</p>`;
    }
    if (snap) {
      const au = snap.audio;
      html += `<h3>Earth signal at trigger</h3>` + (au?.url
        ? `<audio controls preload="metadata" src="${au.url}"></audio>
           <p class="small">${au.sec || 30} s recorded by the cloud collector when the warning fired${au.maxDb != null ? ` · loudest point ${au.maxDb.toFixed(0)} dB` : ''}.${
             au.maxDb != null && au.maxDb <= -80 ? ' <b>The station was sending silence at that moment</b>, so there is nothing to hear.' : ''}</p>`
        : `<p class="small">${au?.error ? `The cloud collector tried to record the stream but couldn't (${au.error}).` : 'No recording: snippets are captured by the cloud collector for warnings from now on.'}</p>`);
    }
    const C = { tell: 'Telluric currents', iono: 'Ionosphere TEC', mag: 'Magnetometer', ulf: 'ULF polarization', sun: 'Sun', space: 'Space weather', idx: 'Precursor index' };
    if (snap) html += `<h3>Charts, 48 h before trigger</h3>` + Object.entries(C).map(([c, n]) => `<h4>${n}</h4><div class="spec none" id="b-x-${c}"></div><div class="chart" id="x-${c}"></div>`).join('');
    if (gen !== snapGen) return;
    $('#snap-body').innerHTML = html;
    if (f) await drawForecastMap(f).catch(err => console.warn('Map failed:', err));
    if (!snap) return;
    const S = snap.series, k = snap.k, b = { ...(snap.bands || {}) };
    for (const key of ['tell.E', 'ulf']) if (b[key]) b[key] = { ...b[key], lo: Math.max(0, b[key].lo) }; // these can't go below zero
    const d = key => async () => S[key] || [];
    const o = { from: snap.t - 2 * QW.DAY, to: snap.t + 5 * QW.MIN, mark: snap.t, height: 180, sync: 'snap' };
    // Status badges as of the trigger, same rules as the live charts.
    bandBadge('x-tell', S['tell.E'] || [], b['tell.E'], 'at trigger'); bandBadge('x-iono', S['iono.dTEC'] || [], b['iono.dTEC'], 'at trigger'); bandBadge('x-ulf', S.ulf || [], b.ulf, 'at trigger');
    const kp = snap.kp ?? last(S['sw.Kp'] || [])?.[1], x = snap.xray ?? last(S['sun.Xray'] || [])?.[1], ix = snap.index ?? last(S.idx || [])?.[1];
    const storm = snap.storm ?? ((kp ?? 0) >= 5 || (snap.dst ?? 0) <= -50);
    badge('x-mag', S['geo.H']?.length ? (storm ? 'bad' : 'ok') : 'none', S['geo.H']?.length ? (storm ? 'STORM' : 'CALM') : 'NO DATA', S['geo.H']?.length ? 'at trigger' : '');
    badge('x-sun', x == null ? 'none' : x >= 1e-5 ? 'bad' : x >= 1e-6 ? 'watch' : 'ok', x == null ? 'NO DATA' : x >= 1e-5 ? 'STRONG FLARE' : x >= 1e-6 ? 'MINOR FLARE' : 'QUIET', x == null ? '' : `X-ray ${QW.xrayClass(x)} at trigger`);
    badge('x-space', kp == null ? 'none' : kp >= 5 ? 'bad' : kp >= 4 ? 'watch' : 'ok', kp == null ? 'NO DATA' : kp >= 5 ? 'STORM' : kp >= 4 ? 'UNSETTLED' : 'CALM', kp == null ? '' : `Kp ${kp.toFixed(1)} at trigger`);
    badge('x-idx', ix == null ? 'none' : ix >= k ? 'bad' : ix >= k * 0.66 ? 'watch' : 'ok', ix == null ? 'NO DATA' : ix >= k ? 'ELEVATED' : ix >= k * 0.66 ? 'WATCH' : 'NORMAL', ix == null ? '' : `${ix.toFixed(2)} at trigger · elevated at ${k}`);
    quakes = await QW.getQuakes();
    // One chart per frame, so the panel stays scrollable while they draw.
    for (const job of [
      () => plot('x-tell', [
        { data: d('tell.E'), label: '|E| mV/km', color: '--s1', points: true, band: b['tell.E'] },
        { data: d('tell.Ex'), label: 'Ex', color: '--s2' }, { data: d('tell.Ey'), label: 'Ey', color: '--s3' }], o),
      () => plot('x-iono', [
        { data: d('iono.TEC'), label: 'TEC (TECU)', color: '--s2', axis: 'TECU', points: true },
        { data: d('iono.dTEC'), label: 'Anomaly (TECU)', color: '--s1', scale: 'd', axis: 'Δ TECU', points: true, band: b['iono.dTEC'] }], o),
      () => plot('x-mag', [
        { data: d('geo.H'), label: 'H (nT)', color: '--s2', axis: 'H nT', dp: 1 },
        { data: d('geo.Z'), label: 'Z (nT)', color: '--s3', scale: 'z', axis: 'Z nT', dp: 1 }], o),
      () => plot('x-ulf', [{ data: d('ulf'), label: 'Z/H ratio', color: '--s4', dp: 3, band: b.ulf }], o),
      () => plot('x-sun', [
        { data: d('sun.Xray'), label: 'X-ray', color: '--s1', scale: 'xr', log: true, axis: 'W/m²', fmt: QW.xrayClass, fmtAxis: v => QW.xrayClass(v),
          limits: [{ v: 1e-6, label: 'minor flare (C)', level: 'watch' }, { v: 1e-5, label: 'strong flare (M)' }] },
        { data: d('sun.F107'), label: 'F10.7 sfu', color: '--s2', scale: 'f', axis: 'sfu', dp: 0, points: true }], o),
      () => plot('x-space', [
        { data: d('sw.Kp'), label: 'Kp', color: '--s4', step: true, range: [0, 9], axis: 'Kp', dp: 2, limits: [{ v: 4, label: 'unsettled', level: 'watch' }, { v: 5, label: 'storm' }] },
        { label: 'Wind mi/s', color: '--s1', scale: 'v', axis: 'mi/s', dp: 0,
          data: async () => (S['sw.speed'] || []).map(([t, v]) => [t, v == null ? v : v / QW.KM_PER_MI]) }], o),
      () => plot('x-idx', [{ data: d('idx'), label: 'Index', color: '--s1', points: true,
        limits: [{ v: k, label: 'elevated: forecast opens' }, { v: +(k * 0.66).toFixed(2), label: 'watch', level: 'watch' }] }], o),
    ]) {
      await frame();
      if (gen !== snapGen) return; // closed or replaced meanwhile
      await job();
    }
  }

  // ---------- Settings & history ----------
  async function renderSettings() {
    const st = await QW.settings();
    $('#s-notify').checked = st.notify && 'Notification' in self && Notification.permission === 'granted';
    $('#notify-help').textContent = notifyHelp();
    $('#diag').textContent = [
      'Build ' + BUILD,
      isIOS ? 'iOS ' + (iosVer.join('.') || '?') : navigator.platform,
      'Home Screen app: ' + (standalone ? 'yes' : 'no'),
      'Notifications API: ' + ('Notification' in self ? 'yes' : 'no'),
      'permission: ' + ('Notification' in self ? Notification.permission : 'n/a'),
      'service worker: ' + (swReg?.active ? 'active' : swReg?.installing || swReg?.waiting ? 'installing' : 'none' + (swError ? ` (${swError})` : '')),
    ].join(' · ');
    $('#s-radius').value = QW.mi(st.radiusKm); $('#s-minmag').value = st.minMag;
    $('#s-thresh').value = st.anomalyThreshold; $('#s-station').value = st.magStation;
    $('#s-auto').checked = st.autoTune;
    $('#s-thresh').disabled = $('#s-fdays').disabled = st.autoTune;
    $('#cal-status').textContent = calText(st, await QW.getMeta('calibration'));
    $('#s-fdays').value = st.forecastDays; $('#s-fmag').value = st.forecastMag; $('#s-stream').value = st.streamUrl;
    const rows = await QW.allSamples();
    const first = rows.reduce((m, r) => Math.min(m, r.t), Infinity);
    $('#db-stats').textContent = rows.length
      ? `${rows.length.toLocaleString()} samples logged since ${fmtT(first)}.` : 'No history yet.';
    $('#bg-status').textContent = await bgStatus();
  }
  function calText(st, cal) {
    const how = 'Once a day the cloud collector replays its stored index history against real USGS quakes and picks the threshold, window and storm handling that beat luck by the widest margin. It also retrains a logistic-regression model on the hourly signal log and only lets it issue forecasts once it beats the base rate on data it never trained on. Radius and magnitude stay fixed, because widening them would only make hits easier by chance.';
    if (!st.autoTune) return 'Off: the threshold and window below are your own. ' + how;
    const when = cal ? ` Last check ${ago(cal.t)}.` : '';
    const state = !cal ? 'Waiting for the first calibration from the cloud collector.'
      : cal.status === 'tuned' ? `Tuned: ${cal.note}`
      : cal.status === 'chance' ? `Using defaults: ${cal.note}`
      : `Still learning: ${cal.note}`;
    const model = cal?.model ? ` Model: ${cal.model.note}` : '';
    return `${state}${model}${when} ${how}`;
  }
  async function saveSetting(k, v) { const s = await QW.getMeta('settings', {}); s[k] = v; await QW.setMeta('settings', s); }
  $('#s-radius').onchange = e => saveSetting('radiusKm', +e.target.value * QW.KM_PER_MI).then(() => refresh());
  $('#s-minmag').onchange = e => saveSetting('minMag', +e.target.value);
  $('#s-fdays').onchange = e => saveSetting('forecastDays', +e.target.value);
  $('#s-fmag').onchange = e => saveSetting('forecastMag', +e.target.value);
  $('#s-stream').onchange = e => {
    const v = e.target.value.trim() || QW.DEFAULTS.streamUrl;
    e.target.value = v;
    saveSetting('streamUrl', v).then(() => saveSetting('streamPicked', true)).then(renderForecast);
  };
  $('#s-auto').onchange = e => saveSetting('autoTune', e.target.checked).then(renderSettings).then(() => renderStatus());
  $('#s-thresh').onchange = e => saveSetting('anomalyThreshold', +e.target.value).then(() => renderStatus());
  $('#s-station').onchange = e => saveSetting('magStation', e.target.value).then(() => QW.setMeta('geo.last', 0)).then(() => refresh());
  const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const iosVer = (navigator.userAgent.match(/OS (\d+)_(\d+)/) || []).slice(1).map(Number);
  function notifyHelp() {
    if (!('Notification' in self)) {
      if (isIOS && iosVer.length && (iosVer[0] < 16 || (iosVer[0] === 16 && iosVer[1] < 4)))
        return `This iPhone runs iOS ${iosVer.join('.')}, and web-app notifications need iOS 16.4 or newer. Update iOS, or rely on the ntfy alerts.`;
      if (isIOS && !standalone)
        return 'This copy is running inside Safari, not as a Home Screen web app. Delete the Home Screen icon. In Safari, tap Share → Add to Home Screen, and make sure "Open as Web App" is ON. Then open it from the new icon.';
      return 'This browser does not expose notifications to this page.';
    }
    if (isIOS && !('serviceWorker' in navigator))
      return 'iOS has disabled service workers on this iPhone, and web-app notifications can\'t work without them. Usual causes: Screen Time → Content & Privacy Restrictions → App Store, Media, Web & Games → Web Content set to "Limit Adult Websites"; Lockdown Mode; or the Service Workers feature flag in Safari → Advanced. Background alerts still arrive through ntfy.';
    if (Notification.permission === 'denied')
      return isIOS ? 'Notifications are blocked. On iPhone open Settings → Notifications → Quake Watch → Allow Notifications. If it isn\'t listed, delete the app from the Home Screen, add it again, and tap the switch here.'
        : 'Notifications are blocked for this site. Allow them in the browser\'s site settings, then try again.';
    return '';
  }
  // iOS only shows the permission prompt when requestPermission() runs directly inside a tap,
  // so ask first thing in the click handler, before any other await.
  $('#s-notify').onclick = async e => {
    const on = e.target.checked;
    if (on) {
      let p = 'Notification' in self ? Notification.permission : 'unsupported';
      if (p === 'default') p = await Notification.requestPermission();
      if (p !== 'granted') {
        e.target.checked = false;
        const help = notifyHelp() || 'Permission was not granted. Tap the switch again and choose Allow.';
        $('#notify-help').textContent = help; toast(help);
        await saveSetting('notify', false);
        return;
      }
      $('#notify-help').textContent = '';
      await registerPeriodic();
    }
    await saveSetting('notify', on);
    $('#bg-status').textContent = await bgStatus();
  };
  $('#test-notify').onclick = async () => {
    if (!('Notification' in self) || Notification.permission !== 'granted') { toast(notifyHelp() || 'Turn notifications on first.'); return; }
    const reg = swReg || await navigator.serviceWorker?.ready;
    const a = { title: 'Quake Watch test', body: 'Notifications are working.', kind: 'test' };
    if (reg) await reg.showNotification(a.title, { body: a.body, icon: 'icons/icon-192.png', tag: 'test' });
    else new Notification(a.title, { body: a.body });
  };

  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  const stamp = () => new Date().toISOString().slice(0, 16).replace(':', '');
  $('#export-csv').onclick = async () => {
    const rows = await QW.allSamples();
    const csv = 'series,time_utc,value\n' + rows.map(r => `${r.s},${new Date(r.t).toISOString()},${r.v}`).join('\n');
    download(`quake-watch-${stamp()}.csv`, csv, 'text/csv');
  };
  $('#export-json').onclick = async () => {
    const backup = { app: 'quake-watch', v: 2, samples: await QW.allSamples(), quakes: await QW.getQuakes(), alerts: await QW.getAlerts(), forecasts: await QW.getForecasts() };
    download(`quake-watch-backup-${stamp()}.json`, JSON.stringify(backup), 'application/json');
  };
  $('#import').onchange = async e => {
    try {
      const b = JSON.parse(await e.target.files[0].text());
      if (b.app !== 'quake-watch') throw new Error('Not a Quake Watch backup');
      const by = {};
      for (const r of b.samples) (by[r.s] = by[r.s] || []).push([r.t, r.v]);
      for (const [s, pts] of Object.entries(by)) await QW.putSamples(s, pts);
      await QW.putQuakes(b.quakes || []);
      for (const a of b.alerts || []) { delete a.id; await QW.addAlert(a); }
      for (const f of b.forecasts || []) { delete f.id; await QW.addForecast(f); }
      toast(`Imported ${b.samples.length.toLocaleString()} samples.`);
      renderSettings(); renderCharts();
    } catch (err) { toast('Import failed: ' + err.message); }
    e.target.value = '';
  };
  $('#clear').onclick = async () => {
    const b = $('#clear');
    if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'Tap again to erase everything'; setTimeout(() => { b.dataset.armed = ''; b.textContent = 'Clear all history'; }, 4000); return; }
    await QW.clearAll();
    b.dataset.armed = ''; b.textContent = 'Clear all history';
    toast('History cleared.'); renderSettings(); renderCharts(); renderStatus();
  };
  $('#backfill').onclick = async () => {
    const b = $('#backfill'); b.disabled = true;
    try {
      await QW.backfill((i, n) => $('#backfill-status').textContent = `Backfilling ${i}/${n} files…`);
      $('#backfill-status').textContent = 'Backfill complete.';
      renderCharts(); renderStatus();
    } catch (err) { $('#backfill-status').textContent = 'Backfill failed: ' + err.message; }
    b.disabled = false;
  };

  // ---------- Service worker, background sync, notifications ----------
  let swReg = null, swError = '';
  async function registerPeriodic() {
    if (!swReg || !('periodicSync' in swReg)) return false;
    try {
      const p = await navigator.permissions.query({ name: 'periodic-background-sync' });
      if (p.state !== 'granted') return false;
      await swReg.periodicSync.register('collect', { minInterval: 30 * QW.MIN });
      return true;
    } catch { return false; }
  }
  async function bgStatus() {
    if (!swReg) return 'Service worker unavailable — open over HTTPS or localhost.';
    if ('periodicSync' in swReg) {
      const tags = await swReg.periodicSync.getTags().catch(() => []);
      if (tags.includes('collect')) return 'Background checks enabled (the browser picks the cadence, typically every few hours).';
      return 'Install the app to your home screen to enable background checks.';
    }
    if (isIOS) return 'iPhone only checks while the app is open. iOS gives Home Screen apps no background time, so alerts appear only while the app is open or was used recently.';
    return 'This browser only collects while the app is open. Keep it open (or in a tab) for continuous logging.';
  }
  // Only newly issued forecasts notify. Quakes, index changes and hit/miss results go to the Events log only.
  async function notify(fresh) {
    const st = await QW.settings();
    if (!st.notify || !('Notification' in self) || Notification.permission !== 'granted') return;
    for (const f of fresh) {
      const title = `Forecast: M${f.mag}+ within ${QW.mi(f.radiusKm)} miles`, body = `${f.trigger}: ${f.detail || ''}`;
      if (swReg) await swReg.showNotification(title, { body, icon: 'icons/icon-192.png', tag: f.cid, data: { url: './' } });
      else new Notification(title, { body });
    }
  }

  // ---------- Main loop ----------
  async function refresh() {
    if (busy) return; busy = true;
    $('#refresh').classList.add('spin');
    try {
      if (Date.now() - (await QW.getMeta('calSync', 0)) > QW.HOUR) {
        await QW.syncCalibration().catch(() => null); await QW.setMeta('calSync', Date.now());
      }
      // A week of history from the cloud, so the charts are full even if the app was closed for days.
      if (Date.now() - (await QW.getMeta('histSync', 0)) > 30 * QW.MIN) {
        const h = await QW.syncHistory().catch(err => (console.warn('History sync failed:', err.message), null));
        if (h) { await QW.setMeta('histSync', Date.now()); if ($('#view-dash').classList.contains('active')) await renderCharts(); }
      }
      // Before collecting, so an open cloud forecast keeps the phone from issuing a duplicate.
      const feed = await QW.syncFeed().catch(err => (console.warn('Feed sync failed:', err.message), null));
      const r = await QW.collect({ phone: true });
      if (r.errors.length) toast('Some sources failed: ' + r.errors.map(e => e.split(':')[0]).join(', '));
      const fresh = feed?.fresh || [];
      for (const f of fresh) toast(`New forecast: M${f.mag}+ within ${QW.mi(f.radiusKm)} miles · ${f.trigger}`);
      await notify(fresh);
      await renderStatus(r.analysis); await renderForecast();
      if ($('#view-dash').classList.contains('active')) await renderCharts();
      if ($('#view-events').classList.contains('active')) await renderEvents();
    } catch (err) { console.error(err); toast('Update failed: ' + err.message); }
    $('#refresh').classList.remove('spin'); busy = false;
  }
  $('#refresh').onclick = refresh;

  (async function init() {
    if ('serviceWorker' in navigator) {
      try {
        swReg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
        // A new deploy installs a new worker; reload once so the page runs the new code too.
        const hadController = !!navigator.serviceWorker.controller;
        let reloaded = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (hadController && !reloaded) { reloaded = true; location.reload(); }
        });
        await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(r, 8000))]);
        await registerPeriodic();
      } catch (err) { swError = (err && (err.name + ': ' + err.message)) || String(err); console.warn('SW registration failed', err); }
    } else swError = 'navigator.serviceWorker missing';
    await renderStatus(); await renderForecast(); await renderCharts();
    await refresh();
    setInterval(refresh, POLL_MS);
    document.addEventListener('visibilitychange', async () => {
      if (document.visibilityState === 'visible') swReg?.update().catch(() => {});
      if (document.visibilityState === 'visible' && Date.now() - await QW.getMeta('lastCollect', 0) > POLL_MS) refresh();
    });
  })();
})();
