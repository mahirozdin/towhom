// SPDX-License-Identifier: AGPL-3.0-only
// Web Content Security Policy of the client shell (P6.03, I-03, ADR-0013). `connect-src` names only the ToWhom
// backend: 'self' (same-origin /api prefix) plus, when the web app is built against a backend on another origin,
// that origin over HTTPS and WSS. A fetch, WebSocket or EventSource to any other host (a mail provider included)
// is refused by the browser. Pure string logic: vite.config.ts injects the result into index.html.

/** Backend origins the page may connect to; empty = same origin only. */
export interface CspBackend {
  /** e.g. https://mail.example.org */
  httpOrigin: string;
  /** e.g. wss://mail.example.org */
  wsOrigin: string;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** True for a host that never leaves the machine (development and verify:smoke may use plain HTTP there). */
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK.has(hostname.toLowerCase());
}

/**
 * Parses a build-time backend origin (TOWHOM_BACKEND_ORIGIN). Empty/undefined = same origin. HTTPS only, except a
 * loopback host for development; no path, query, fragment or credentials. Throws on anything else so a bad build
 * configuration fails the build instead of shipping a loose policy.
 */
export function cspBackendFromOrigin(origin: string | undefined): CspBackend | undefined {
  const raw = (origin ?? '').trim();
  if (raw === '') return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`backend origin is not a URL: ${raw}`);
  }
  const secure = url.protocol === 'https:';
  if (!secure && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    throw new Error(`backend origin must be https (plain http only on loopback): ${raw}`);
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error(`backend origin must be a bare origin without path, query, fragment or credentials: ${raw}`);
  }
  return { httpOrigin: url.origin, wsOrigin: `${secure ? 'wss' : 'ws'}://${url.host}` };
}

export interface CspOptions {
  backend?: CspBackend | undefined;
  /** Vite dev server: allows the inline React Refresh preamble. Never set for a build. */
  dev?: boolean;
}

/** `connect-src` sources: 'self' plus the configured backend origins. Nothing else. */
export function connectSources(backend?: CspBackend): string[] {
  return backend ? ["'self'", backend.httpOrigin, backend.wsOrigin] : ["'self'"];
}

/** The full policy as one meta/header value. */
export function contentSecurityPolicy(options: CspOptions = {}): string {
  const script = ["'self'", "'wasm-unsafe-eval'"]; // sqlite-wasm compiles its module (ADR-0002)
  if (options.dev) script.push("'unsafe-inline'");
  const directives: [string, string[]][] = [
    ['default-src', ["'self'"]],
    ['script-src', script],
    ['worker-src', ["'self'", 'blob:']],
    ['style-src', ["'self'", "'unsafe-inline'"]], // design tokens are one runtime <style> element (P4.09)
    ['img-src', ["'self'", 'data:', 'blob:']],
    ['font-src', ["'self'"]],
    ['connect-src', connectSources(options.backend)],
    ['frame-src', ["'self'", 'blob:']],
    ['object-src', ["'none'"]],
    ['base-uri', ["'self'"]],
    ['form-action', ["'none'"]],
  ];
  return directives.map(([name, values]) => `${name} ${values.join(' ')}`).join('; ');
}

// P16.21 (I-03, ADR-0013): a shipped mobile build reaches the custom server the user chose. Capacitor serves the
// bundled index.html as is (no shell can rewrite it without native code, I-01), so a mobile build carries no static
// CSP meta: its first <head> element is a classic script (CSP_BOOT_PATH) that writes the policy before anything else
// parses or runs. That policy is this build's policy plus at most two admitted server origins — the one remembered
// after a passed handshake (localStorage ADMITTED_SERVER_KEY) and the one being checked (sessionStorage
// ADMIT_TRIAL_KEY, survives the one reload, not a restart) — each only when it is an exact https origin (plain http
// only on loopback), over https + wss and nothing else. A failure inside the script still writes the build's policy.

/** localStorage key: the custom server origin remembered after its handshake passed. */
export const ADMITTED_SERVER_KEY = 'towhom.csp.server';
/** sessionStorage key: the custom server origin being checked (admitted for the next load of this tab). */
export const ADMIT_TRIAL_KEY = 'towhom.csp.trial';
/** Path of the boot script that writes a mobile build's policy. */
export const CSP_BOOT_PATH = '/csp-boot.js';

const MAX_ORIGIN = 2048;
const HOST_SOURCE = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/;

/** The value itself when it is an exact, canonical https origin (http only on loopback) usable as a CSP source. */
export function admissibleServerOrigin(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ORIGIN) return null;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHost(u.hostname))) return null;
  if (u.username !== '' || u.password !== '' || !HOST_SOURCE.test(u.hostname)) return null;
  return u.origin === value ? value : null;
}

/** `connect-src` sources of an admitted origin: that origin plus its socket form (https → wss, http → ws). */
export function admittedSources(origin: string): string[] {
  const u = new URL(origin);
  return [u.origin, `${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}`];
}

type PageDocument = { querySelector?(selector: string): { getAttribute(n: string): string | null } | null } | undefined;

/** The policy the page carries in its CSP meta; null when it has none (nothing restricts its connections). */
export function pagePolicy(doc: PageDocument): string | null {
  return doc?.querySelector?.('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? null;
}

/** `connect-src` sources of the policy the page carries (its CSP meta); empty when it has none. */
export function pageConnectSources(doc: PageDocument): string[] {
  const d = (pagePolicy(doc) ?? '').split(';').map((s) => s.trim().split(/\s+/))
    .find((s) => s[0]?.toLowerCase() === 'connect-src');
  return d ? d.slice(1) : [];
}

/**
 * Source of the mobile boot script: writes `contentSecurityPolicy(options)` plus the admitted origins as the first
 * <head> element. Plain ES5, no imports: it runs before the app bundle. Its origin check mirrors
 * admissibleServerOrigin (tests hold both to the same cases).
 */
export function cspBootScript(options: CspOptions = {}): string {
  const policy = contentSecurityPolicy(options);
  return `// SPDX-License-Identifier: AGPL-3.0-only
// ToWhom mobile page policy (P16.21, I-03): the build's CSP plus the admitted server origins. Generated by csp.ts.
(function () {
  'use strict';
  var policy = ${JSON.stringify(policy)};
  var loopback = { 'localhost': 1, '127.0.0.1': 1, '[::1]': 1 };
  function admissible(v) {
    if (typeof v !== 'string' || v.length === 0 || v.length > ${MAX_ORIGIN}) return null;
    var u;
    try { u = new URL(v); } catch (e) { return null; }
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback[u.hostname] === 1)) return null;
    if (u.username !== '' || u.password !== '' || !${HOST_SOURCE.toString()}.test(u.hostname)) return null;
    return u.origin === v ? v : null;
  }
  function read(store, key) {
    try { return store ? store.getItem(key) : null; } catch (e) { return null; }
  }
  var extra = [];
  try {
    var seen = {};
    var found = [read(window.localStorage, ${JSON.stringify(ADMITTED_SERVER_KEY)}), read(window.sessionStorage, ${JSON.stringify(ADMIT_TRIAL_KEY)})];
    for (var i = 0; i < found.length; i++) {
      var o = admissible(found[i]);
      if (o === null || seen[o] === 1) continue;
      seen[o] = 1;
      var u = new URL(o);
      extra.push(u.origin, (u.protocol === 'https:' ? 'wss' : 'ws') + '://' + u.host);
    }
  } catch (e) {
    extra = [];
  }
  var parts = policy.split('; ');
  for (var j = 0; j < parts.length; j++) {
    if (parts[j].split(' ')[0] === 'connect-src' && extra.length > 0) parts[j] = parts[j] + ' ' + extra.join(' ');
  }
  var meta = document.createElement('meta');
  meta.setAttribute('http-equiv', 'Content-Security-Policy');
  meta.setAttribute('content', parts.join('; '));
  document.head.insertBefore(meta, document.head.firstChild);
})();
`;
}
