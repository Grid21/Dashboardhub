'use strict';
// Gentle ways to find and name machines WITHOUT SNMP:
//   mDNS / Bonjour (phones, TVs, printers, Macs, Linux), SSDP / UPnP (smart TVs, routers, media boxes),
//   NetBIOS names (Windows machines). All three use plain UDP and only talk to addresses inside your own network.
const dgram = require('dgram');
const http = require('http');

const MDNS_ADDR = '224.0.0.251', MDNS_PORT = 5353;
const SSDP_ADDR = '239.255.255.250', SSDP_PORT = 1900;
const SERVICE_TYPES = ['_services._dns-sd._udp', '_http._tcp', '_workstation._tcp', '_device-info._tcp', '_airplay._tcp', '_raop._tcp', '_googlecast._tcp', '_ipp._tcp', '_printer._tcp', '_hap._tcp', '_smb._tcp', '_ssh._tcp', '_homekit._tcp'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (v, n) => String(v === null || v === undefined ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, n || 80);
function isPrivate(ip) {
  const p = String(ip).split('.').map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return false;
  return p[0] === 10 || p[0] === 127 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 169 && p[1] === 254);
}

// ---------- DNS packet helpers (used by mDNS and NetBIOS) ----------
function encodeName(name) {
  const parts = String(name).split('.').filter(Boolean);
  const bufs = parts.map((p) => { const b = Buffer.from(p, 'utf8'); return Buffer.concat([Buffer.from([b.length]), b]); });
  return Buffer.concat(bufs.concat([Buffer.from([0])]));
}
function buildMdnsQuery(types) {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(types.length, 4);
  const qs = types.map((t) => { const tail = Buffer.alloc(4); tail.writeUInt16BE(12, 0); tail.writeUInt16BE(0x8001, 2); return Buffer.concat([encodeName(t + '.local'), tail]); });   // 0x8001: "please answer me directly"
  return Buffer.concat([head].concat(qs));
}
// reads a (possibly compressed) name; returns { name, next } or null when the packet is damaged
function readName(buf, pos) {
  const labels = [];
  let next = -1, jumps = 0, p = pos;
  for (;;) {
    if (p >= buf.length || jumps > 20 || labels.length > 40) return null;
    const len = buf[p];
    if (len === 0) { p++; break; }
    if ((len & 0xc0) === 0xc0) {
      if (p + 1 >= buf.length) return null;
      if (next < 0) next = p + 2;
      p = ((len & 0x3f) << 8) | buf[p + 1];
      jumps++;
      continue;
    }
    if (len > 63 || p + 1 + len > buf.length) return null;
    labels.push(buf.toString('utf8', p + 1, p + 1 + len));
    p += 1 + len;
  }
  return { name: labels.join('.'), next: next >= 0 ? next : p };
}
function readRecords(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return [];
  const qd = buf.readUInt16BE(4);
  const total = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let pos = 12;
  for (let i = 0; i < qd; i++) { const n = readName(buf, pos); if (!n || n.next + 4 > buf.length) return []; pos = n.next + 4; }
  const out = [];
  for (let i = 0; i < total && i < 200; i++) {
    const n = readName(buf, pos);
    if (!n || n.next + 10 > buf.length) break;
    const type = buf.readUInt16BE(n.next);
    const rdlen = buf.readUInt16BE(n.next + 8);
    const start = n.next + 10;
    if (start + rdlen > buf.length) break;
    out.push({ name: n.name, type: type, start: start, len: rdlen });
    pos = start + rdlen;
  }
  return out;
}

// ---------- mDNS ----------
// Turns one mDNS reply into { name, model, services } (or null). from = the address the reply came from.
function parseMdns(buf, from) {
  const recs = readRecords(buf);
  if (!recs.length) return null;
  let host = '', model = '';
  const services = [];
  let instance = '';
  for (const r of recs) {
    if (r.type === 1 && r.len === 4) {                                   // A record: a name and its address
      const ip = Array.from(buf.slice(r.start, r.start + 4)).join('.');
      if (!from || ip === from) host = host || r.name;
    } else if (r.type === 12) {                                          // PTR: a service instance
      const t = readName(buf, r.start);
      if (t && t.name) { services.push(clean(r.name.replace(/\.local$/, ''), 40)); if (!instance) instance = t.name.split('._')[0]; }
    } else if (r.type === 16) {                                          // TXT: "model=..." / "md=..."
      let p = r.start;
      while (p < r.start + r.len) {
        const l = buf[p]; const s = buf.toString('utf8', p + 1, Math.min(p + 1 + l, r.start + r.len)); p += 1 + l;
        const m = /^(md|model|am|ty)=(.+)$/i.exec(s); if (m && !model) model = clean(m[2], 60);
      }
    } else if (r.type === 33 && !host) {                                 // SRV: target host name
      const t = readName(buf, r.start + 6); if (t && t.name) host = t.name;
    }
  }
  const name = clean((host || instance).replace(/\.local\.?$/i, ''), 60);
  if (!name && !model) return null;
  return { name: name, model: model, services: services.slice(0, 6) };
}

function mdnsBrowse(ms, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    const found = new Map();
    let sock;
    try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }); } catch (e) { resolve(found); return; }
    const done = () => { try { sock.close(); } catch (e) { /* closed */ } resolve(found); };
    sock.on('error', done);
    sock.on('message', (msg, rinfo) => {
      if (!isPrivate(rinfo.address) || found.size > 600) return;
      const d = parseMdns(msg, rinfo.address);
      if (!d) return;
      const old = found.get(rinfo.address);
      found.set(rinfo.address, old ? { name: old.name || d.name, model: old.model || d.model, services: old.services.concat(d.services).slice(0, 8) } : d);
    });
    sock.bind(0, opts.localAddress || undefined, () => {
      try {
        if (opts.localAddress) sock.setMulticastInterface(opts.localAddress);
        const q = buildMdnsQuery(SERVICE_TYPES);
        const send = () => sock.send(q, opts.port || MDNS_PORT, opts.target || MDNS_ADDR, () => { /* ignore send errors */ });
        send(); setTimeout(send, 700);
      } catch (e) { done(); return; }
      setTimeout(done, ms);
    });
  });
}

// ---------- SSDP / UPnP ----------
function parseSsdp(text) {
  const h = {};
  String(text).split(/\r?\n/).slice(1, 40).forEach((line) => { const i = line.indexOf(':'); if (i > 0) h[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim(); });
  return { server: clean(h.server, 100), location: clean(h.location, 200), st: clean(h.st || h.nt, 80) };
}
function parseUpnpXml(xml) {
  const pick = (tag) => { const m = new RegExp('<' + tag + '>([^<]{1,120})</' + tag + '>', 'i').exec(xml); return m ? clean(m[1], 80) : ''; };
  return { name: pick('friendlyName'), model: [pick('manufacturer'), pick('modelName')].filter(Boolean).join(' ') };
}
// A device's UPnP description (its name and model) hardly ever changes, so it is fetched once and kept for half an hour.
// Without this, every background scan would download the description of every smart TV and router again.
const upnpCache = new Map();
function fetchUpnp(location, from, ms) {
  const hit = upnpCache.get(location + '|' + from);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return Promise.resolve(hit.v);
  return fetchUpnpNow(location, from, ms).then((v) => {
    if (v) { if (upnpCache.size >= 300) upnpCache.delete(upnpCache.keys().next().value); upnpCache.set(location + '|' + from, { at: Date.now(), v: v }); }
    return v;
  });
}
function fetchUpnpNow(location, from, ms) {
  return new Promise((resolve) => {
    let u; try { u = new URL(location); } catch (e) { resolve(null); return; }
    if (u.protocol !== 'http:' || u.hostname !== from || !isPrivate(u.hostname)) { resolve(null); return; }      // only the machine that answered, only inside your network
    const req = http.get({ host: u.hostname, port: u.port || 80, path: u.pathname + u.search, timeout: ms, headers: { 'User-Agent': 'DashboardHub' } }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; if (data.length > 65536) req.destroy(); });
      res.on('end', () => resolve(parseUpnpXml(data)));
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    setTimeout(() => { try { req.destroy(); } catch (e) { /* done */ } resolve(null); }, ms + 300);
  });
}
function ssdpSearch(ms, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    const replies = new Map();
    let sock;
    try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }); } catch (e) { resolve(new Map()); return; }
    const finish = async () => {
      try { sock.close(); } catch (e) { /* closed */ }
      const out = new Map();
      const list = Array.from(replies.entries()).slice(0, 60);
      await Promise.all(list.map(async ([ip, r]) => {
        const x = r.location ? await fetchUpnp(r.location, ip, 1500) : null;
        const name = clean((x && x.name) || '', 60);
        const model = clean((x && x.model) || r.server, 80);
        if (name || model) out.set(ip, { name: name, model: model, services: [] });
      }));
      resolve(out);
    };
    sock.on('error', finish);
    sock.on('message', (msg, rinfo) => {
      if (!isPrivate(rinfo.address) || replies.size > 200) return;
      const r = parseSsdp(msg.toString('utf8', 0, Math.min(msg.length, 2048)));
      if (!replies.has(rinfo.address) || (r.location && !replies.get(rinfo.address).location)) replies.set(rinfo.address, r);
    });
    sock.bind(0, opts.localAddress || undefined, () => {
      try {
        if (opts.localAddress) sock.setMulticastInterface(opts.localAddress);
        const q = Buffer.from('M-SEARCH * HTTP/1.1\r\nHOST: ' + SSDP_ADDR + ':' + SSDP_PORT + '\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ssdp:all\r\n\r\n');
        const send = () => sock.send(q, opts.port || SSDP_PORT, opts.target || SSDP_ADDR, () => { /* ignore send errors */ });
        send(); setTimeout(send, 700);
      } catch (e) { finish(); return; }
      setTimeout(finish, ms);
    });
  });
}

// ---------- NetBIOS names (Windows) ----------
function buildNbstat() {
  const head = Buffer.alloc(12); head.writeUInt16BE(0x4442, 0); head.writeUInt16BE(1, 4);
  const q = Buffer.concat([Buffer.from([32]), Buffer.from('CK' + 'A'.repeat(30)), Buffer.from([0]), Buffer.from([0, 0x21, 0, 1])]);
  return Buffer.concat([head, q]);
}
// returns the machine's own (non-group) name, or ''
function parseNbstat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12 + 12) return '';
  if (buf.readUInt16BE(6) < 1) return '';
  const n = readName(buf, 12);
  if (!n || n.next + 11 > buf.length) return '';
  let p = n.next + 10;
  const count = buf[p]; p++;
  for (let i = 0; i < count && i < 30; i++) {
    if (p + 18 > buf.length) break;
    const nm = buf.toString('latin1', p, p + 15).replace(/[\s\u0000]+$/, '');
    const suffix = buf[p + 15];
    const flags = buf.readUInt16BE(p + 16);
    p += 18;
    if (suffix === 0 && !(flags & 0x8000) && nm) return clean(nm, 15);
  }
  return '';
}
function netbiosName(ip, ms, port) {
  return new Promise((resolve) => {
    if (!isPrivate(ip)) { resolve(''); return; }
    let sock;
    try { sock = dgram.createSocket('udp4'); } catch (e) { resolve(''); return; }
    const done = (v) => { try { sock.close(); } catch (e) { /* closed */ } resolve(v || ''); };
    const timer = setTimeout(() => done(''), ms || 900);
    sock.on('error', () => { clearTimeout(timer); done(''); });
    sock.on('message', (msg, rinfo) => { if (rinfo.address !== ip) return; clearTimeout(timer); done(parseNbstat(msg)); });
    sock.send(buildNbstat(), port || 137, ip, (err) => { if (err) { clearTimeout(timer); done(''); } });
  });
}

// ---------- everything together ----------
// Runs mDNS and SSDP at the same time; returns a Map: ip -> { name, model, services, via: [...] }
async function discoverNames(opts) {
  opts = opts || {};
  const ms = opts.ms || 2300;
  const none = () => Promise.resolve(new Map());
  const [m, s] = await Promise.all([
    opts.useMdns === false ? none() : mdnsBrowse(ms, opts.mdns || opts).catch(none),
    opts.useSsdp === false ? none() : ssdpSearch(ms, opts.ssdp || opts).catch(none)
  ]);
  const out = new Map();
  const add = (map, via) => map.forEach((d, ip) => {
    const o = out.get(ip) || { name: '', model: '', services: [], via: [] };
    o.name = o.name || d.name; o.model = o.model || d.model; o.services = o.services.concat(d.services).slice(0, 8); o.via.push(via);
    out.set(ip, o);
  });
  add(m, 'mDNS'); add(s, 'SSDP');
  return out;
}

// ---------- Deep probe: ask ONE machine about itself (used by "Help me identify this") ----------
// Everything here talks only to that one address inside your own network. No internet is used.
const netMod = require('net'), tlsMod = require('tls');
const PROBE_SERVICES = ['_device-info._tcp', '_airplay._tcp', '_raop._tcp', '_googlecast._tcp', '_hap._tcp', '_homekit._tcp', '_ipp._tcp', '_ipps._tcp', '_printer._tcp', '_pdl-datastream._tcp', '_http._tcp', '_https._tcp', '_smb._tcp', '_afpovertcp._tcp', '_ssh._tcp', '_workstation._tcp', '_spotify-connect._tcp', '_companion-link._tcp', '_esphomelib._tcp', '_hue._tcp', '_sonos._tcp', '_mqtt._tcp', '_matter._tcp', '_androidtvremote2._tcp', '_nvstream._tcp', '_scanner._tcp', '_uscan._tcp', '_airport._tcp', '_adisk._tcp', '_rfb._tcp', '_homeassistant._tcp', '_axis-video._tcp', '_wled._tcp', '_miio._udp', '_amzn-wplay._tcp'];

function tcpGrab(ip, port, o) {
  o = o || {};
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0), done = false, sock = null, cert = null, timer = null;
    const fin = () => { if (done) return; done = true; clearTimeout(timer); try { if (sock) sock.destroy(); } catch (e) { /* closed */ } resolve({ data: buf.toString('utf8'), cert: cert }); };
    timer = setTimeout(fin, o.ms || 2500);
    const ready = () => {
      if (o.tls) { try { const c = sock.getPeerCertificate(); if (c && c.subject) cert = { cn: clean(c.subject.CN, 80), o: clean(c.subject.O, 80), issuer: clean(c.issuer && (c.issuer.O || c.issuer.CN), 80) }; } catch (e) { /* no certificate */ } }
      if (o.send) { try { sock.write(o.send); } catch (e) { /* closed */ } }
    };
    try {
      sock = o.tls ? tlsMod.connect({ host: ip, port: port, rejectUnauthorized: false }, ready) : netMod.connect({ host: ip, port: port }, ready);
      sock.on('data', (d) => { buf = Buffer.concat([buf, d]); if (buf.length > (o.max || 60000)) fin(); else if (o.first) setTimeout(fin, 250); });
      sock.on('error', fin); sock.on('close', fin); sock.on('timeout', fin);
    } catch (e) { fin(); }
  });
}
function httpParse(raw) {
  const i = raw.indexOf('\r\n\r\n');
  const head = i >= 0 ? raw.slice(0, i) : raw, body = i >= 0 ? raw.slice(i + 4) : '';
  const m = /^HTTP\/\d(?:\.\d)? (\d+)/.exec(head);
  const hdr = {};
  head.split(/\r?\n/).slice(1, 60).forEach((l) => { const k = l.indexOf(':'); if (k > 0) hdr[l.slice(0, k).trim().toLowerCase()] = l.slice(k + 1).trim(); });
  return { status: m ? Number(m[1]) : 0, hdr: hdr, body: body };
}
async function webGet(ip, port, path, useTls) {
  const r = await tcpGrab(ip, port, { tls: useTls, send: 'GET ' + path + ' HTTP/1.0\r\nHost: ' + ip + '\r\nUser-Agent: DashboardHub\r\nAccept: */*\r\nConnection: close\r\n\r\n', ms: 2500, max: 80000 });
  const h = httpParse(r.data); h.cert = r.cert; return h;
}
function udpAsk(ip, port, packets, ms) {
  return new Promise((resolve) => {
    const got = []; let sock;
    try { sock = dgram.createSocket('udp4'); } catch (e) { resolve(got); return; }
    const done = () => { try { sock.close(); } catch (e) { /* closed */ } resolve(got); };
    sock.on('error', done);
    sock.on('message', (m, r) => { if (r.address === ip && got.length < 200) got.push(m); });
    sock.bind(0, () => { packets.forEach((pk, i) => setTimeout(() => { try { sock.send(pk, port, ip, () => { /* ignore */ }); } catch (e) { /* ignore */ } }, i * 40)); setTimeout(done, ms); });
  });
}
function txtPairs(buf, r) {
  const out = {}; let p = r.start;
  while (p < r.start + r.len) { const l = buf[p]; const t = buf.toString('utf8', p + 1, Math.min(p + 1 + l, r.start + r.len)); p += 1 + l; const k = t.indexOf('='); if (k > 0) out[t.slice(0, k).toLowerCase()] = clean(t.slice(k + 1), 100); }
  return out;
}
function mdnsDetail(bufs) {
  const types = new Set(), entries = new Map(), hosts = new Set();
  bufs.forEach((buf) => {
    readRecords(buf).forEach((r) => {
      if (r.type === 12) {
        const t = readName(buf, r.start); if (!t || !t.name) return;
        if (/^_services\._dns-sd\._udp/.test(r.name)) types.add(t.name.replace(/\.local\.?$/, ''));
        else if (!entries.has(t.name)) entries.set(t.name, { txt: {} });
      } else if (r.type === 16) {
        const e = entries.get(r.name) || { txt: {} }; Object.assign(e.txt, txtPairs(buf, r)); entries.set(r.name, e);
      } else if (r.type === 33) { const t = readName(buf, r.start + 6); if (t && t.name) hosts.add(clean(t.name.replace(/\.local\.?$/, ''), 60)); }
    });
  });
  const list = [];
  entries.forEach((e, full) => {
    const i = full.indexOf('._'); if (i < 0) return;
    list.push({ instance: clean(full.slice(0, i), 60), service: full.slice(i + 1).replace(/\.local\.?$/, ''), txt: e.txt });
  });
  return { types: Array.from(types), entries: list.slice(0, 40), hosts: Array.from(hosts).slice(0, 4) };
}
async function mdnsProbe(ip, port) {
  const chunks = (arr) => { const o = []; for (let i = 0; i < arr.length; i += 8) o.push(buildMdnsQuery(arr.slice(i, i + 8))); return o; };
  const first = await udpAsk(ip, port, chunks(['_services._dns-sd._udp'].concat(PROBE_SERVICES)), 1500);
  let d = mdnsDetail(first);
  const extra = d.types.filter((t) => PROBE_SERVICES.indexOf(t) < 0 && t !== '_services._dns-sd._udp').slice(0, 12);
  if (extra.length) { const more = await udpAsk(ip, port, chunks(extra), 1000); d = mdnsDetail(first.concat(more)); }
  return d;
}
async function ssdpProbe(ip, port) {
  const q = Buffer.from('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: ssdp:all\r\n\r\n');
  const got = await udpAsk(ip, port, [q, Buffer.from(q.toString().replace('ssdp:all', 'upnp:rootdevice'))], 1500);
  const seen = new Set(), items = [];
  got.forEach((m) => { const x = parseSsdp(m.toString('utf8')); if (x.location && !seen.has(x.location)) { seen.add(x.location); items.push(x); } });
  return items.slice(0, 3);
}
function parseUpnpFull(xml) {
  const pick = (tag) => { const m = new RegExp('<' + tag + '>([^<]{1,160})</' + tag + '>', 'i').exec(xml); return m ? clean(m[1], 100) : ''; };
  return { friendlyName: pick('friendlyName'), manufacturer: pick('manufacturer'), modelName: pick('modelName'), modelNumber: pick('modelNumber'), modelDescription: pick('modelDescription'), deviceType: (pick('deviceType').split(':').slice(-2, -1)[0]) || '', presentationURL: pick('presentationURL') };
}
// ----- SNMP (read-only, the common "public" community) -----
const berLen = (n) => (n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]));
const tlv = (t, b) => Buffer.concat([Buffer.from([t]), berLen(b.length), b]);
function berOid(str) {
  const a = str.split('.').map(Number), out = [a[0] * 40 + a[1]];
  a.slice(2).forEach((x) => { const st = [x & 127]; let v = x >> 7; while (v > 0) { st.unshift(128 | (v & 127)); v >>= 7; } out.push.apply(out, st); });
  return tlv(6, Buffer.from(out));
}
function snmpPacket(oids) {
  const vbs = Buffer.concat(oids.map((o) => tlv(0x30, Buffer.concat([berOid(o), Buffer.from([5, 0])]))));
  const pdu = tlv(0xA0, Buffer.concat([tlv(2, Buffer.from([1])), tlv(2, Buffer.from([0])), tlv(2, Buffer.from([0])), tlv(0x30, vbs)]));
  return tlv(0x30, Buffer.concat([tlv(2, Buffer.from([1])), tlv(4, Buffer.from('public')), pdu]));
}
function readTlv(buf, pos) {
  if (pos + 2 > buf.length) return null;
  const t = buf[pos]; let len = buf[pos + 1], p = pos + 2;
  if (len & 0x80) { const n = len & 0x7f; if (n < 1 || n > 2 || p + n > buf.length) return null; len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[p + i]; p += n; }
  if (p + len > buf.length) return null;
  return { t: t, start: p, end: p + len };
}
function snmpParse(buf) {
  const out = {};
  try {
    const top = readTlv(buf, 0); if (!top || top.t !== 0x30) return out;
    let x = readTlv(buf, top.start); x = readTlv(buf, x.end); const pdu = readTlv(buf, x.end);          // version, community, pdu
    if (!pdu || pdu.t !== 0xA2) return out;
    let q = readTlv(buf, pdu.start); q = readTlv(buf, q.end); q = readTlv(buf, q.end);              // request id, error status, error index
    const list = readTlv(buf, q.end);
    let pos = list.start;
    while (pos < list.end) {
      const vb = readTlv(buf, pos); if (!vb) break; pos = vb.end;
      const o = readTlv(buf, vb.start), v = o && readTlv(buf, o.end); if (!o || !v) continue;
      const oidBytes = buf.slice(o.start, o.end); const arcs = [Math.floor(oidBytes[0] / 40), oidBytes[0] % 40]; let acc = 0;
      for (let i = 1; i < oidBytes.length; i++) { acc = acc * 128 + (oidBytes[i] & 127); if (!(oidBytes[i] & 128)) { arcs.push(acc); acc = 0; } }
      const key = arcs.join('.');
      if (v.t === 0x04) out[key] = clean(buf.slice(v.start, v.end).toString('utf8'), 200);
      else if (v.t === 0x06) { const b = buf.slice(v.start, v.end); const a2 = [Math.floor(b[0] / 40), b[0] % 40]; let ac = 0; for (let i = 1; i < b.length; i++) { ac = ac * 128 + (b[i] & 127); if (!(b[i] & 128)) { a2.push(ac); ac = 0; } } out[key] = a2.join('.'); }
    }
  } catch (e) { /* damaged reply */ }
  return { sysDescr: out['1.3.6.1.2.1.1.1.0'] || '', sysObjectID: out['1.3.6.1.2.1.1.2.0'] || '', sysName: out['1.3.6.1.2.1.1.5.0'] || '' };
}
async function snmpProbe(ip, port) {
  const got = await udpAsk(ip, port, [snmpPacket(['1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.2.0', '1.3.6.1.2.1.1.5.0'])], 1500);
  for (const g of got) { const r = snmpParse(g); if (r.sysDescr || r.sysName) return r; }
  return null;
}
const WEB_PORTS = [80, 81, 443, 631, 8000, 8008, 8080, 8081, 8443, 8888, 5000, 5001, 9000, 9090, 49152];
const TLS_PORTS = new Set([443, 8443, 5001, 9443]);
// opts: { ports: [open ports we already know], hooks: { mdns, ssdp, snmp, web: [ports] } (tests only) }
async function deepProbe(ip, opts) {
  opts = opts || {};
  if (!isPrivate(ip)) return { ok: false, error: 'Only addresses inside your own network can be asked.' };
  const hooks = opts.hooks || {};
  const known = (Array.isArray(opts.ports) ? opts.ports : []).filter((x) => Number.isInteger(x) && x > 0 && x < 65536);
  const web = hooks.web || Array.from(new Set([80, 443].concat(known.filter((x) => WEB_PORTS.indexOf(x) >= 0)))).slice(0, 6);
  const banner = hooks.banner || [22, 21, 23, 554];
  const R = { mdns: null, upnp: [], snmp: null, web: [], banners: [], netbios: '' };
  const jobs = [];
  jobs.push(mdnsProbe(ip, hooks.mdns || MDNS_PORT).then((d) => { R.mdns = d; }).catch(() => {}));
  jobs.push(ssdpProbe(ip, hooks.ssdp || SSDP_PORT).then(async (items) => {
    for (const it of items) { try { const u = new URL(it.location); if (u.hostname !== ip) continue; const w = await webGet(ip, Number(u.port) || 80, u.pathname + u.search, u.protocol === 'https:'); if (w.status === 200) R.upnp.push(Object.assign({ server: it.server }, parseUpnpFull(w.body))); } catch (e) { /* skip */ } }
    if (!R.upnp.length && items.length && items[0].server) R.upnp.push({ server: items[0].server });
  }).catch(() => {}));
  jobs.push(snmpProbe(ip, hooks.snmp || 161).then((r) => { R.snmp = r; }).catch(() => {}));
  jobs.push(netbiosName(ip, 900, hooks.netbios).then((n) => { R.netbios = n || ''; }).catch(() => {}));
  web.forEach((port, idx) => jobs.push((async () => {
    const useTls = TLS_PORTS.has(port) || (port === 443);
    const root = await webGet(ip, port, '/', useTls);
    if (!root.status) return;
    const one = { port: port, tls: useTls, status: root.status, server: clean(root.hdr.server, 80), realm: '', title: '', generator: '', powered: clean(root.hdr['x-powered-by'], 60), cert: root.cert, snippet: '', json: {} };
    const rm = /realm="?([^",]{1,80})/i.exec(root.hdr['www-authenticate'] || ''); if (rm) one.realm = clean(rm[1], 80);
    const tm = /<title[^>]*>([\s\S]{0,200}?)<\/title>/i.exec(root.body); if (tm) one.title = clean(tm[1].replace(/\s+/g, ' '), 100);
    const gm = /<meta[^>]+name=["']generator["'][^>]+content=["']([^"']{1,80})/i.exec(root.body); if (gm) one.generator = clean(gm[1], 80);
    one.snippet = clean(root.body.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '), 400);
    if (!useTls && idx === 0 || !useTls && port === 80) {
      const tryJson = async (path, key) => { try { const w = await webGet(ip, port, path, false); if (w.status === 200) { const j = JSON.parse(w.body.trim()); if (j && typeof j === 'object') one.json[key] = j; } } catch (e) { /* not this kind of device */ } };
      await Promise.all([tryJson('/shelly', 'shelly'), tryJson('/rpc/Shelly.GetDeviceInfo', 'shelly2'), tryJson('/cm?cmnd=Status%200', 'tasmota')]);
      if (!R.upnp.length) { try { const w = await webGet(ip, port, '/description.xml', false); if (w.status === 200 && /<friendlyName>|<modelName>/i.test(w.body)) R.upnp.push(parseUpnpFull(w.body)); } catch (e) { /* none */ } }
    }
    R.web.push(one);
  })().catch(() => {})));
  banner.forEach((port) => jobs.push((async () => {
    const g = await tcpGrab(ip, port, { first: true, ms: 1500, send: port === 554 ? 'OPTIONS * RTSP/1.0\r\nCSeq: 1\r\n\r\n' : '', max: 600 });
    const t = clean(g.data.split(/\r?\n/).filter((l) => l.trim()).slice(0, 3).join(' | '), 140);
    if (t) R.banners.push({ port: port, text: t });
  })().catch(() => {})));
  await Promise.race([Promise.all(jobs), new Promise((r) => setTimeout(r, 9000))]);
  return { ok: true, raw: R };
}

// ---------- reading the answers ----------
const BRAND_LIST = ['Samsung', 'LG', 'Sony', 'Philips Hue', 'Philips', 'Sonos', 'Bose', 'Roku', 'Google', 'Amazon', 'Apple', 'HP', 'Epson', 'Brother', 'Canon', 'Xerox', 'Lexmark', 'Ricoh', 'Kyocera', 'Synology', 'QNAP', 'Netgear', 'TP-Link', 'D-Link', 'ASUS', 'Ubiquiti', 'MikroTik', 'Cisco', 'Linksys', 'Zyxel', 'Aruba', 'Ruckus', 'Hikvision', 'Dahua', 'Reolink', 'Amcrest', 'Axis', 'Wyze', 'Ring', 'Nest', 'Shelly', 'Sonoff', 'Tasmota', 'ESPHome', 'WLED', 'Tuya', 'Yamaha', 'Denon', 'Marantz', 'Onkyo', 'Pioneer', 'Nintendo', 'Xbox', 'PlayStation', 'Raspberry Pi', 'Home Assistant', 'Plex', 'Dell', 'Lenovo', 'Microsoft', 'Huawei', 'Xiaomi', 'Roborock', 'iRobot', 'Ecobee', 'Honeywell', 'Belkin', 'Wemo', 'LIFX', 'Eufy', 'Vizio', 'TCL', 'Hisense', 'Panasonic', 'Sharp', 'Toshiba', 'Fujitsu', 'Pi-hole', 'OpenWrt', 'pfSense', 'OPNsense', 'Proxmox', 'TrueNAS', 'Unraid', 'OctoPrint', 'Bambu Lab', 'Creality', 'Prusa', 'AVM', 'Fritz', 'Eero', 'Ecovacs', 'Withings', 'Arlo', 'Blink', 'Lutron', 'Crestron', 'Logitech', 'Pioneer'];
const brandIn = (text) => { const t = String(text || ''); for (const b of BRAND_LIST) { if (new RegExp('(^|[^A-Za-z])' + b.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&') + '([^A-Za-z]|$)', 'i').test(t)) return b === 'Hewlett-Packard' ? 'HP' : b; } return ''; };
function appleModel(id) {
  const s = String(id || ''); let k = '';
  if (/^iPhone/i.test(s)) k = 'iPhone'; else if (/^iPad/i.test(s)) k = 'iPad'; else if (/^AppleTV/i.test(s)) k = 'Apple TV'; else if (/^AudioAccessory/i.test(s)) k = 'HomePod'; else if (/^Watch/i.test(s)) k = 'Apple Watch';
  else if (/^MacBookPro/i.test(s)) k = 'MacBook Pro'; else if (/^MacBookAir/i.test(s)) k = 'MacBook Air'; else if (/^MacBook/i.test(s)) k = 'MacBook'; else if (/^iMac/i.test(s)) k = 'iMac'; else if (/^Macmini/i.test(s)) k = 'Mac mini'; else if (/^MacPro|^Mac\d/i.test(s)) k = /^MacPro/i.test(s) ? 'Mac Pro' : 'Mac'; else if (/^AirPort/i.test(s)) k = 'AirPort';
  return k ? { kind: k, text: k + ' (' + s + ')' } : null;
}
const KIND_RULES = [
  ['printer', /printer|laserjet|officejet|deskjet|pixma|ecotank|workforce|_ipp|_printer|_pdl-datastream|mfc-|dcp-|colorqube|imageclass|\bmfp\b|plotter/i],
  ['camera', /camera|ipcam|\bnvr\b|\bdvr\b|hikvision|dahua|reolink|amcrest|_axis-video|rtsp\/|doorbell|\bwyze\b|arlo/i],
  ['console', /nintendo|xbox|playstation|\bps[45]\b/i],
  ['nas', /synology|diskstation|qnap|truenas|unraid|\bnas\b|_adisk|proxmox|openmediavault/i],
  ['switch', /\bswitch\b|catalyst|procurve|managed switch|\bsg\d{3}|\bgs\d{3}/i],
  ['router', /router|gateway|routeros|openwrt|dd-wrt|pfsense|opnsense|fritz|mikrotik|internetgatewaydevice|access ?point|unifi|\bwlan\b|\beero\b|ubiquiti/i],
  ['tv', /\btv\b|bravia|webos|tizen|smart ?tv|vizio|roku|fire ?tv|android ?tv|androidtvremote|appletv|apple tv|mediarenderer|chromecast|_googlecast|dial-multiscreen|dlna/i],
  ['speaker', /sonos|homepod|speaker|\becho\b|alexa|denon|heos|marantz|yamaha|bose|_raop|spotify|onkyo|receiver|soundbar/i],
  ['iot', /shelly|tasmota|esphome|wled|tuya|sonoff|\bhue\b|_hap|_homekit|_esphomelib|_matter|_wled|smart ?(plug|bulb|switch)|zigbee|thermostat|ecobee|nest|wemo|lifx|roborock|irobot|vacuum|home assistant|mqtt/i],
  ['phone', /iphone|android phone|galaxy [sa]\d|pixel \d/i],
  ['tablet', /ipad|tablet/i],
  ['computer', /macbook|imac|mac mini|macbook|desktop|laptop|notebook|windows|workstation|_workstation|_rfb|_smb/i]
];
const APPLE_KIND = { iPhone: 'phone', iPad: 'tablet', 'Apple TV': 'tv', HomePod: 'speaker', 'Apple Watch': '', 'MacBook Pro': 'computer', 'MacBook Air': 'computer', MacBook: 'computer', iMac: 'computer', 'Mac mini': 'computer', 'Mac Pro': 'computer', Mac: 'computer', AirPort: 'router' };
const KIND_OS = { printer: 'printer', camera: 'iot', console: 'console', nas: 'linux', switch: 'switch', router: 'network', tv: 'iot', speaker: 'iot', iot: 'iot', phone: '', tablet: '', computer: '' };
const KIND_LABEL = { printer: 'Printer', camera: 'Camera', console: 'Game console', nas: 'Storage / server', switch: 'Network switch', router: 'Router / access point', tv: 'TV / streaming device', speaker: 'Speaker / audio', iot: 'Smart-home device', phone: 'Phone', tablet: 'Tablet', computer: 'Computer' };
const GENERIC_TITLE = /^(index|login|log in|sign in|home|welcome|web ?server|it works|apache|nginx|iis|403|404|401|error|document|untitled|default|loading|redirect|please wait|authentication|forbidden|not found)\b/i;
// Turns everything the machine said into { brand, model, name, kind, os, webUrl, evidence[], notes[], confidence }
function interpret(raw, ctx) {
  raw = raw || {}; ctx = ctx || {};
  const ev = [], notes = [], names = [], models = [], brands = [], texts = [], kinds = [];
  const addModel = (t, score) => { t = clean(t, 70); if (t) models.push({ t: t, score: score }); };
  const addBrand = (t, score) => { t = clean(t, 40); if (t && !/^(unknown|generic|n\/a)$/i.test(t)) brands.push({ t: t, score: score }); };
  const addName = (t, score) => { t = clean(t, 60); if (t && !/^\d+\.\d+\.\d+\.\d+$/.test(t) && !/^(localhost|unknown)$/i.test(t)) names.push({ t: t, score: score }); };
  const md = raw.mdns;
  if (md && (md.entries.length || md.types.length || md.hosts.length)) {
    const svcs = Array.from(new Set(md.entries.map((e) => e.service.split('.')[0]).concat(md.types))).filter(Boolean);
    if (svcs.length) { ev.push('Bonjour (mDNS) services it offers: ' + svcs.slice(0, 8).join(', ')); texts.push(svcs.join(' ')); }
    md.hosts.forEach((h) => addName(h, 2));
    md.entries.forEach((e) => {
      const t = e.txt || {}, sv = e.service;
      if (/googlecast/.test(sv)) { if (t.fn) addName(t.fn, 5); if (t.md) { addModel(t.md, 5); addBrand(/chromecast|google|nest/i.test(t.md) ? 'Google' : brandIn(t.md), 4); } ev.push('Google Cast says: ' + [t.fn, t.md].filter(Boolean).join(' / ')); }
      else if (/airplay|raop|device-info|companion-link/.test(sv)) {
        const id = t.model || t.am || ''; const am = appleModel(id);
        if (am) { addBrand('Apple', 5); addModel(am.text, 5); kinds.push(APPLE_KIND[am.kind] || ''); ev.push('Apple model code: ' + id + ' = ' + am.kind); }
        else if (id) { addModel(id, 4); if (t.manufacturer) addBrand(t.manufacturer, 4); else addBrand(brandIn(id), 3); ev.push('AirPlay says model ' + id); }
        if (!/_device-info/.test(sv) && e.instance) addName(e.instance.replace(/^[0-9A-F:]{12,17}@/i, ''), 3);
      } else if (/_ipp|_printer|_pdl|_scanner|_uscan/.test('_' + sv.replace(/^_/, ''))) {
        const ty = t.ty || (t.product || '').replace(/^\(|\)$/g, '') || t.usb_mdl; if (ty) addModel(ty, 5);
        const b = t.usb_mfg || t.mfg || brandIn(ty); if (b) addBrand(b, 5);
        kinds.push('printer'); ev.push('Printer service says: ' + [ty, t.note && 'location: ' + t.note].filter(Boolean).join(', '));
      } else if (/_hap|_homekit/.test(sv)) { if (t.md) addModel(t.md, 4); addName(e.instance, 3); kinds.push('iot'); ev.push('HomeKit accessory: ' + [e.instance, t.md].filter(Boolean).join(' / ')); }
      else if (/esphomelib/.test(sv)) { addBrand('ESPHome', 5); addModel('ESPHome ' + (t.project_name || t.board || t.platform || 'device'), 5); addName(e.instance, 4); kinds.push('iot'); ev.push('ESPHome device (' + [t.board, t.platform, t.version && 'v' + t.version].filter(Boolean).join(', ') + ')'); }
      else { if (t.model) addModel(t.model, 3); if (t.manufacturer || t.vendor) addBrand(t.manufacturer || t.vendor, 3); if (/_http|_smb|_ssh|_workstation/.test(sv) && e.instance) addName(e.instance, 2); }
    });
  }
  (raw.upnp || []).forEach((u) => {
    const bits = [u.friendlyName, u.manufacturer, u.modelName, u.modelNumber].filter(Boolean);
    if (bits.length) ev.push('UPnP description: ' + bits.join(' / '));
    if (u.server) { ev.push('UPnP server: ' + u.server); texts.push(u.server); }
    if (u.friendlyName) addName(u.friendlyName, 5);
    if (u.manufacturer) addBrand(u.manufacturer.replace(/,?\s*(inc|ltd|co|corp)\.?$/i, ''), 5);
    if (u.modelName) addModel(u.modelName + (u.modelNumber && !u.modelName.includes(u.modelNumber) ? ' ' + u.modelNumber : ''), 5);
    if (u.deviceType) { texts.push(u.deviceType); }
    if (u.modelDescription) texts.push(u.modelDescription);
  });
  if (raw.snmp) {
    const sn = raw.snmp; ev.push('SNMP says: ' + [sn.sysName, sn.sysDescr].filter(Boolean).join(' / ').slice(0, 160));
    if (sn.sysName) addName(sn.sysName, 3);
    const b = brandIn(sn.sysDescr); if (b) addBrand(b, 4);
    const pm = /(?:PID|MDL|MODEL)[:=]\s*([^,;]{3,50})/i.exec(sn.sysDescr || ''); if (pm) addModel(pm[1], 5); else if (sn.sysDescr && sn.sysDescr.length < 70) addModel(sn.sysDescr, 3);
    texts.push(sn.sysDescr || '');
  }
  (raw.web || []).forEach((w) => {
    const where = 'port ' + w.port;
    if (w.title) ev.push('Web page on ' + where + ' is titled "' + w.title + '"');
    if (w.realm) ev.push('Web login on ' + where + ' says "' + w.realm + '"');
    if (w.server) ev.push('Web server on ' + where + ': ' + w.server);
    if (w.generator) ev.push('Web page generator: ' + w.generator);
    if (w.cert && (w.cert.cn || w.cert.o)) ev.push('Security certificate on ' + where + ': ' + [w.cert.cn, w.cert.o].filter(Boolean).join(' / '));
    texts.push([w.title, w.realm, w.server, w.generator, w.powered, w.snippet, w.cert && w.cert.cn, w.cert && w.cert.o].filter(Boolean).join(' '));
    const tb = brandIn([w.title, w.realm, w.server, w.generator, w.snippet && w.snippet.slice(0, 200), w.cert && w.cert.o].filter(Boolean).join(' '));
    if (tb) addBrand(tb, 2);
    if (w.title && !GENERIC_TITLE.test(w.title) && w.title.length < 60) addModel(w.title, 1);
    if (w.realm && !GENERIC_TITLE.test(w.realm) && w.realm.length < 50) addModel(w.realm, 1);
    if (!ctx.webUrl) ctx.webUrl = (w.tls ? 'https' : 'http') + '://' + (ctx.ip || '') + (w.port === 80 || w.port === 443 ? '' : ':' + w.port);
    const j = w.json || {};
    if (j.shelly) { addBrand('Shelly', 6); addModel('Shelly ' + (j.shelly.type || ''), 6); kinds.push('iot'); ev.push('Shelly says: type ' + (j.shelly.type || '?') + (j.shelly.fw ? ', firmware ' + j.shelly.fw : '')); }
    if (j.shelly2) { addBrand('Shelly', 6); addModel('Shelly ' + (j.shelly2.app || j.shelly2.model || ''), 6); if (j.shelly2.name) addName(j.shelly2.name, 5); kinds.push('iot'); ev.push('Shelly says: ' + [j.shelly2.app, j.shelly2.model, j.shelly2.ver && 'firmware ' + j.shelly2.ver].filter(Boolean).join(', ')); }
    if (j.tasmota && j.tasmota.Status) {
      const st = j.tasmota.Status, fw = j.tasmota.StatusFWR || {}, nt = j.tasmota.StatusNET || {};
      addBrand('Tasmota', 6); addModel('Tasmota ' + (st.Module !== undefined ? 'module ' + st.Module : 'device'), 5);
      const fn = Array.isArray(st.FriendlyName) ? st.FriendlyName[0] : st.FriendlyName; if (st.DeviceName || fn) addName(st.DeviceName || fn, 5); if (nt.Hostname) addName(nt.Hostname, 3);
      kinds.push('iot'); ev.push('Tasmota says: ' + [st.DeviceName || fn, fw.Version && 'firmware ' + fw.Version, fw.Hardware].filter(Boolean).join(', '));
    }
  });
  (raw.banners || []).forEach((b) => {
    ev.push('Port ' + b.port + ' greets with: ' + b.text);
    texts.push(b.text);
    if (b.port === 22) { const m = /Ubuntu|Debian|Raspbian|FreeBSD|OpenWrt|dropbear|RouterOS|Cisco|ROSSSH/i.exec(b.text); if (m) notes.push('SSH banner mentions ' + m[0]); if (/Raspbian|raspberry/i.test(b.text)) addBrand('Raspberry Pi', 3); }
    if (b.port === 554 && /RTSP/i.test(b.text)) kinds.push('camera');
    const bb = brandIn(b.text); if (bb) addBrand(bb, 2);
  });
  if (raw.netbios) { addName(raw.netbios, 3); ev.push('Windows (NetBIOS) name: ' + raw.netbios); }
  const best = (arr) => arr.slice().sort((a, b) => b.score - a.score)[0];
  const alltext = texts.join(' ') + ' ' + models.map((m) => m.t).join(' ') + ' ' + brands.map((b) => b.t).join(' ');
  let brand = (best(brands) || {}).t || brandIn(alltext) || '';
  let model = (best(models) || {}).t || '';
  if (brand && brand !== 'Apple' && model && model.toLowerCase().indexOf(brand.toLowerCase()) === 0) model = model.slice(brand.length).replace(/^[\s\-:]+/, '') || model;
  let kind = kinds.filter(Boolean)[0] || '';
  if (!kind) { for (const rule of KIND_RULES) { if (rule[1].test(alltext + ' ' + brand + ' ' + model)) { kind = rule[0]; break; } } }
  const name = (best(names) || {}).t || '';
  const strong = [].concat(brands, models).some((x) => x.score >= 4);
  const out = { brand: brand, model: model, name: name, kind: kind, kindLabel: KIND_LABEL[kind] || '', os: (brand === 'Apple' && /^(phone|tablet|computer|tv|speaker)$/.test(kind)) ? 'apple' : (KIND_OS[kind] || ''), webUrl: ctx.webUrl || '', evidence: ev.slice(0, 24), notes: notes, confidence: (brand || model) ? (strong ? 'high' : 'medium') : (kind ? 'low' : 'none') };
  return out;
}

module.exports = { discoverNames, mdnsBrowse, ssdpSearch, netbiosName, parseMdns, parseSsdp, parseUpnpXml, parseNbstat, buildMdnsQuery, buildNbstat, readName, isPrivate, encodeName, deepProbe, interpret, snmpPacket, snmpParse, appleModel, brandIn };
