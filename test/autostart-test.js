'use strict';
//   xvfb-run -a node test/autostart-test.js
// "Start when the computer starts". On Linux the launcher file is really written (into a temporary folder here); the Windows and macOS
// part uses the system's own login list, which cannot be checked on this test machine.
const path = require('path'), fs = require('fs'), os = require('os');
const { _electron } = require(process.env.PLAYWRIGHT_DIR || '/home/claude/.npm-global/lib/node_modules/playwright');
const ROOT = path.join(__dirname, '..');
let passed = 0, failed = 0;
function check(n, ok, d) { if (ok) { passed++; console.log('  ok    ' + n); } else { failed++; console.log('  FAIL  ' + n + (d !== undefined ? '   -> ' + d : '')); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-ud-')), ad = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-dir-'));
  const file = path.join(ad, 'dashboard-hub.desktop');
  const launch = async (extra) => { const app = await _electron.launch({ executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'), env: Object.assign({}, process.env, { DASHBOARD_HUB_AUTOSTART_DIR: ad }), args: [ROOT, '--no-sandbox', '--user-data-dir=' + ud].concat(extra || []) }); const page = await app.firstWindow(); await page.waitForLoadState('domcontentloaded'); await sleep(800); return { app, page }; };
  const saved = () => { try { return JSON.parse(fs.readFileSync(path.join(ud, 'settings.json'), 'utf8')); } catch (e) { return {}; } };
  let { app, page } = await launch(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
  await page.click('#settingsBtn'); await sleep(400);
  check('the menu has both start-up options, switched off', await page.evaluate(() => !document.getElementById('autoStartCheck').checked && !document.getElementById('startHiddenCheck').checked && document.getElementById('startHiddenCheck').disabled));
  check('no launcher exists at first', !fs.existsSync(file));
  await page.evaluate(() => document.getElementById('autoStartCheck').click()); await sleep(500);
  const f1 = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  check('ticking it writes the start-up launcher', /\[Desktop Entry\]/.test(f1) && /^Exec=".+"$/m.test(f1) && !/--hidden/.test(f1) && /Name=Dashboard Hub/.test(f1), f1);
  check('it is remembered in the settings', saved().autoStart === true && saved().startHidden === false, JSON.stringify(saved()));
  check('the "out of sight" box becomes usable', await page.evaluate(() => !document.getElementById('startHiddenCheck').disabled));
  await page.evaluate(() => document.getElementById('startHiddenCheck').click()); await sleep(700);
  const f2 = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const msgs = await page.textContent('#settingsMsg');
  if (/tray icon/.test(msgs) && /would not give/.test(msgs)) { console.log('  note  this test machine has no tray, so the out-of-sight option was (correctly) refused: ' + msgs.slice(0, 80)); check('without a tray the out-of-sight option is refused and nothing changes', !/--hidden/.test(f2) && saved().startHidden === false); }
  else {
    check('out of sight adds --hidden to the launcher', /Exec=".+" --hidden/.test(f2), f2);
    check('out of sight also turns on keep-running-in-the-tray', saved().closeToTray === true && saved().startHidden === true && await page.evaluate(() => document.getElementById('trayCheck').checked), JSON.stringify(saved()));
  }
  await page.evaluate(() => document.getElementById('autoStartCheck').click()); await sleep(500);
  check('unticking removes the launcher and the options', !fs.existsSync(file) && saved().autoStart === false && saved().startHidden === false, JSON.stringify(saved()));
  await app.close(); await sleep(600);
  // a start-up launch (--hidden) with out-of-sight switched on keeps the window out of sight when a tray exists
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ autoStart: true, startHidden: true, closeToTray: true, gpu: true, theme: 'auto' }));
  ({ app, page } = await launch(['--hidden']));
  let st = await app.evaluate(({ BrowserWindow, app: a }) => ({ visible: BrowserWindow.getAllWindows()[0].isVisible(), tray: !!a.hubTray }));
  check('started by the computer with out-of-sight on: the window stays hidden when the tray icon exists', st.visible === !st.tray, JSON.stringify(st));
  check('the start-up launcher is refreshed by itself at start', fs.existsSync(file));
  await app.close(); await sleep(600);
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ autoStart: true, startHidden: false, closeToTray: false, gpu: true, theme: 'auto' }));
  ({ app, page } = await launch(['--hidden']));
  st = await app.evaluate(({ BrowserWindow }) => ({ visible: BrowserWindow.getAllWindows()[0].isVisible() }));
  check('started at login with out-of-sight OFF: the window shows normally', st.visible === true, JSON.stringify(st));
  await app.close(); await sleep(600);
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ autoStart: false, startHidden: true, closeToTray: true, gpu: true, theme: 'auto' }));
  ({ app, page } = await launch(['--hidden']));
  st = await app.evaluate(({ BrowserWindow }) => ({ visible: BrowserWindow.getAllWindows()[0].isVisible() }));
  check('a stray --hidden when start-with-computer is off does not hide the window', st.visible === true, JSON.stringify(st));
  check('no page errors', errors.length === 0, errors.join(' | '));
  await app.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed'); process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
