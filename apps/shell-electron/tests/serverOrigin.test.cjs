// SPDX-License-Identifier: AGPL-3.0-only
// P16 review r1 (P16.04 "official apps", ADR-0013, I-03): the shipped desktop app reaches the server address the user
// chose. The page CSP's connect-src names only the build's backend, so the shell admits exactly the chosen origin
// (src/serverOrigin.cjs): validated in the main process, kept per profile, added to the CSP of index.html when the
// shell serves it; nothing else is ever added.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const so = require('../src/serverOrigin.cjs');

// The meta Vite writes (attribute quotes HTML-escaped as &#39;).
const q = (s) => s.replace(/'/g, '&#39;');
const CSP = q("default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; frame-src 'self' blob:; form-action 'none'");
const HTML = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${CSP}"><title>x</title></head><body></body></html>`;

function connectSrc(html) {
  const m = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/);
  const policy = m[1].replace(/&#39;/g, "'");
  return policy.split(';').map((d) => d.trim().split(/\s+/)).find((d) => d[0] === 'connect-src').slice(1);
}

test('a server origin is admitted only as an exact https origin (plain http only on loopback)', () => {
  for (const ok of ['https://mail.example.org', 'https://mail.example.org:8443', 'http://localhost:8080',
    'http://127.0.0.1:5173', 'http://[::1]:8080', 'https://xn--bcher-kva.example']) {
    assert.equal(so.serverOriginFrom(ok), ok, ok);
  }
  for (const bad of ['http://mail.example.org', 'https://mail.example.org/', 'https://mail.example.org/api',
    'https://u:p@mail.example.org', 'https://mail.example.org?x', 'https://Mail.example.org', 'wss://mail.example.org',
    'ftp://mail.example.org', 'app://towhom', "https://a.example 'unsafe-inline'", 'https://a.example;script-src *',
    'https://*.example.org', '*', '', ' https://mail.example.org', 'x'.repeat(3000), 42, null, undefined, {}]) {
    assert.equal(so.serverOriginFrom(bad), null, String(bad));
  }
});

test('index.html gets the admitted origin over https and wss in connect-src, nothing else changes', () => {
  const out = so.admitInCsp(HTML, 'https://mail.example.org:8443');
  assert.deepEqual(connectSrc(out), ["'self'", 'https://mail.example.org:8443', 'wss://mail.example.org:8443']);
  assert.equal(out, HTML.replace(q("connect-src 'self'"), `${q("connect-src 'self'")} https://mail.example.org:8443 wss://mail.example.org:8443`),
    'only connect-src differs');
  assert.deepEqual(connectSrc(so.admitInCsp(HTML, 'http://localhost:8080')), ["'self'", 'http://localhost:8080', 'ws://localhost:8080']);
  // no policy or no connect-src: nothing is added (the page keeps the build's own policy)
  const bare = '<html><head><title>x</title></head></html>';
  assert.equal(so.admitInCsp(bare, 'https://mail.example.org'), bare);
  const noConnect = HTML.replace(q("connect-src 'self'; "), '');
  assert.notEqual(noConnect, HTML);
  assert.equal(so.admitInCsp(noConnect, 'https://mail.example.org'), noConnect);
  // a value that is not an admitted origin is never written into the policy
  assert.equal(so.admitInCsp(HTML, 'https://a.example; script-src *'), HTML);
});

test('the choice is kept per profile: admit → reload once, then ready; remembered once committed', () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'towhom-origin-'));
  try {
    const admission = so.createServerAdmission({ fs, dir });
    assert.equal(connectSrc(admission.serveIndex(HTML)).length, 1, 'nothing admitted on a fresh profile');
    assert.equal(admission.admit('https://mail.example.org'), 'reload', 'the served page does not have it yet');
    assert.equal(admission.admit('https://mail.example.org'), 'reload', 'still not served');
    assert.deepEqual(connectSrc(admission.serveIndex(HTML)), ["'self'", 'https://mail.example.org', 'wss://mail.example.org']);
    assert.equal(admission.admit('https://mail.example.org'), 'ready');
    // P16 review r2: only a server the client remembered (its handshake passed) is kept across a restart
    admission.commit('https://mail.example.org');
    const again = so.createServerAdmission({ fs, dir });
    assert.deepEqual(connectSrc(again.serveIndex(HTML)), ["'self'", 'https://mail.example.org', 'wss://mail.example.org']);
    // another server replaces it once committed: only one remembered origin at a time
    assert.equal(again.admit('https://other.example.org'), 'reload');
    again.commit('https://other.example.org');
    assert.deepEqual(connectSrc(again.serveIndex(HTML)), ["'self'", 'https://other.example.org', 'wss://other.example.org']);
    // the official backend ('') needs no admission; remembering it clears the custom one for the next load
    assert.equal(again.admit(''), 'ready');
    again.commit('');
    assert.deepEqual(connectSrc(again.serveIndex(HTML)), ["'self'"]);
    // refused values change nothing
    again.admit('https://keep.example.org');
    again.commit('https://keep.example.org');
    for (const bad of ['http://mail.example.org', 'https://mail.example.org/x', '*']) {
      assert.throws(() => again.admit(bad), /server origin/);
      assert.throws(() => again.commit(bad), /server origin/);
    }
    assert.deepEqual(connectSrc(again.serveIndex(HTML)), ["'self'", 'https://keep.example.org', 'wss://keep.example.org']);
    // a tampered profile file is ignored, never written into the policy
    fs.writeFileSync(path.join(dir, so.ORIGIN_FILE), JSON.stringify({ origin: "https://a.example 'unsafe-eval'" }));
    assert.deepEqual(connectSrc(so.createServerAdmission({ fs, dir }).serveIndex(HTML)), ["'self'"]);
    fs.writeFileSync(path.join(dir, so.ORIGIN_FILE), 'not json');
    assert.deepEqual(connectSrc(so.createServerAdmission({ fs, dir }).serveIndex(HTML)), ["'self'"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P16 review r2: a server check that fails never displaces the working server from the policy', () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'towhom-origin-'));
  const A = 'https://a.example.org';
  const B = 'https://b.example.org';
  const both = ["'self'", A, 'wss://a.example.org', B, 'wss://b.example.org'];
  try {
    const first = so.createServerAdmission({ fs, dir });
    first.serveIndex(HTML);
    assert.equal(first.admit(A), 'reload');
    first.serveIndex(HTML);
    assert.equal(first.admit(A), 'ready');
    first.commit(A); // A's handshake passed: the client remembered it
    // the user tries unreachable B: the reloaded page reaches both A (still saved) and B (being checked)
    assert.equal(first.admit(B), 'reload');
    assert.deepEqual(connectSrc(first.serveIndex(HTML)), both);
    assert.equal(first.admit(B), 'ready');
    // B's handshake fails, nothing is committed; after a restart the page reaches A (the saved server), not B
    const restarted = so.createServerAdmission({ fs, dir });
    assert.deepEqual(connectSrc(restarted.serveIndex(HTML)), ["'self'", A, 'wss://a.example.org']);
    // trying the official backend and failing keeps A as well
    assert.equal(restarted.admit(''), 'ready');
    assert.deepEqual(connectSrc(so.createServerAdmission({ fs, dir }).serveIndex(HTML)), ["'self'", A, 'wss://a.example.org']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
