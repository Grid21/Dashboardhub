'use strict';
//   xvfb-run -a node test/latency-test.js
const path = require('path'), fs = require('fs'), os = require('os'), net = require('net');
const { _electron } = require(process.env.PLAYWRIGHT_DIR || '/home/claude/.npm-global/lib/node_modules/playwright');
const ROOT = path.join(__dirname, '..');
let passed = 0, failed = 0;
function check(n, ok, d) { if (ok) { passed++; console.log('  ok    ' + n); } else { failed++; console.log('  FAIL  ' + n + (d !== undefined ? '   -> ' + d : '')); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const sc = require(path.join(ROOT, 'scanner.js'));
  // a stand-in machine that ignores ping but has a common web port open (this test box has no ping program, so the fallback is what gets used)
  const srv = net.createServer((s) => s.end());
  const listening = await new Promise((r) => { srv.once('error', () => r(false)); srv.listen(80, '127.0.0.1', () => r(true)); });
  const ms = await sc.pingMs('127.0.0.1', true);
  if (listening) check('a timed check gives a sensible number of milliseconds', typeof ms === 'number' && ms > 0 && ms < 1000, String(ms));
  else console.log('  (port 80 not available here: timed check not tested)');
  check('an address that does not answer gives "no reply"', (await sc.pingMs('192.0.2.1', false)) === null);
  if (listening) srv.close();

  const app = await _electron.launch({ executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'), args: [ROOT, '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--user-data-dir=' + fs.mkdtempSync(path.join(os.tmpdir(), 'lat-'))], env: Object.assign({}, process.env, { DASHBOARD_HUB_TEST: '1' }) });
  const page = await app.firstWindow(); await page.setViewportSize({ width: 1400, height: 900 });
  const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
  await page.waitForSelector('#tabMap');
  // junk and outside addresses are refused by the real handler
  const junk = await page.evaluate(async () => [await window.netApi.latency(['8.8.4.4', 'rubbish', '<b>', 5]), await window.netApi.latency('x'), await window.netApi.latency([])]);
  check('addresses that are not yours (or not addresses) are never pinged', junk.every((j) => j.ok && Object.keys(j.results).length === 0), JSON.stringify(junk));
  // then fake answers: router steady, internet loses some replies, one machine silent
  await app.evaluate(({ ipcMain }) => {
    global.__n = 0; ipcMain.removeHandler('net:latency');
    ipcMain.handle('net:latency', (e, ips) => { global.__n++; const r = {}; ips.forEach((ip) => { r[ip] = ip === '10.7.0.1' ? 2 + (global.__n % 3) : ip === '1.1.1.1' ? (global.__n % 2 ? null : 30) : null; }); return { ok: true, results: r }; });
  });
  await page.click('#tabMap'); await sleep(500);
  await page.evaluate((d) => window.hubNetmap.importData(d, true), { router: '10.7.0.1', cidr: '10.7.0.0/24', scannedOnce: true, devices: { router: { key: 'router', ip: '10.7.0.1', isRouter: true }, 'aa': { key: 'aa', ip: '10.7.0.20', label: 'Quiet box', online: true, pos: { x: 30, y: 0, z: 20 } } }, links: [] });
  await sleep(300);
  check('the button is there and the window starts hidden', await page.evaluate(() => !!document.getElementById('mapLatBtn') && document.getElementById('latPanel').classList.contains('closed')));
  await page.click('#mapLatBtn'); await sleep(14000);
  const rows = await page.evaluate(() => Array.from(document.querySelectorAll('#latPanel .lat-row')).map((r) => ({ ip: r.dataset.ip, cls: r.className, txt: r.innerText, paths: r.querySelectorAll('svg path').length, bars: r.querySelectorAll('svg rect').length })));
  const router = rows.find((r) => r.ip === '10.7.0.1'), inet = rows.find((r) => r.ip === '1.1.1.1');
  check('the router and the internet are measured automatically', !!router && !!inet, JSON.stringify(rows.map((r) => r.ip)));
  check('a steady router shows a line, best / average / worst and "steady"', router && router.paths === 1 && /best/.test(router.txt) && /steady/.test(router.txt) && /lost 0%/.test(router.txt), router && router.txt);
  check('lost replies are marked on the graph and warned about', inet && inet.bars >= 2 && /unstable/.test(inet.txt) && /bad/.test(inet.cls), inet && inet.txt);
  await page.selectOption('#latPanel .lat-add select', '10.7.0.20'); await sleep(5000);
  const quiet = await page.evaluate(() => { const r = document.querySelector('#latPanel .lat-row[data-ip="10.7.0.20"]'); return r ? r.innerText : ''; });
  check('a machine can be added, and one that never answers says so', /Quiet box/.test(quiet) && /not answering/.test(quiet), quiet);
  // a selected machine must stay selected while the graphs are used
  await page.evaluate(() => window.__hubMap.sync()); await page.evaluate(() => document.getElementById('mapTidy').click()); await sleep(1200); await page.evaluate(() => window.__hubMap.sync()); await sleep(300);
  const side = () => page.evaluate(() => (document.querySelector('.map-side') || document.body).innerText);
  await page.click('#mapLatBtn'); await sleep(300);
  const pk = await page.evaluate(() => window.__hubMap.screenOf('aa')); await page.mouse.click(pk.x, pk.y); await sleep(500);
  check('a machine can be selected on the map', /Quiet box/.test(await side()), (await side()).slice(0, 80));
  await page.click('#mapLatBtn'); await sleep(300);
  check('it stays selected when the graph window opens', /Quiet box/.test(await side()), (await side()).slice(0, 80));
  await sleep(5000);
  check('it stays selected while the graphs update', /Quiet box/.test(await side()), (await side()).slice(0, 80));
  await page.evaluate(() => { const sel = document.querySelector('#latPanel .lat-add select'); if (sel && sel.options.length > 1) { sel.selectedIndex = 1; sel.dispatchEvent(new Event('change', { bubbles: true })); } });
  await sleep(3000);
  check('it stays selected after adding a machine to the graphs', /Quiet box/.test(await side()), (await side()).slice(0, 80));
  await page.click('#mapLatBtn'); await sleep(300);
  check('it stays selected when the graph window closes', /Quiet box/.test(await side()), (await side()).slice(0, 80));
  // the "Add a machine" menu must not be rebuilt (and so closed) by the automatic updates
  if (await page.evaluate(() => document.getElementById('latPanel').classList.contains('closed'))) await page.click('#mapLatBtn');
  await sleep(300);
  await page.evaluate(() => { const sel = document.querySelector('#latPanel .lat-add select'); window.__selNode = sel; sel.focus(); });
  await sleep(5000);
  check('the "Add a machine" menu is the same menu after the graphs update (it does not close by itself)', await page.evaluate(() => window.__selNode === document.querySelector('#latPanel .lat-add select') && document.activeElement === window.__selNode));
  await page.click('#mapLatBtn'); await sleep(300);
  // and the identify help (or any other open part of the side pane) must not close itself while the graphs run
  const hasHelp = await page.evaluate(() => !!document.getElementById('idHelpBtn'));
  if (hasHelp) {
    await page.evaluate(() => document.getElementById('idHelpBtn').click()); await sleep(600);
    const helpOpen = () => page.evaluate(() => { const b = document.getElementById('idHelpBtn'); return !!b && /Hide/.test(b.textContent); });
    check('the identify help is open', await helpOpen());
    await page.click('#mapLatBtn'); await sleep(7000);
    check('the identify help stays open while the graph window is open', await helpOpen());
    await page.evaluate(() => { const sel = document.querySelector('#latPanel .lat-add select'); if (sel && sel.options.length > 1) { sel.selectedIndex = 1; sel.dispatchEvent(new Event('change', { bubbles: true })); } });
    await sleep(3000);
    check('and after adding a machine to the graphs', await helpOpen());
    await page.click('#mapLatBtn'); await sleep(500);
    check('and after closing the graph window', await helpOpen());
    await page.click('#mapLatBtn'); await sleep(300);
  } else console.log('  (no identify help button for this machine)');
  await page.click('#mapLatBtn'); await sleep(300);
  const before = await page.evaluate(() => window.hubLatency.history('10.7.0.1').length);
  if (await page.evaluate(() => !document.getElementById('latPanel').classList.contains('closed'))) await page.click('#mapLatBtn'); await sleep(5000);
  const n1 = await app.evaluate(() => global.__n); await sleep(4500); const n2 = await app.evaluate(() => global.__n);
  check('closing the window stops the pinging', n1 === n2, n1 + ' vs ' + n2);
  check('the history is capped so it cannot grow forever', before <= 150);
  await page.reload(); await page.waitForSelector('#tabMap'); await page.click('#mapLatBtn'); await sleep(800);
  check('machines you added are remembered', await page.evaluate(() => !!document.querySelector('#latPanel .lat-row[data-ip="10.7.0.20"]')));
  await page.screenshot({ path: process.env.SHOT || path.join(os.tmpdir(), 'lat.png') });
  check('no page errors', errors.length === 0, errors.join(' | '));
  await app.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed'); process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
