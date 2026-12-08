// SPDX-License-Identifier: AGPL-3.0-only
// G-08 click-through: the real page in headless Chromium over CDP. Typed input goes through Input.insertText,
// buttons are clicked; every request the page makes is recorded and must stay on the loopback server.
// Chromium: CHROME_PATH, else google-chrome/chromium on PATH, else the newest Playwright Chromium.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../scripts/serve.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  for (const c of ['google-chrome', 'chromium', 'chromium-browser']) {
    try { return execFileSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).trim(); } catch { /* next */ }
  }
  const pw = join(homedir(), '.cache', 'ms-playwright');
  const dirs = existsSync(pw) ? readdirSync(pw).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1])) : [];
  for (const d of dirs.reverse()) {
    const bin = join(pw, d, 'chrome-linux64', 'chrome');
    if (existsSync(bin)) return bin;
  }
  return null;
}

let server, chrome, profile, port;
const requests = [];

before(async () => {
  const bin = findChrome();
  assert.ok(bin, 'no Chrome/Chromium found (set CHROME_PATH)');
  server = await startServer(0);
  // Chromium's singleton socket must fit the 108-byte Unix socket path limit: short profile and TMPDIR in /tmp.
  profile = mkdtempSync('/tmp/towhom-g08-');
  chrome = spawn(bin, ['--headless=new', '--no-sandbox', '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore', env: { ...process.env, TMPDIR: '/tmp' } });
  const portFile = join(profile, 'DevToolsActivePort');
  const deadline = Date.now() + 30000;
  while (!existsSync(portFile) || !readFileSync(portFile, 'utf8').includes('\n')) {
    if (Date.now() > deadline) throw new Error('Chromium did not open its DevTools port');
    await sleep(100);
  }
  port = readFileSync(portFile, 'utf8').split('\n')[0].trim();
});

after(async () => {
  chrome?.kill('SIGKILL');
  await server?.close();
  if (profile) rmSync(profile, { recursive: true, force: true });
});

async function openPage(query) {
  const target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP websocket failed')); });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data));
    if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) p.rej(new Error(msg.error.message)); else p.res(msg.result);
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Network.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url: server.url + query });
  const page = {
    evaluate,
    // During navigation the document can be briefly missing; that reads as "no screen yet".
    screen: () => evaluate("document.documentElement?.dataset.screen || ''").catch(() => ''),
    async waitScreen(want) {
      const end = Date.now() + 10000;
      let got;
      while ((got = await page.screen()) !== want) { if (Date.now() > end) throw new Error(`screen ${got}, want ${want}`); await sleep(50); }
    },
    async click(selector) {
      const ok = await evaluate(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); if (!b) return false; b.click(); return true; })()`);
      assert.ok(ok, `no element ${selector} on ${await page.screen()}`);
    },
    async type(selector, text) {
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
      await send('Input.insertText', { text });
    },
    text: () => evaluate('document.getElementById("app").innerText'),
    close: async () => { ws.close(); await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`); },
  };
  await page.waitScreen('email');
  return page;
}

test('English happy path: every step is clickable, wrong input is explained, the log holds no secret', async () => {
  const p = await openPage('?lang=en');
  assert.equal(await p.evaluate('document.documentElement.lang'), 'en');
  assert.match(await p.text(), /Step 1 of 6/);
  await p.type('#email', 'ada');
  await p.click('[data-action=continue]');
  assert.match(await p.text(), /Enter a full email address/);
  assert.equal(await p.evaluate('document.activeElement.id'), 'email');
  await p.evaluate('document.getElementById("email").value = ""');
  await p.type('#email', 'ada.lovelace@gmail.com');
  await p.click('[data-action=continue]');
  await p.waitScreen('advancedProtection');
  assert.equal(await p.evaluate('document.activeElement.tagName'), 'H1');
  await p.click('[data-answer=no]');
  await p.waitScreen('twoStep');
  await p.click('[data-answer=no]');
  await p.waitScreen('enableTwoStep');
  // "cannot" is a Workspace-only answer.
  assert.equal(await p.evaluate('!!document.querySelector("[data-answer=cannot]")'), false);
  assert.equal(await p.evaluate('document.querySelector("[data-link=twoStep]").href'), 'https://myaccount.google.com/signinoptions/twosv');
  await p.click('[data-answer=done]');
  await p.waitScreen('createPassword');
  assert.equal(await p.evaluate('document.querySelectorAll("#app ol li").length'), 3);
  assert.equal(await p.evaluate('document.querySelector("[data-link=appPasswords]").target'), '_blank');
  await p.click('[data-answer=created]');
  await p.waitScreen('storageNote');
  assert.equal(await p.evaluate('!!document.querySelector("input")'), false, 'no password field before the storage note is accepted');
  assert.match(await p.text(), /never stored on this device/);
  await p.click('[data-answer=accept]');
  await p.waitScreen('enterPassword');
  assert.equal(await p.evaluate('document.getElementById("app-password").type'), 'password');
  await p.type('#app-password', 'MyGooglePassword1!');
  await p.click('[data-action=continue]');
  assert.match(await p.text(), /looks like your Google account password/);
  await p.evaluate('document.getElementById("app-password").value = ""');
  await p.type('#app-password', 'abcd efgh ijkl mnop');
  await p.click('[data-action=continue]');
  await p.waitScreen('done');
  await p.click('[data-action=copy-log]');
  const log = JSON.parse(await p.evaluate('document.getElementById("session-log").textContent'));
  assert.equal(log.result, 'done');
  assert.equal(log.kind, 'personal');
  assert.equal(log.errors, 2);
  assert.deepEqual(log.steps.map((s) => s.screen), ['email', 'advancedProtection', 'twoStep', 'enableTwoStep', 'createPassword', 'storageNote', 'enterPassword', 'done']);
  const raw = JSON.stringify(log);
  for (const leak of ['lovelace', 'gmail', 'abcd', 'MyGoogle']) assert.ok(!raw.includes(leak), leak);
  await p.close();
});

test('Advanced Protection ends with an explanation and a restart', async () => {
  const p = await openPage('?lang=en');
  await p.type('#email', 'ada@gmail.com');
  await p.click('[data-action=continue]');
  await p.waitScreen('advancedProtection');
  await p.click('[data-answer=yes]');
  await p.waitScreen('blockedAdvancedProtection');
  assert.match(await p.text(), /cannot create app passwords/);
  await p.click('[data-answer=restart]');
  await p.waitScreen('email');
  await p.close();
});

test('Workspace without an App passwords page gets the admin message; back works', async () => {
  const p = await openPage('?lang=en');
  await p.type('#email', 'ada@example.com.tr');
  await p.click('[data-action=continue]');
  await p.waitScreen('advancedProtection');
  await p.click('[data-answer=no]');
  await p.waitScreen('twoStep');
  await p.click('[data-answer=yes]');
  await p.waitScreen('createPassword');
  await p.click('[data-action=back]');
  await p.waitScreen('twoStep');
  await p.click('[data-answer=yes]');
  await p.waitScreen('createPassword');
  await p.click('[data-answer=missing]');
  await p.waitScreen('blockedAdmin');
  assert.match(await p.evaluate('document.getElementById("admin-message").textContent'), /allow 2-Step Verification, app passwords and IMAP access for my account/);
  await p.close();
});

test('Turkish page: Turkish strings on every screen of the main path', async () => {
  const p = await openPage('?lang=tr');
  assert.equal(await p.evaluate('document.documentElement.lang'), 'tr');
  assert.equal(await p.evaluate('document.title'), 'Gmail bağla');
  assert.match(await p.text(), /Adım 1 \/ 6/);
  await p.type('#email', 'ayşe@gmail.com');
  await p.click('[data-action=continue]');
  await p.waitScreen('advancedProtection');
  assert.match(await p.text(), /Gelişmiş Koruma/);
  await p.click('[data-answer=no]');
  await p.waitScreen('twoStep');
  assert.match(await p.text(), /2 Adımlı Doğrulama açık mı/);
  await p.click('[data-answer=yes]');
  await p.click('[data-answer=created]');
  await p.waitScreen('storageNote');
  assert.match(await p.text(), /Bu cihazda asla saklanmaz/);
  await p.click('[data-answer=accept]');
  await p.waitScreen('enterPassword');
  await p.type('#app-password', 'abcd efgh ijkl');
  await p.click('[data-action=continue]');
  assert.match(await p.text(), /tam 16 harftir/);
  await p.close();
});

test('no request left the loopback server', () => {
  assert.ok(requests.length > 0, 'requests were recorded');
  const foreign = requests.filter((u) => !u.startsWith(server.url) && u !== 'about:blank');
  assert.deepEqual(foreign, []);
});
