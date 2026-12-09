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
