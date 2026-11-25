/**
 * Small headless-Chrome helper shared by the *-check.js scripts that log in and read pages (DevTools protocol, no packages).
 * startChrome() -> { send, nav, js, shot, login, close }. js(code) runs an async function body in the page and returns its value.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sleep = ms => new Promise(r => setTimeout(r, ms));

const CALL_TIMEOUT_MS = Number(process.env.CDP_TIMEOUT_MS) || 120000;

async function startChrome(W = 1400, H = 900) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-chrome-'));
  const port = 9300 + Math.floor(Math.random() * 500);
  const proc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--ignore-certificate-errors', `--window-size=${W},${H}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  let targets;
  for (let i = 0; i < 300 && !(targets && targets.some(t => t.type === 'page')); i++) { await sleep(200); try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); } catch { /* not up yet */ } }
  const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r));
  // a Chrome that dies (memory pressure on a busy machine) must not end the check silently with a good exit code
  ws.addEventListener('close', () => { if (!closing) { console.log('FAIL Chrome closed the connection: the browser died (machine too busy?); nothing after this point ran'); process.exit(2); } });
  let closing = false;
  let id = 0; const pending = new Map();
  ws.addEventListener('message', m => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } });
  // every call has a time limit: a Chrome that has died or hangs (a busy machine) fails the check instead of leaving it waiting for ever
  const send = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id;
    const timer = setTimeout(() => { pending.delete(i); rej(new Error(`no answer from Chrome to ${method} in ${CALL_TIMEOUT_MS / 1000}s`)); }, CALL_TIMEOUT_MS);
    pending.set(i, d => { clearTimeout(timer); return d.error ? rej(new Error(JSON.stringify(d.error))) : res(d.result); });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  // this Chrome is killed with this script (also when the script is stopped), so a stopped check leaves no browser behind and nobody else's is touched
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { try { proc.kill(); } catch { /* gone */ } process.exit(1); });
  process.once('exit', () => { try { proc.kill(); } catch { /* gone */ } });
  const c = {
    send,
    port,
    async nav(url) { await send('Page.navigate', { url }); await sleep(1500); for (let i = 0; i < 40; i++) { if (await c.js('return document.readyState').catch(() => '') === 'complete') break; await sleep(250); } },
    async js(code) {
      const r = await send('Runtime.evaluate', { expression: `(async()=>{${code}})()`, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'js error');
      return r.result.value;
    },
    async shot(file) { const s = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); },
    async login(base, email, password) {
      await c.nav(`${base}/login.php`);
      await c.js(`document.getElementById('email').value = ${JSON.stringify(email)}; document.getElementById('password').value = ${JSON.stringify(password)};
        const b = [...document.querySelectorAll('button[type=submit]')].find(x => /login/i.test(x.textContent)); setTimeout(() => b.click(), 50); return 0`);
      // wait for the page after the login (a busy machine needs more than a fixed pause)
      await sleep(2500);
      for (let i = 0; i < 60 && /login\.php/.test(await c.js('return location.href').catch(() => 'login.php')); i++) await sleep(500);
    },
    async close() { closing = true; try { ws.close(); } catch { /* */ } proc.kill(); await sleep(1500); try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { /* the profile folder is left for the system to clear */ } },
  };
  return c;
}

/**
 * A sandboxed frame lives in its own process, so it is a debugging target of its own (it is not in Page.getFrameTree). Waits until a frame whose
 * url matches `pattern` exists in the browser on `port`, and gives { eval(expression), close() } to run code inside it.
 */
async function attachFrame(port, pattern, timeoutMs = 60000) {
  let target = null;
  for (let t = 0; t < timeoutMs && !target; t += 500) {
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(x => x.type === 'iframe' && pattern.test(x.url)) || null; } catch { /* retry */ }
    if (!target) await sleep(500);
  }
  if (!target) return null;
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(resolve => ws.addEventListener('open', resolve));
  let counter = 0; const waiting = new Map();
  ws.addEventListener('message', m => { const d = JSON.parse(m.data); if (waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } });
  return {
    eval: expression => new Promise(resolve => { const id = ++counter; waiting.set(id, resolve); ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); }).then(d => d.result && d.result.result && d.result.result.value),
    close: () => ws.close(),
  };
}

/** The sysadmin's switch of the HTML tools feature (config custom_html_tools_enabled, off on a fresh install): the checks that need the tools turn it on first. */
async function setHtmlToolsSwitch(c, on) {
  return c.js(`const r = await fetch('/api/v2/config', { method: 'PATCH', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content }, body: JSON.stringify({ custom_html_tools_enabled: ${on ? "'1'" : "'0'"} }) }); return r.status`);
}

/** Removes the tools that an earlier, interrupted run of a check left behind (names with "check" or "driver") and switches the bundled tools off, so that a run starts from a known registry. */
async function cleanHtmlToolTestData(c) {
  return c.js(`const h = { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content };
    const list = await (await fetch('/api/v2/html_tools', { credentials: 'same-origin' })).json(); let n = 0;
    for (const t of Array.isArray(list) ? list : []) if (/(check|driver)/i.test(t.name) && !/bundled/i.test(t.name)) { await fetch('/api/v2/html_tools/' + t.id, { method: 'DELETE', credentials: 'same-origin', headers: h }); n++; }
    // the bundled tools start every run switched off (an interrupted run may have left one on)
    for (const t of Array.isArray(list) ? list : []) if (/bundled/i.test(t.name) && t.enabled === 1) await fetch('/api/v2/html_tools/' + t.id, { method: 'PATCH', credentials: 'same-origin', headers: h, body: JSON.stringify({ enabled: 0 }) });
    return n`);
}

module.exports = { startChrome, sleep, attachFrame, setHtmlToolsSwitch, cleanHtmlToolTestData };
