'use strict';
//   xvfb-run -a node test/packets-test.js      (uses a made-up "tshark" program that prints scripted packets; real Wireshark is not needed)
const path = require('path'), fs = require('fs'), os = require('os');
const { _electron } = require(process.env.PLAYWRIGHT_DIR || '/home/claude/.npm-global/lib/node_modules/playwright');
const ROOT = path.join(__dirname, '..');
let passed = 0, failed = 0;
function check(n, ok, d) { if (ok) { passed++; console.log('  ok    ' + n); } else { failed++; console.log('  FAIL  ' + n + (d !== undefined ? '   -> ' + d : '')); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const sc = require(path.join(ROOT, 'scanner.js'));
  const ifs = sc.parseTsharkInterfaces('1. eth0 (Ethernet)\n2. any\n3. lo (Loopback)\nrubbish\n');
  check('the list of network connections is read', ifs.length === 3 && ifs[0].id === '1' && ifs[0].name === 'eth0' && ifs[0].desc === 'Ethernet' && ifs[1].name === 'any', JSON.stringify(ifs));
  const r = sc.parsePacketLine('7\t0.123\t10.0.0.5\t10.0.0.1\tDNS\t74\tStandard query A example.com');
  check('a packet line is read', r && r.n === 7 && r.src === '10.0.0.5' && r.dst === '10.0.0.1' && r.proto === 'DNS' && r.len === 74 && /example\.com/.test(r.info), JSON.stringify(r));
  check('rubbish lines are ignored', sc.parsePacketLine('hello') === null && sc.parsePacketLine('') === null && sc.parsePacketLine('x\t1\ta\tb\tc\t1') === null);
  check('plain filters pass, anything that looks like a command is refused', sc.safeFilter('host 192.168.1.20 and port 443') === 'host 192.168.1.20 and port 443' && sc.safeFilter('dns or tcp.port == 443') !== null && sc.safeFilter('a; rm -rf /') === null && sc.safeFilter('$(reboot)') === null && sc.safeFilter('`x`') === null && sc.safeFilter('x'.repeat(300)) === null && sc.safeFilter('') === '');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkt-')); const argsFile = path.join(dir, 'args.txt'); const fake = path.join(dir, 'tshark');
  fs.writeFileSync(fake, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "TShark (Wireshark) 4.2.0 (fake)"; exit 0; fi
if [ "$1" = "-D" ]; then printf '1. eth0 (Ethernet)\\n2. wlan0\\n'; exit 0; fi
echo "$@" > "${argsFile}"
i=1
while [ $i -le 40 ]; do
  if [ $((i % 2)) -eq 0 ]; then printf '%s\\t%s.5\\t10.0.0.5\\t10.0.0.1\\tDNS\\t74\\tStandard query A example.com\\n' $i $i; else printf '%s\\t%s.5\\t10.0.0.20\\t93.184.216.34\\tTCP\\t1500\\t49152 > 443 [ACK]\\n' $i $i; fi
  i=$((i+1)); sleep 0.1
done
sleep 30
`, { mode: 0o755 });
  const launch = (env) => _electron.launch({ executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'), args: [ROOT, '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--user-data-dir=' + fs.mkdtempSync(path.join(os.tmpdir(), 'pktu-'))], env: Object.assign({}, process.env, { DASHBOARD_HUB_TEST: '1' }, env) });

  // ---- Wireshark not installed
  let app = await launch({ PATH: '/nonexistent', DASHBOARD_HUB_TSHARK: '' });
  let page = await app.firstWindow(); await page.setViewportSize({ width: 1400, height: 900 });
  let errors = []; page.on('pageerror', (e) => errors.push(String(e)));
  await page.waitForSelector('#tabMap'); await page.click('#tabMap'); await sleep(500);
  check('the button is there and the window starts hidden', await page.evaluate(() => !!document.getElementById('mapPktBtn') && document.getElementById('pktPanel').classList.contains('closed')));
  await page.click('#mapPktBtn'); await sleep(1200);
  const t0 = await page.evaluate(() => document.getElementById('pktPanel').innerText);
  check('without Wireshark it says so plainly and offers "Check again"', /not installed/.test(t0) && /wireshark\.org/.test(t0) && /Check again/.test(t0), t0.slice(0, 200));
  const bad = await page.evaluate(async () => [await window.netApi.pktStart({ iface: '1' }), await window.netApi.pktStart(null), await window.netApi.pktStop()]);
  check('starting without Wireshark is refused with a plain message', bad[0].ok === false && bad[1].ok === false && bad[2].ok === true, JSON.stringify(bad));
  await app.close();

  // ---- with the made-up tshark
  app = await launch({ DASHBOARD_HUB_TSHARK: fake });
  page = await app.firstWindow(); await page.setViewportSize({ width: 1400, height: 900 });
  errors = []; page.on('pageerror', (e) => errors.push(String(e)));
  await page.waitForSelector('#tabMap'); await page.click('#tabMap'); await sleep(500);
  await page.evaluate((d) => window.hubNetmap.importData(d, true), { router: '10.0.0.1', cidr: '10.0.0.0/24', scannedOnce: true, devices: { router: { key: 'router', ip: '10.0.0.1', isRouter: true }, aa: { key: 'aa', ip: '10.0.0.5', label: 'Kitchen speaker', online: true, pos: { x: 20, y: 0, z: 10 } } }, links: [] });
  await page.click('#mapPktBtn'); await sleep(1500);
  const opts = await page.evaluate(() => Array.from(document.querySelectorAll('#pktPanel select')[0].options).map((o) => o.textContent));
  check('the network connections are listed', opts.length === 2 && /eth0/.test(opts[0]) && /wlan0/.test(opts[1]), JSON.stringify(opts));
  const badF = await page.evaluate(() => window.netApi.pktStart({ iface: '1', capture: 'x; rm -rf /', seconds: 30 }));
  check('a filter that is not a plain filter is refused', badF.ok === false && /not allowed/.test(badF.error), JSON.stringify(badF));
  const badI = await page.evaluate(() => window.netApi.pktStart({ iface: '99', seconds: 30 }));
  check('an unknown connection is refused', badI.ok === false, JSON.stringify(badI));
  await page.fill('#pktPanel input[aria-label="Capture filter"]', 'host 10.0.0.5'); await page.fill('#pktPanel input[aria-label="Show filter"]', 'dns or tcp');
  await page.click('#pktPanel .pkt-ctl .primary'); await sleep(3500);
  const live = await page.evaluate(() => ({ rows: document.querySelectorAll('#pktPanel .pkt-r:not(.head)').length, txt: document.getElementById('pktPanel').innerText, btn: document.querySelector('#pktPanel .pkt-ctl .primary').textContent, off: document.querySelector('#pktPanel select').disabled }));
  check('packets appear live in the table while watching', live.rows >= 10 && /DNS/.test(live.txt) && /93\.184\.216\.34/.test(live.txt), JSON.stringify({ rows: live.rows }));
  check('the button turns into Stop and the settings lock while watching', live.btn === 'Stop' && live.off === true);
  const args = fs.readFileSync(argsFile, 'utf8');
  check('the filters and connection are handed to Wireshark as separate arguments', /-i 1\b/.test(args) && /-f host 10\.0\.0\.5/.test(args) && /-Y dns or tcp/.test(args) && /-n/.test(args), args);
  await page.click('#pktPanel .pkt-tabs button[data-tab="who"]'); await sleep(700);
  const who = await page.evaluate(() => document.getElementById('pktPanel').innerText);
  check('"Who talks most" lists addresses with their names, packets and data', /10\.0\.0\.5\s+\(Kitchen speaker\)/.test(who) && /93\.184\.216\.34/.test(who) && /kB|MB|B\b/.test(who) && /DNS \d+/.test(who) && /TCP \d+/.test(who), who.slice(0, 300));
  await page.click('#pktPanel .pkt-ctl .primary'); await sleep(800);
  const after = await page.evaluate(() => ({ btn: document.querySelector('#pktPanel .pkt-ctl .primary').textContent, n: window.hubPackets.total() }));
  await sleep(1500); const n2 = await page.evaluate(() => window.hubPackets.total());
  check('Stop stops it (no more packets arrive)', after.btn === 'Start' && n2 === after.n, JSON.stringify([after, n2]));
  const alive = require('child_process').spawnSync('sh', ['-c', 'pgrep -f "' + dir + '/[t]shark" | wc -l']).stdout.toString().trim();
  check('the Wireshark program is really stopped', alive === '0', alive);
  await page.click('#pktPanel .pkt-tabs button[data-tab="table"]'); await sleep(500);
  await page.screenshot({ path: process.env.SHOT || path.join(os.tmpdir(), 'pkt.png') });
  // it ends by itself after the time chosen
  const s2 = await page.evaluate(() => window.netApi.pktStart({ iface: '2', seconds: 5 }));
  await sleep(6500);
  check('it stops by itself when the time is up', s2.ok === true && await page.evaluate(() => /Time is up/.test(document.getElementById('pktPanel').innerText) || document.querySelector('#pktPanel .pkt-ctl .primary').textContent === 'Start'));
  check('no page errors', errors.length === 0, errors.join(' | '));
  await app.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed'); process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
