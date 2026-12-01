'use strict';
// Bandwidth Monitor: a show/hide window on the Network Map with upload and download dials and a bar for every place we can read traffic from.
(function () {
  const btn = document.getElementById('mapBwBtn');
  const panel = document.getElementById('bwPanel');
  if (!btn || !panel || !window.netApi || !window.netApi.bandwidth) return;

  const SCALES = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2500, 5000, 10000, 25000];
  const KEEP = { open: false, scale: 'auto', pin: '' };
  try { Object.assign(KEEP, JSON.parse(localStorage.getItem('hubBw') || '{}')); } catch (e) { /* no saved choice */ }
  const keep = () => { try { localStorage.setItem('hubBw', JSON.stringify(KEEP)); } catch (e) { /* private window */ } };

  const INTERNET_PORT = /(^|[^a-z])(wan|internet|ppp|pppoe|dsl|uplink)([^a-z]|$)/i;     // how routers usually name the port that faces the modem
  let mainIp = '';
  const prev = new Map();           // source key -> { rx, tx, t, bits }
  const rates = new Map();          // source key -> { name, group, up, down, speed, note, t }
  let timer = null, open = false, busy = false, lastSample = null, autoMax = 1, dialUp = 0, dialDown = 0, errors = [];

  const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt !== undefined) e.textContent = txt; return e; };
  const svgNS = 'http://www.w3.org/2000/svg';
  const sv = (tag, attrs) => { const e = document.createElementNS(svgNS, tag); Object.keys(attrs || {}).forEach((k) => e.setAttribute(k, attrs[k])); return e; };
  function fmt(m) {
    if (!Number.isFinite(m) || m < 0) return '0';
    if (m >= 1000) return (m / 1000).toFixed(m >= 10000 ? 1 : 2).replace(/\.?0+$/, '') + ' Gbps';
    if (m >= 100) return Math.round(m) + ' Mbps';
    if (m >= 1) return Number(m.toFixed(1)) + ' Mbps';
    if (m >= 0.001) return Math.round(m * 1000) + ' kbps';
    return '0 Mbps';
  }
  const stepFor = (v) => SCALES.find((s) => s >= v) || SCALES[SCALES.length - 1];

  // ---------- turning running totals into speeds ----------
  function feed(key, meta, rx, tx, t, bits) {
    const p = prev.get(key);
    prev.set(key, { rx: rx, tx: tx, t: t, bits: bits || 64 });
    if (!p || t <= p.t) return;
    const wrap = Math.pow(2, p.bits);
    const d = (a, b) => (a >= b ? a - b : (b < wrap && b > wrap * 0.5 ? a + wrap - b : NaN));      // counter that went round, or one that was reset
    const dr = d(rx, p.rx), dt = d(tx, p.tx);
    if (!Number.isFinite(dr) || !Number.isFinite(dt)) return;
    const secs = (t - p.t) / 1000;
    const down = dr * 8 / secs / 1e6, up = dt * 8 / secs / 1e6;
    const old = rates.get(key);
    const mix = (n, o) => (o === undefined ? n : o * 0.4 + n * 0.6);
    rates.set(key, Object.assign({}, meta, { down: mix(down, old && old.down), up: mix(up, old && old.up), t: t }));
  }
  function ingest(r) {
    lastSample = r;
    errors = [];
    try { mainIp = window.hubNetmap && window.hubNetmap.routerIp ? window.hubNetmap.routerIp() : ''; } catch (e) { mainIp = ''; }
    if (r.local) {
      feed('local|all', { name: 'This computer', group: 'This computer', note: 'all network cards', kind: 'local' }, r.local.rx, r.local.tx, r.at, 64);
      if (r.local.ports.length > 1) r.local.ports.forEach((p) => feed('local|' + p.name, { name: p.name, group: 'This computer', kind: 'local' }, p.rx, p.tx, r.at, 64));
    }
    (r.gear || []).forEach((g) => {
      if (!g.ok) { errors.push((g.name || g.host) + ': ' + (g.error || 'no answer')); return; }
      const t = r.gearAt || r.at;
      // the main router is the machine that brings the internet in: the one in the middle of the map
      const main = !!mainIp && g.host === mainIp;
      const grp = (main ? 'Main router \u00b7 ' : '') + (g.name || g.host);
      const ord = main ? 0 : 1;
      if (g.wan) {      // routers that report their internet / wired / Wi-Fi totals directly
        feed(g.id + '|wan', { name: 'Internet', group: grp, ord: ord, kind: 'wan', main: main }, g.wan.rx, g.wan.tx, t, g.wan.bits);
        if (g.wired) feed(g.id + '|wired', { name: 'Wired devices', group: grp, ord: ord, kind: 'lan' }, g.wired.rx, g.wired.tx, t, g.wired.bits);
        (g.wireless || []).forEach((w, i) => feed(g.id + '|wifi' + i, { name: 'Wi-Fi' + (g.wireless.length > 1 ? ' band ' + (i + 1) : ''), group: grp, ord: ord, kind: 'lan' }, w.rx, w.tx, t, w.bits));
      } else {          // routers and switches that report each port
        (g.ports || []).forEach((p) => {
          const isNet = main && INTERNET_PORT.test(p.name);
          feed(g.id + '|' + p.name, { name: isNet ? p.name + ' (internet)' : p.name, group: grp, ord: ord, kind: isNet ? 'wan' : 'port', main: main, speed: p.speed }, p.rx, p.tx, t, p.bits);
        });
      }
    });
    // forget sources that have gone
    const now = r.at;
    rates.forEach((v, k) => { if (now - v.t > 60000) { rates.delete(k); prev.delete(k); } });
  }

  // ---------- which reading drives the dials ----------
  function dialSource() {
    if (KEEP.pin && rates.has(KEEP.pin)) return { key: KEEP.pin, why: 'chosen by you' };
    let any = null;
    for (const [k, v] of rates) { if (v.kind === 'wan' && v.main) return { key: k, why: 'the main router’s internet connection' }; if (v.kind === 'wan' && !any) any = k; }
    if (any) return { key: any, why: 'a router’s internet connection' };
    if (rates.has('local|all')) return { key: 'local|all', why: 'this computer only (add your router under Router & switch links for the whole network)' };
    return null;
  }

  // ---------- drawing ----------
  const gauges = {};
  function makeGauge(title) {
    const box = el('div', 'bw-gauge');
    box.appendChild(el('div', 'bw-gtitle', title));
    const s = sv('svg', { viewBox: '0 0 200 124', class: 'bw-svg', role: 'img', 'aria-label': title });
    const cols = ['#22d3ee', '#2dd4bf', '#4ade80', '#a3e635', '#facc15', '#fb923c', '#ef4444'];
    const R = 78, cx = 100, cy = 100, segs = cols.length;
    for (let i = 0; i < segs; i++) {
      const a0 = Math.PI * (1 - i / segs), a1 = Math.PI * (1 - (i + 1) / segs);
      const p = (a, r) => (cx + r * Math.cos(a)).toFixed(2) + ' ' + (cy - r * Math.sin(a)).toFixed(2);
      s.appendChild(sv('path', { d: 'M ' + p(a0, R) + ' A ' + R + ' ' + R + ' 0 0 1 ' + p(a1, R), stroke: cols[i], 'stroke-width': 9, fill: 'none', opacity: 0.9 }));
    }
    const ticks = sv('g', {}); s.appendChild(ticks);
    for (let i = 0; i <= 10; i++) {
      const a = Math.PI * (1 - i / 10), r0 = R - 8, r1 = R - (i % 5 === 0 ? 15 : 12);
      ticks.appendChild(sv('line', { x1: cx + r0 * Math.cos(a), y1: cy - r0 * Math.sin(a), x2: cx + r1 * Math.cos(a), y2: cy - r1 * Math.sin(a), class: 'bw-tickline', 'stroke-width': i % 5 === 0 ? 1.6 : 1 }));
    }
    const l0 = sv('text', { x: 24, y: 118, class: 'bw-tick' }); l0.textContent = '0'; s.appendChild(l0);
    const l1 = sv('text', { x: 176, y: 118, class: 'bw-tick', 'text-anchor': 'end' }); s.appendChild(l1);
    const needle = sv('g', { class: 'bw-needle' });
    needle.appendChild(sv('polygon', { points: '97,100 100,32 103,100', class: 'bw-needlepoly' }));
    s.appendChild(needle);
    s.appendChild(sv('circle', { cx: 100, cy: 100, r: 6, class: 'bw-hub', 'stroke-width': 2 }));
    box.appendChild(s);
    const val = el('div', 'bw-gval', '0'); box.appendChild(val);
    return { box: box, needle: needle, max: l1, val: val };
  }
  function setGauge(g, v, max) {
    const frac = Math.max(0, Math.min(1, v / max));
    g.needle.style.transform = 'rotate(' + (-90 + frac * 180).toFixed(1) + 'deg)';
    g.max.textContent = fmt(max).replace(' Mbps', '');
    g.val.textContent = fmt(v);
  }

  function build() {
    panel.textContent = '';
    const head = el('div', 'bw-head');
    const tt = el('div', 'bw-title'); tt.appendChild(el('h3', null, 'Bandwidth Monitor')); tt.appendChild(el('span', 'bw-live', 'live')); head.appendChild(tt);
    const tools = el('div', 'bw-tools');
    const lab = el('label', null, 'Scale '); const sel = el('select'); sel.id = 'bwScale';
    [['auto', 'Auto']].concat(SCALES.filter((x) => [10, 100, 1000, 10000].includes(x)).map((x) => [String(x), fmt(x)])).forEach((o) => { const op = el('option', null, o[1]); op.value = o[0]; sel.appendChild(op); });
    sel.value = KEEP.scale; sel.addEventListener('change', () => { KEEP.scale = sel.value; keep(); draw(); });
    lab.appendChild(sel); tools.appendChild(lab);
    const x = el('button', 'bw-x', '×'); x.type = 'button'; x.title = 'Hide'; x.setAttribute('aria-label', 'Hide the Bandwidth Monitor'); x.addEventListener('click', () => setOpen(false)); tools.appendChild(x);
    head.appendChild(tools); panel.appendChild(head);
    const gw = el('div', 'bw-gauges');
    gauges.up = makeGauge('Upload'); gauges.down = makeGauge('Download');
    gw.appendChild(gauges.up.box); gw.appendChild(gauges.down.box); panel.appendChild(gw);
    panel.appendChild(el('div', 'bw-source')).id = 'bwSource';
    const rows = el('div', 'bw-rows'); rows.id = 'bwRows'; panel.appendChild(rows);
    const foot = el('div', 'bw-foot'); foot.id = 'bwFoot'; panel.appendChild(foot);
  }

  function draw() {
    if (!gauges.up) return;
    const src = dialSource();
    const cur = src ? rates.get(src.key) : null;
    let max;
    if (KEEP.scale !== 'auto' && Number(KEEP.scale) > 0) max = Number(KEEP.scale);
    else {
      const need = cur ? Math.max(cur.up, cur.down) * 1.15 : 0;
      const want = stepFor(Math.max(need, 1));
      if (want > autoMax) autoMax = want; else if (want < autoMax && need < autoMax * 0.35) autoMax = want;      // grows at once, shrinks only when well below
      max = autoMax;
    }
    dialUp = cur ? cur.up : 0; dialDown = cur ? cur.down : 0;
    setGauge(gauges.up, dialUp, max); setGauge(gauges.down, dialDown, max);
    const sEl = document.getElementById('bwSource');
    sEl.textContent = cur ? 'Dials show: ' + cur.group + ' → ' + cur.name + ' (' + src.why + ')' : 'Waiting for the first reading...';
    // rows, grouped
    const box = document.getElementById('bwRows'); box.textContent = '';
    const groups = new Map();
    rates.forEach((v, k) => { if (!groups.has(v.group)) groups.set(v.group, []); groups.get(v.group).push([k, v]); });
    const ordOf = (g) => (g === 'This computer' ? 9 : groups.get(g)[0][1].ord === 0 ? 0 : 1);
    const order = Array.from(groups.keys()).sort((a, b) => ordOf(a) - ordOf(b) || a.localeCompare(b));
    order.forEach((gname) => {
      const items = groups.get(gname).sort((a, b) => (b[1].up + b[1].down) - (a[1].up + a[1].down));
      const sec = el('div', 'bw-group'); sec.appendChild(el('div', 'bw-gname', gname));
      const showAll = expanded.has(gname);
      const shown = showAll ? items : items.slice(0, 8);
      shown.forEach(([k, v]) => {
        const row = el('div', 'bw-row' + (src && src.key === k ? ' pinned' : '')); row.dataset.key = k;
        const nm = el('div', 'bw-name', v.name + (v.note ? ' · ' + v.note : '')); nm.title = v.name;
        row.appendChild(nm);
        const bars = el('div', 'bw-bars');
        [['up', '▲', v.up], ['down', '▼', v.down]].forEach(([cls, ar, val]) => {
          const line = el('div', 'bw-line');
          const track = el('div', 'bw-track'); const fill = el('div', 'bw-fill ' + cls);
          const cap = v.speed && v.speed > 0 ? Math.max(v.speed, 1) : max;
          const f = Math.max(0, Math.min(1, val / cap));
          fill.style.width = (val > 0 ? Math.max(f * 100, 1.5) : 0).toFixed(1) + '%';
          track.appendChild(fill); line.appendChild(track);
          line.appendChild(el('span', 'bw-num', ar + ' ' + fmt(val)));
          bars.appendChild(line);
        });
        row.appendChild(bars);
        const pin = el('button', 'bw-pin', src && src.key === k ? '◎ on dials' : '○ dials'); pin.type = 'button'; pin.title = 'Show this one on the dials';
        pin.addEventListener('click', () => { KEEP.pin = src && src.key === k && KEEP.pin === k ? '' : k; keep(); draw(); });
        row.appendChild(pin);
        sec.appendChild(row);
      });
      if (items.length > 8) {
        const more = el('button', 'bw-more', showAll ? 'Show fewer' : 'Show all ' + items.length); more.type = 'button';
        more.addEventListener('click', () => { if (expanded.has(gname)) expanded.delete(gname); else expanded.add(gname); draw(); });
        sec.appendChild(more);
      }
      box.appendChild(sec);
    });
    const foot = document.getElementById('bwFoot'); foot.textContent = '';
    if (errors.length) errors.slice(0, 3).forEach((e) => foot.appendChild(el('div', 'bw-err', e)));
    const hasGear = lastSample && (lastSample.gear || []).some((g) => g.ok);
    const mainHere = Array.from(rates.values()).some((v) => v.main);
    const mainFound = Array.from(rates.values()).some((v) => v.main && v.kind === 'wan');
    if (hasGear && mainHere && !mainFound) foot.appendChild(el('div', 'bw-note', 'The main router’s internet port was not recognised by name. Press “dials” on the port that goes to your modem, and the dials will use it from then on.'));
    if (hasGear && !mainHere && !Array.from(rates.values()).some((v) => v.kind === 'wan')) foot.appendChild(el('div', 'bw-note', 'None of your saved routers or switches is the main router in the middle of the map, so the dials cannot show the internet connection. Add the main router under Router & switch links.'));
    if (lastSample && !hasGear && !lastSample.saved) foot.appendChild(el('div', 'bw-note', 'Only this computer is shown. To see the whole network, add your main router under Router & switch links. It needs to be one that shares its traffic numbers (SNMP, or a supported router brand).'));
    foot.appendChild(el('div', 'bw-note', 'Speeds are measured from the devices’ own traffic counters, per router, port or network card. Most routers do not report traffic per device, so none is shown for individual devices.'));
  }
  const expanded = new Set();

  async function tick() {
    if (!open || busy || !panel.offsetParent) return;
    busy = true;
    try {
      const r = await window.netApi.bandwidth();
      if (r && r.ok) ingest(r);
    } catch (e) { /* try again next time */ }
    busy = false;
    draw();
  }
  function setOpen(on) {
    open = !!on; KEEP.open = open; keep();
    panel.classList.toggle('closed', !open);
    panel.setAttribute('aria-hidden', open ? 'false' : 'true');
    btn.classList.toggle('on', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    clearInterval(timer); timer = null;
    if (open) {
      if (!gauges.up) build();
      tick(); timer = setInterval(() => { if (!document.hidden || window.hubBackground) tick(); }, 1500);
    } else { prev.clear(); rates.clear(); }
  }
  btn.addEventListener('click', () => setOpen(!open));
  panel.classList.add('closed');
  if (KEEP.open) setTimeout(() => setOpen(true), 300);
  window.hubBandwidth = { reset: () => { prev.clear(); rates.clear(); lastSample = null; errors = []; draw(); }, setOpen: setOpen, isOpen: () => open, dials: () => ({ up: dialUp, down: dialDown }), rates: () => Array.from(rates.entries()), tick: tick, _feed: feed };
})();


// Latency graphs: live ping lines for your router, the internet and any machines you add, with the best / average / worst time and lost replies.
(function () {
  const btn = document.getElementById('mapLatBtn');
  const panel = document.getElementById('latPanel');
  if (!btn || !panel || !window.netApi || !window.netApi.latency) return;
  const KEEP_N = 150, EVERY = 2000, INTERNET = '1.1.1.1';
  const KEEP = { targets: [] };
  try { const j = JSON.parse(localStorage.getItem('hubLat') || '{}'); if (Array.isArray(j.targets)) KEEP.targets = j.targets.filter((t) => t && /^\d{1,3}(\.\d{1,3}){3}$/.test(t.ip)).slice(0, 10); } catch (e) { /* none saved */ }
  const keep = () => { try { localStorage.setItem('hubLat', JSON.stringify(KEEP)); } catch (e) { /* private window */ } };
  const hist = new Map();      // address -> list of ms (null = no reply)
  let open = false, timer = null, busy = false, routerIp = '';
  const svgNS = 'http://www.w3.org/2000/svg';
  const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt !== undefined) e.textContent = txt; return e; };
  const sv = (tag, a) => { const e = document.createElementNS(svgNS, tag); Object.keys(a || {}).forEach((k) => e.setAttribute(k, a[k])); return e; };

  function targets() {
    try { routerIp = window.hubNetmap && window.hubNetmap.routerIp ? window.hubNetmap.routerIp() : ''; } catch (e) { routerIp = ''; }
    const list = [];
    if (routerIp) list.push({ ip: routerIp, name: 'Router', fixed: true });
    list.push({ ip: INTERNET, name: 'Internet (1.1.1.1)', fixed: true });
    KEEP.targets.forEach((t) => { if (!list.some((x) => x.ip === t.ip)) list.push({ ip: t.ip, name: t.name || t.ip, fixed: false }); });
    return list;
  }
  // numbers for one machine
  function stats(a) {
    const ok = a.filter((v) => v !== null), lost = a.length - ok.length;
    const avg = ok.length ? ok.reduce((s, v) => s + v, 0) / ok.length : null;
    let jit = 0; for (let i = 1; i < ok.length; i++) jit += Math.abs(ok[i] - ok[i - 1]); jit = ok.length > 1 ? jit / (ok.length - 1) : 0;
    return { n: a.length, min: ok.length ? Math.min.apply(null, ok) : null, max: ok.length ? Math.max.apply(null, ok) : null, avg: avg, jitter: jit, loss: a.length ? lost * 100 / a.length : 0 };
  }
  function verdict(st, last) {
    if (!st.n) return { cls: '', text: 'measuring...' };
    if (last === null && st.loss >= 90) return { cls: 'bad', text: 'not answering' };
    if (st.n >= 5 && (st.loss >= 10 || (st.avg !== null && st.avg > 250))) return { cls: 'bad', text: 'unstable: ' + (st.loss >= 10 ? 'replies are being lost' : 'very slow') };
    if (st.n >= 5 && (st.loss >= 2 || (st.avg !== null && st.avg > 100) || st.jitter > 40)) return { cls: 'warn', text: 'a little shaky' };
    return { cls: '', text: 'steady' };
  }
  const fmt = (v) => (v === null ? '-' : v >= 100 ? Math.round(v) + ' ms' : Number(v.toFixed(1)) + ' ms');
  function spark(a) {
    const W = 300, H = 46, svg = sv('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'lat-spark', preserveAspectRatio: 'none', role: 'img' });
    const ok = a.filter((v) => v !== null), top = Math.max(20, ok.length ? Math.max.apply(null, ok) * 1.15 : 20);
    svg.appendChild(sv('line', { x1: 0, y1: H - 0.5, x2: W, y2: H - 0.5, stroke: '#3a4352', 'stroke-width': 1 }));
    const step = W / (KEEP_N - 1), off = (KEEP_N - a.length) * step;
    let d = '';
    a.forEach((v, i) => {
      const x = off + i * step;
      if (v === null) { svg.appendChild(sv('rect', { x: Math.max(0, x - step / 2), y: 0, width: Math.max(step, 1.5), height: H, fill: 'rgba(239,68,68,0.55)' })); d += ''; return; }
      const y = H - 3 - (v / top) * (H - 8);
      d += (d && a[i - 1] !== null ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1) + ' ';
    });
    if (d) svg.appendChild(sv('path', { d: d, fill: 'none', stroke: '#4ade80', 'stroke-width': 1.6, 'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke' }));
    return svg;
  }
  // The window is built once; only the graph rows are redrawn each time, so the "Add a machine" menu never closes by itself while you choose.
  let rowsBox = null, addSel = null, addSig = '';
  function build() {
    panel.textContent = '';
    const head = el('div', 'bw-head'), ttl = el('div', 'bw-title'); ttl.appendChild(el('h3', '', 'Latency')); ttl.appendChild(el('span', 'bw-live', 'live'));
    const x = el('button', 'bw-x', '\u00d7'); x.type = 'button'; x.title = 'Close'; x.addEventListener('click', () => setOpen(false));
    head.appendChild(ttl); head.appendChild(x); panel.appendChild(head);
    panel.appendChild(el('p', 'bw-source', 'How long a ping takes, and how many replies get lost, over about the last 5 minutes. Lower is better.'));
    rowsBox = el('div', 'lat-rows'); panel.appendChild(rowsBox);
    const add = el('div', 'lat-add'); addSel = el('select'); addSel.setAttribute('aria-label', 'Add a machine'); addSig = '';
    addSel.addEventListener('change', () => {
      const o = addSel.options[addSel.selectedIndex]; if (!o || !o.value || KEEP.targets.length >= 10) return;
      KEEP.targets.push({ ip: o.value, name: o.dataset.name || o.value }); keep(); addSig = ''; tick(); draw();
    });
    add.appendChild(addSel); panel.appendChild(add);
  }
  function fillAdd() {
    let devs = []; try { devs = window.hubNetmap && window.hubNetmap.deviceIps ? window.hubNetmap.deviceIps() : []; } catch (e) { devs = []; }
    const list = devs.filter((d) => d.ip !== routerIp && !KEEP.targets.some((k) => k.ip === d.ip)).sort((p, q) => String(p.name).localeCompare(String(q.name)));
    const sig = list.map((d) => d.ip + d.name).join('|');
    if (sig === addSig || document.activeElement === addSel) return;          // nothing new, or the menu is being used right now
    addSig = sig; addSel.textContent = '';
    const first = el('option', '', 'Add a machine...'); first.value = ''; addSel.appendChild(first);
    list.forEach((d) => { const o = el('option', '', d.name + '  (' + d.ip + ')'); o.value = d.ip; o.dataset.name = d.name; addSel.appendChild(o); });
  }
  function draw() {
    if (!open) return;
    if (!rowsBox || !panel.contains(rowsBox)) build();
    const keepScroll = panel.scrollTop;
    rowsBox.textContent = '';
    targets().forEach((t) => {
      const a = hist.get(t.ip) || [], st = stats(a), last = a.length ? a[a.length - 1] : undefined, v = verdict(st, last === undefined ? 0 : last);
      const row = el('div', 'lat-row ' + v.cls); row.dataset.ip = t.ip;
      const left = el('div'); const nm = el('div', 'lat-name', t.name + (t.name !== t.ip && t.ip !== INTERNET ? '  ' + t.ip : '')); nm.title = t.name;
      left.appendChild(nm); left.appendChild(el('div', 'lat-now', last === undefined ? '...' : fmt(last))); left.appendChild(el('div', 'lat-state', v.text));
      if (!t.fixed) { const rm = el('button', 'lat-x', 'remove'); rm.type = 'button'; rm.addEventListener('click', () => { KEEP.targets = KEEP.targets.filter((k) => k.ip !== t.ip); hist.delete(t.ip); keep(); addSig = ''; draw(); }); left.appendChild(rm); }
      row.appendChild(left); row.appendChild(spark(a));
      const s = el('div', 'lat-stats');
      [['best', fmt(st.min)], ['average', fmt(st.avg)], ['worst', fmt(st.max)], ['lost', st.n ? Math.round(st.loss) + '%' : '-']].forEach((p) => s.appendChild(el('span', '', p[0] + ' ' + p[1])));
      row.appendChild(s); rowsBox.appendChild(row);
    });
    fillAdd();
    panel.scrollTop = keepScroll;
  }
  async function tick() {
    if (busy || !open) return;
    busy = true;
    try {
      const list = targets().map((t) => t.ip);
      const r = await window.netApi.latency(list);
      if (r && r.ok) {
        list.forEach((ip) => {
          const a = hist.get(ip) || []; a.push(Object.prototype.hasOwnProperty.call(r.results, ip) ? r.results[ip] : null);
          while (a.length > KEEP_N) a.shift(); hist.set(ip, a);
        });
      }
    } catch (e) { /* try again next time */ }
    busy = false; draw();
  }
  function setOpen(v) {
    open = v; panel.classList.toggle('closed', !v); panel.setAttribute('aria-hidden', v ? 'false' : 'true');
    btn.classList.toggle('on', v); btn.setAttribute('aria-expanded', v ? 'true' : 'false');
    clearInterval(timer); timer = null;
    if (v) { draw(); tick(); timer = setInterval(() => { if (!document.hidden || window.hubBackground) tick(); }, EVERY); }
  }
  btn.addEventListener('click', () => setOpen(!open));
  window.hubLatency = { open: () => setOpen(true), history: (ip) => (hist.get(ip) || []).slice() };
})();

// Packets: watch the traffic of this computer's network connection with Wireshark's command-line tool (tshark), shown as a table and a "who talks most" summary.
(function () {
  const btn = document.getElementById('mapPktBtn');
  const panel = document.getElementById('pktPanel');
  if (!btn || !panel || !window.netApi || !window.netApi.pktStatus) return;
  const KEEP_ROWS = 5000, SHOW_ROWS = 200;
  const KEEP = { iface: '', capture: '', show: '', seconds: 60 };
  try { Object.assign(KEEP, JSON.parse(localStorage.getItem('hubPkt') || '{}')); } catch (e) { /* none saved */ }
  const keep = () => { try { localStorage.setItem('hubPkt', JSON.stringify(KEEP)); } catch (e) { /* private window */ } };
  const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt !== undefined) e.textContent = txt; return e; };
  let open = false, st = null, running = false, rows = [], total = 0, tab = 'table', msg = '', paintAt = 0, paintTimer = null, ui = {};
  const talkers = new Map(), protos = new Map();      // ip -> { n, bytes }, protocol -> count

  function nameOf(ip) {
    try { const d = (window.hubNetmap && window.hubNetmap.deviceIps ? window.hubNetmap.deviceIps() : []).find((x) => x.ip === ip); if (d) return d.name; } catch (e) { /* none */ }
    return '';
  }
  function reset() { rows = []; total = 0; talkers.clear(); protos.clear(); }
  function take(list) {
    list.forEach((r) => {
      total++; rows.push(r); if (rows.length > KEEP_ROWS) rows.shift();
      protos.set(r.proto, (protos.get(r.proto) || 0) + 1);
      [r.src, r.dst].forEach((ip) => { if (!ip) return; const t = talkers.get(ip) || { n: 0, bytes: 0 }; t.n++; t.bytes += r.len; talkers.set(ip, t); });
    });
    if (talkers.size > 600) Array.from(talkers.entries()).sort((a, b) => a[1].bytes - b[1].bytes).slice(0, 200).forEach((e) => talkers.delete(e[0]));
    soon();
  }
  function soon() { if (paintTimer) return; paintTimer = setTimeout(() => { paintTimer = null; paintBody(); }, 450); }
  const bytes = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n >= 1e3 ? Math.round(n / 1e3) + ' kB' : n + ' B');

  function build() {
    panel.textContent = ''; ui = {};
    const head = el('div', 'bw-head'), ttl = el('div', 'bw-title'); ttl.appendChild(el('h3', '', 'Packets')); ui.live = el('span', 'bw-live', 'watching'); ui.live.hidden = true; ttl.appendChild(ui.live);
    const x = el('button', 'bw-x', '×'); x.type = 'button'; x.title = 'Close'; x.addEventListener('click', () => setOpen(false));
    head.appendChild(ttl); head.appendChild(x); panel.appendChild(head);
    ui.state = el('div', 'pkt-note'); panel.appendChild(ui.state);
    ui.ctl = el('div', 'pkt-ctl'); panel.appendChild(ui.ctl);
    ui.iface = el('select'); ui.iface.setAttribute('aria-label', 'Network connection');
    ui.cap = el('input'); ui.cap.type = 'text'; ui.cap.placeholder = 'Only capture... (e.g. host 192.168.1.20)'; ui.cap.value = KEEP.capture; ui.cap.setAttribute('aria-label', 'Capture filter');
    ui.show = el('input'); ui.show.type = 'text'; ui.show.placeholder = 'Only show... (e.g. dns or tcp.port == 443)'; ui.show.value = KEEP.show; ui.show.setAttribute('aria-label', 'Show filter');
    ui.secs = el('select'); ui.secs.setAttribute('aria-label', 'How long');
    [[30, '30 seconds'], [60, '1 minute'], [300, '5 minutes'], [600, '10 minutes']].forEach((p) => { const o = el('option', '', p[1]); o.value = String(p[0]); ui.secs.appendChild(o); });
    ui.secs.value = String(KEEP.seconds);
    ui.go = el('button', 'primary', 'Start'); ui.go.type = 'button';
    ui.copy = el('button', '', 'Copy as text'); ui.copy.type = 'button';
    [ui.iface, ui.cap, ui.show, ui.secs, ui.go, ui.copy].forEach((e) => ui.ctl.appendChild(e));
    ui.go.addEventListener('click', () => (running ? stop() : start()));
    ui.copy.addEventListener('click', () => {
      const t = rows.map((r) => [r.n, r.t.toFixed(3), r.src, r.dst, r.proto, r.len, r.info].join('\t')).join('\n');
      try { navigator.clipboard.writeText(t); setMsg('Copied ' + rows.length + ' packets.'); } catch (e) { setMsg('Could not copy.'); }
    });
    ui.tabs = el('div', 'pkt-tabs');
    [['table', 'Packets'], ['who', 'Who talks most']].forEach((p) => { const b = el('button', tab === p[0] ? 'on' : '', p[1]); b.type = 'button'; b.dataset.tab = p[0]; b.addEventListener('click', () => { tab = p[0]; Array.from(ui.tabs.children).forEach((c) => c.classList.toggle('on', c.dataset.tab === tab)); paintBody(); }); ui.tabs.appendChild(b); });
    panel.appendChild(ui.tabs);
    ui.body = el('div'); panel.appendChild(ui.body);
    panel.appendChild(el('p', 'pkt-note', 'Shows traffic this computer can see. Secure (HTTPS) pages stay scrambled, so you see who talks to whom and how much, not what is said. Only watch networks you are allowed to.'));
  }
  function setMsg(t) { msg = t; paintState(); }
  function paintState() {
    if (!ui.state) return;
    ui.live.hidden = !running;
    ui.ctl.hidden = !st || !st.found; ui.tabs.hidden = ui.ctl.hidden; ui.body.hidden = ui.ctl.hidden;
    ui.state.textContent = '';
    if (!st) { ui.state.textContent = 'Looking for Wireshark...'; return; }
    if (!st.found) {
      ui.state.appendChild(document.createTextNode('Wireshark is not installed on this computer. Dashboard Hub uses its free command-line part (tshark) to watch the network. Install Wireshark from wireshark.org (on Windows it also installs Npcap), then press: '));
      const b = el('button', '', 'Check again'); b.type = 'button'; b.addEventListener('click', refresh); ui.state.appendChild(b); return;
    }
    ui.state.textContent = (running ? 'Watching... ' + total + ' packets so far.' : (total ? 'Stopped. ' + total + ' packets seen.' : 'Ready.')) + (st.error ? ' ' + st.error : '') + (msg ? ' ' + msg : '');
    ui.go.textContent = running ? 'Stop' : 'Start';
    [ui.iface, ui.cap, ui.show, ui.secs].forEach((e) => { e.disabled = running; });
  }
  function paintBody() {
    if (!open || !ui.body) return;
    paintState();
    ui.body.textContent = '';
    if (!st || !st.found) return;
    if (tab === 'table') {
      const box = el('div', 'pkt-table'); const stick = true;
      const hr = el('div', 'pkt-r head'); ['No.', 'Time', 'From', 'To', 'Kind', 'Size', 'What'].forEach((h) => hr.appendChild(el('span', '', h))); box.appendChild(hr);
      rows.slice(-SHOW_ROWS).forEach((r) => {
        const tr = el('div', 'pkt-r'); tr.dataset.p = r.proto;
        [r.n, r.t.toFixed(2), r.src, r.dst, r.proto, r.len, r.info].forEach((v, i) => { const s = el('span', '', String(v)); if (i === 2 || i === 3) { const nm = nameOf(String(v)); if (nm) s.title = nm; } tr.appendChild(s); });
        box.appendChild(tr);
      });
      ui.body.appendChild(box); if (stick) box.scrollTop = box.scrollHeight;
    } else {
      const g = el('div', 'pkt-sum'); ['Address', 'Packets', 'Data'].forEach((h) => g.appendChild(el('div', 'h', h)));
      Array.from(talkers.entries()).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 15).forEach((e) => { const nm = nameOf(e[0]); g.appendChild(el('div', '', e[0] + (nm ? '  (' + nm + ')' : ''))); g.appendChild(el('div', '', String(e[1].n))); g.appendChild(el('div', '', bytes(e[1].bytes))); });
      ui.body.appendChild(g);
      const kinds = Array.from(protos.entries()).sort((a, b) => b[1] - a[1]).slice(0, 8).map((e) => e[0] + ' ' + e[1]).join('  ·  ');
      if (kinds) ui.body.appendChild(el('p', 'pkt-note', 'Kinds of traffic: ' + kinds));
      if (!talkers.size) ui.body.appendChild(el('p', 'pkt-note', 'Nothing yet. Press Start.'));
    }
  }
  async function refresh() {
    st = null; paintState();
    try { st = await window.netApi.pktStatus(); } catch (e) { st = { ok: false, found: false }; }
    if (!st || st.ok === false) st = { found: false };
    running = !!st.running;
    if (st.found) {
      ui.iface.textContent = '';
      (st.interfaces || []).forEach((i) => { const o = el('option', '', i.name + (i.desc ? ' (' + i.desc + ')' : '')); o.value = i.id; ui.iface.appendChild(o); });
      const pref = (st.interfaces || []).find((i) => i.id === KEEP.iface) || (st.interfaces || []).find((i) => /^(eth|en|wl|Ethernet|Wi-?Fi)/i.test(i.name)) || (st.interfaces || [])[0];
      if (pref) ui.iface.value = pref.id;
    }
    paintBody();
  }
  async function start() {
    KEEP.iface = ui.iface.value; KEEP.capture = ui.cap.value.trim(); KEEP.show = ui.show.value.trim(); KEEP.seconds = Number(ui.secs.value) || 60; keep();
    reset(); msg = ''; paintBody();
    const r = await window.netApi.pktStart({ iface: KEEP.iface, capture: KEEP.capture, show: KEEP.show, seconds: KEEP.seconds });
    if (!r || !r.ok) { msg = (r && r.error) || 'Could not start.'; running = false; } else running = true;
    paintBody();
  }
  async function stop() { try { await window.netApi.pktStop(); } catch (e) { /* already stopped */ } }
  window.netApi.onPkt((list) => take(list), (m) => {
    running = false;
    msg = m.error ? m.error : (m.reason === 'time' ? 'Time is up.' : m.reason === 'limit' ? 'Stopped at 50,000 packets.' : '');
    paintBody();
  });
  function setOpen(v) {
    open = v; panel.classList.toggle('closed', !v); panel.setAttribute('aria-hidden', v ? 'false' : 'true');
    btn.classList.toggle('on', v); btn.setAttribute('aria-expanded', v ? 'true' : 'false');
    if (v) { if (!ui.body) build(); refresh(); }
  }
  btn.addEventListener('click', () => setOpen(!open));
  window.hubPackets = { rows: () => rows.slice(), total: () => total };
})();
