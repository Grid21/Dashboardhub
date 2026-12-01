'use strict';
// Checks the "ask the machine about itself" engine against fake devices on this computer
// (a pretend printer answering mDNS, UPnP, SNMP and web requests, a pretend Shelly plug, a pretend Apple TV). Not real hardware.
const http = require('http'), dgram = require('dgram'), path = require('path');
const D = require(path.join(__dirname, '..', 'discovery.js'));
let passed = 0, failed = 0;
const check = (name, ok, extra) => { if (ok) { passed++; console.log('  ok    ' + name); } else { failed++; console.log('  FAIL  ' + name + (extra ? '   -> ' + extra : '')); } };

const tlv = (t, b) => { const l = b.length < 128 ? Buffer.from([b.length]) : Buffer.from([0x82, b.length >> 8, b.length & 255]); return Buffer.concat([Buffer.from([t]), l, b]); };
const oid = (s) => { const a = s.split('.').map(Number), out = [a[0] * 40 + a[1]]; a.slice(2).forEach((x) => { const st = [x & 127]; let v = x >> 7; while (v > 0) { st.unshift(128 | (v & 127)); v >>= 7; } out.push.apply(out, st); }); return tlv(6, Buffer.from(out)); };
const snmpReply = (descr, name) => tlv(0x30, Buffer.concat([tlv(2, Buffer.from([1])), tlv(4, Buffer.from('public')), tlv(0xA2, Buffer.concat([tlv(2, Buffer.from([1])), tlv(2, Buffer.from([0])), tlv(2, Buffer.from([0])),
  tlv(0x30, Buffer.concat([tlv(0x30, Buffer.concat([oid('1.3.6.1.2.1.1.1.0'), tlv(4, Buffer.from(descr))])), tlv(0x30, Buffer.concat([oid('1.3.6.1.2.1.1.5.0'), tlv(4, Buffer.from(name))]))]))]))]));
const rr = (name, type, rdata) => { const h = Buffer.alloc(10); h.writeUInt16BE(type, 0); h.writeUInt16BE(0x8001, 2); h.writeUInt32BE(120, 4); h.writeUInt16BE(rdata.length, 8); return Buffer.concat([D.encodeName(name), h, rdata]); };
const txt = (o) => Buffer.concat(Object.keys(o).map((k) => { const b = Buffer.from(k + '=' + o[k]); return Buffer.concat([Buffer.from([b.length]), b]); }));
const mdnsReply = (records) => { const h = Buffer.alloc(12); h.writeUInt16BE(0x8400, 2); h.writeUInt16BE(records.length, 6); return Buffer.concat([h].concat(records)); };
const udp = (port, reply) => new Promise((res) => { const s = dgram.createSocket('udp4'); s.on('message', (m, r) => { const out = reply(m); if (out) s.send(out, r.port, r.address); }); s.bind(port, '127.0.0.1', () => res(s)); });
const freeUdp = () => new Promise((res) => { const s = dgram.createSocket('udp4'); s.bind(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

(async () => {
  const web = http.createServer((q, r) => {
    if (q.url === '/') { r.setHeader('Server', 'debut/1.30'); r.setHeader('Content-Type', 'text/html'); r.end('<html><head><title>Brother HL-L2350DW series</title></head><body>Status</body></html>'); }
    else if (q.url === '/dd.xml') { r.setHeader('Content-Type', 'text/xml'); r.end('<root><device><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType><friendlyName>Kitchen TV</friendlyName><manufacturer>Samsung Electronics</manufacturer><modelName>UN55TU8000</modelName><modelNumber>TU8000</modelNumber></device></root>'); }
    else if (q.url === '/shelly') { r.setHeader('Content-Type', 'application/json'); r.end(JSON.stringify({ type: 'SHSW-1', mac: 'AABBCC', fw: '1.14.0' })); }
    else if (q.url.indexOf('/cm') === 0) { r.setHeader('Content-Type', 'application/json'); r.end(JSON.stringify({ Status: { Module: 1, DeviceName: 'Garage Plug', FriendlyName: ['Garage Plug'] }, StatusFWR: { Version: '12.0.2' }, StatusNET: { Hostname: 'tasmota-1A2B' } })); }
    else { r.statusCode = 404; r.end('no'); }
  });
  await new Promise((r) => web.listen(0, '127.0.0.1', r)); const wp = web.address().port;
  const ssdpPort = await freeUdp(), mdnsPort = await freeUdp(), snmpPort = await freeUdp(), deadPort = await freeUdp();
  const s1 = await udp(ssdpPort, () => Buffer.from('HTTP/1.1 200 OK\r\nSERVER: Linux/4.14 UPnP/1.0 Samsung\r\nLOCATION: http://127.0.0.1:' + wp + '/dd.xml\r\nST: upnp:rootdevice\r\n\r\n'));
  const s2 = await udp(mdnsPort, () => mdnsReply([
    rr('_ipp._tcp.local', 12, D.encodeName('Office Printer._ipp._tcp.local')),
    rr('Office Printer._ipp._tcp.local', 16, txt({ ty: 'Brother HL-L2350DW series', usb_MFG: 'Brother', note: 'Hallway' })),
    rr('_airplay._tcp.local', 12, D.encodeName('Den._airplay._tcp.local')),
    rr('Den._airplay._tcp.local', 16, txt({ model: 'AppleTV6,2' }))]));
  const s3 = await udp(snmpPort, () => snmpReply('Brother NC-9300h, Firmware Ver.1.20', 'BRN30055C'));

  // 1) everything answering
  const r = await D.deepProbe('127.0.0.1', { hooks: { mdns: mdnsPort, ssdp: ssdpPort, snmp: snmpPort, web: [wp], banner: [] } });
  check('the probe finishes and reports ok', r.ok === true);
  const raw = r.raw;
  check('it read the Bonjour (mDNS) answers', raw.mdns && raw.mdns.entries.some((e) => e.service.indexOf('_ipp') === 0 && e.txt.ty === 'Brother HL-L2350DW series'), JSON.stringify(raw.mdns));
  check('it read the UPnP description', raw.upnp.some((u) => u.friendlyName === 'Kitchen TV' && u.manufacturer === 'Samsung Electronics' && u.modelName === 'UN55TU8000'), JSON.stringify(raw.upnp));
  check('it read the SNMP answer', raw.snmp && /Brother NC-9300h/.test(raw.snmp.sysDescr) && raw.snmp.sysName === 'BRN30055C', JSON.stringify(raw.snmp));
  check('it read the web page title, server and the Shelly / Tasmota answers', raw.web.length === 1 && raw.web[0].title === 'Brother HL-L2350DW series' && raw.web[0].server === 'debut/1.30' && raw.web[0].json.shelly && raw.web[0].json.tasmota, JSON.stringify(raw.web).slice(0, 300));
  const i = D.interpret(raw, { ip: '127.0.0.1' });
  check('it works out a name, brand, model and kind', i.name && i.brand && i.model && i.kind, JSON.stringify(i).slice(0, 400));
  check('evidence lines are listed in plain words', i.evidence.length >= 5 && i.evidence.some((e) => /UPnP description: Kitchen TV/.test(e)) && i.evidence.some((e) => /Printer service says/.test(e)));
  check('it offers the web page address', i.webUrl === 'http://127.0.0.1:' + wp, i.webUrl);

  // 2) interpreting clean single sources
  const pr = D.interpret({ mdns: { types: [], hosts: [], entries: [{ instance: 'Office Printer', service: '_ipp._tcp', txt: { ty: 'Brother HL-L2350DW series', usb_mfg: 'Brother' } }] } });
  check('a network printer is recognised from its printer service', pr.brand === 'Brother' && /HL-L2350DW/.test(pr.model) && pr.kind === 'printer' && pr.os === 'printer' && pr.confidence === 'high', JSON.stringify(pr));
  const tv = D.interpret({ upnp: [{ friendlyName: 'Kitchen TV', manufacturer: 'Samsung Electronics', modelName: 'UN55TU8000', deviceType: 'MediaRenderer' }] });
  check('a TV is recognised from its UPnP description', tv.brand === 'Samsung Electronics' && tv.model === 'UN55TU8000' && tv.name === 'Kitchen TV' && tv.kind === 'tv', JSON.stringify(tv));
  const at = D.interpret({ mdns: { types: [], hosts: [], entries: [{ instance: 'Den', service: '_airplay._tcp', txt: { model: 'AppleTV6,2' } }] } });
  check('an Apple model code is turned into plain words', at.brand === 'Apple' && /Apple TV/.test(at.model) && at.kind === 'tv' && at.os === 'apple', JSON.stringify(at));
  const sh = D.interpret({ web: [{ port: 80, tls: false, title: '', server: '', json: { shelly: { type: 'SHSW-1', fw: '1.14' } }, snippet: '' }] }, { ip: '10.0.0.9' });
  check('a Shelly plug is recognised', sh.brand === 'Shelly' && /SHSW-1/.test(sh.model) && sh.kind === 'iot' && sh.os === 'iot', JSON.stringify(sh));
  const ts = D.interpret({ web: [{ port: 80, tls: false, title: '', server: '', json: { tasmota: { Status: { Module: 1, DeviceName: 'Garage Plug' }, StatusFWR: { Version: '12.0.2' } } }, snippet: '' }] });
  check('a Tasmota device gets its own name', ts.brand === 'Tasmota' && ts.name === 'Garage Plug', JSON.stringify(ts));
  const mac = D.interpret({ mdns: { types: [], hosts: [], entries: [{ instance: 'Sam', service: '_device-info._tcp', txt: { model: 'MacBookPro18,3' } }] } });
  check('a Mac model code is understood', mac.brand === 'Apple' && /MacBook Pro/.test(mac.model), JSON.stringify(mac));
  const nothing = D.interpret({ mdns: null, upnp: [], snmp: null, web: [], banners: [], netbios: '' });
  check('with nothing heard it says so instead of guessing', nothing.confidence === 'none' && !nothing.brand && !nothing.model && !nothing.kind, JSON.stringify(nothing));
  const gen = D.interpret({ web: [{ port: 80, tls: false, title: 'Welcome to nginx!', server: 'nginx', json: {}, snippet: '' }] });
  check('a generic web page title is not mistaken for a model', !/nginx/i.test(gen.model), JSON.stringify(gen));

  // 3) a silent machine, and a not-private address
  const quiet = await D.deepProbe('127.0.0.1', { hooks: { mdns: deadPort, ssdp: deadPort, snmp: deadPort, web: [deadPort], banner: [] } });
  check('a silent machine gives an empty result without hanging', quiet.ok && !quiet.raw.web.length && !quiet.raw.snmp && !quiet.raw.upnp.length);
  const pub = await D.deepProbe('8.8.8.8', {});
  check('an address outside your network is refused', pub.ok === false);

  [s1, s2, s3].forEach((s) => s.close()); web.close();
  console.log(passed + ' passed, ' + failed + ' failed'); process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
