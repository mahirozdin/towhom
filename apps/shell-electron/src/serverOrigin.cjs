// SPDX-License-Identifier: AGPL-3.0-only
// The server address the user chose, admitted into the page CSP (P16 review r1; P16.04 "official apps", ADR-0013,
// I-03). The client build's CSP meta names only its own backend in connect-src, so a shipped desktop app could not
// reach a self-hosted server the user enters on the sign-in screen. The renderer asks the shell to admit exactly that
// origin (IPC `server:admit`); the main process validates it (an exact https origin, plain http only on loopback),
// keeps it in the profile directory and adds it — over https and wss, nothing else — to connect-src of index.html
// when it serves the page. A CSP cannot be widened in a loaded page, so a newly admitted origin takes effect after
// one reload ('reload'); the page that already carries it gets 'ready'. One admitted origin at a time; '' (the
// official backend, already in the build's policy) clears it.
// P16 review r2: admitting is only for the check; the origin is remembered (IPC `server:commit`) once the client's
// handshake passed and it saved the address, so a failed check never displaces the working server from the CSP.
'use strict';
const path = require('node:path');

const ORIGIN_FILE = 'server-origin.json';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_ORIGIN = 2048;
const CSP_META = /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]*)(")/i;

/** The value itself when it is an exact, already-canonical https origin (http only on loopback), else null. */
function serverOriginFrom(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ORIGIN) return null;
  let u;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) return null;
  if (u.username !== '' || u.password !== '') return null;
  // a CSP host-source: DNS labels (punycode) or a bracketed IPv6 address, never a wildcard or another token
  if (!/^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/.test(u.hostname)) return null;
  // `origin` is the canonical scheme://host[:port]: a path, query, other spelling or extra token never matches it
  return u.origin === value ? value : null;
}

const decode = (s) => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const encode = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** index.html with `origin` (https + wss, or http + ws on loopback) added to its CSP meta's connect-src. */
function admitInCsp(html, origin) {
  if (serverOriginFrom(origin) === null) return html;
  const m = CSP_META.exec(html);
  if (!m) return html;
  const directives = decode(m[2]).split(';').map((d) => d.trim());
  const i = directives.findIndex((d) => d.split(/\s+/)[0].toLowerCase() === 'connect-src');
  if (i < 0) return html;
  const u = new URL(origin);
  directives[i] = `${directives[i]} ${u.origin} ${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}`;
  return html.slice(0, m.index) + m[1] + encode(directives.join('; ')) + m[3] + html.slice(m.index + m[0].length);
}

/**
 * Per-profile admission over the profile directory `dir`. Two origins at most reach the page: the remembered one
 * (`commit(value)` after the client's handshake passed and it saved the address; kept in the profile directory, ''
 * = the official backend, none) and the one being checked (`admit(value)`; in memory only, so a check that fails —
 * nothing committed — never survives a restart and never displaces the remembered server, P16 review r2).
 * `serveIndex(html)` gives the page to serve (and records which origins it carries); `admit` says whether the page
 * loaded now already reaches the origin ('ready') or needs one reload ('reload'). A refused value throws and
 * changes nothing.
 */
function createServerAdmission({ fs, dir }) {
  const file = path.join(dir, ORIGIN_FILE);
  let served = [];
  let trial = null;
  const load = () => {
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      return serverOriginFrom(v && v.origin);
    } catch {
      return null;
    }
  };
  const save = (origin) => {
    if (origin === null) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ origin }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const valid = (value) => {
    const origin = serverOriginFrom(value);
    if (origin === null) throw new Error('server origin must be an exact https origin (plain http only on loopback)');
    return origin;
  };
  return {
    serveIndex(html) {
      const kept = load();
      served = [...new Set([kept, trial].filter((o) => o !== null))];
      return served.reduce((page, origin) => admitInCsp(page, origin), html);
    },
    admit(value) {
      if (value === '') {
        trial = null;
        return 'ready';
      }
      const origin = valid(value);
      trial = origin === load() ? null : origin;
      return served.includes(origin) ? 'ready' : 'reload';
    },
    commit(value) {
      const origin = value === '' ? null : valid(value);
      save(origin);
      if (trial === origin) trial = null;
    },
  };
}

module.exports = { ORIGIN_FILE, serverOriginFrom, admitInCsp, createServerAdmission };
