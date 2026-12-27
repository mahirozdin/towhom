// SPDX-License-Identifier: AGPL-3.0-only
// Hardening policy of the Electron shell (ADR-0001, .claude/rules/shells.md): pure functions, no Electron import, so
// the unit tests (tests/policy.test.cjs) check every rule without starting Electron; main.cjs applies them.
//   - renderer: contextIsolation + sandbox on, nodeIntegration off (also in workers/subframes), no <webview>;
//   - the app is bundled: served from the client build directory through the privileged app://towhom protocol,
//     never loaded from a remote URL; path traversal out of that directory is refused;
//   - navigation is locked to the app origin; new windows are denied; only http(s)/mailto links leave the app, and
//     only to the OS handler;
//   - permissions: only what the client uses (notifications, persistent storage, clipboard write, file pickers), only
//     for the app origin.
'use strict';
const path = require('node:path');

const APP_SCHEME = 'app';
const APP_HOST = 'towhom';
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
const APP_ENTRY = `${APP_ORIGIN}/index.html`;

/** Custom scheme the system browser returns the sign-in code on (RFC 8252 §7.1, private-use URI scheme). */
const DEEP_LINK_SCHEME = 'towhom';
const AUTH_REDIRECT_URI = `${DEEP_LINK_SCHEME}://auth/callback`;

/** Privileges of app:// (standard + secure origin: OPFS, WebCrypto, fetch of bundled assets). No service workers. */
const APP_SCHEME_PRIVILEGES = Object.freeze({ standard: true, secure: true, supportFetchAPI: true, stream: true });

const ALLOWED_PERMISSIONS = new Set(['notifications', 'persistent-storage', 'clipboard-sanitized-write', 'fileSystem']);
const EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:']);

/** webPreferences of every app window. The values are the contract the tests and the live report check. */
function webPreferences(preloadPath) {
  return {
    preload: preloadPath,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    experimentalFeatures: false,
    navigateOnDragDrop: false,
    spellcheck: true,
  };
}

function parse(url) {
  try {
    return new URL(String(url));
  } catch {
    return null;
  }
}

/** True only for a URL on the bundled app origin (exact scheme and host, no credentials or port). */
function isAppUrl(url) {
  const u = parse(url);
  return !!u && u.protocol === `${APP_SCHEME}:` && u.host === APP_HOST && u.username === '' && u.password === '';
}

/**
 * Maps an app:// request to a file inside the client build directory, or null (403) when the request leaves it,
 * targets another host, or names a directory. `/` serves index.html.
 */
function resolveAppFile(distDir, requestUrl) {
  if (!isAppUrl(requestUrl)) return null;
  const root = path.resolve(distDir);
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(requestUrl).pathname);
  } catch {
    return null;
  }
  if (pathname.includes('\0') || pathname.includes('\\')) return null;
  if (pathname === '/' || pathname === '') pathname = '/index.html';
  const file = path.resolve(root, '.' + path.posix.normalize(pathname));
  if (!file.startsWith(root + path.sep)) return null;
  return file;
}

/** A link the user clicked may leave the app only as http(s) or mailto, to the OS handler. */
function externalUrlAllowed(url) {
  const u = parse(typeof url === 'string' ? url.trim() : url);
  if (!u || !EXTERNAL_PROTOCOLS.has(u.protocol)) return false;
  if (u.protocol !== 'mailto:' && (u.username !== '' || u.password !== '')) return false;
  return true;
}

/** Sign-in opens only http(s) pages in the system browser (never an embedded credential view). */
function systemBrowserUrlAllowed(url) {
  const u = parse(url);
  return !!u && (u.protocol === 'https:' || u.protocol === 'http:') && u.username === '' && u.password === '';
}

/** will-navigate / will-redirect: anything off the app origin is cancelled. */
function navigationAllowed(url) {
  return isAppUrl(url);
}

function permissionAllowed(permission, requestingUrl) {
  return ALLOWED_PERMISSIONS.has(permission) && isAppUrl(requestingUrl);
}

/** The sign-in callback deep link (towhom://auth/callback?…), or null for anything else. */
function authCallbackFrom(url) {
  const u = parse(url);
  if (!u || u.protocol !== `${DEEP_LINK_SCHEME}:` || u.host !== 'auth' || u.pathname !== '/callback') return null;
  if (u.username !== '' || u.password !== '' || u.port !== '') return null;
  return u.href;
}

/** A deep link arrives as a command-line argument on Windows/Linux (second-instance) and via open-url on macOS. */
function authCallbackFromArgv(argv) {
  for (const a of Array.isArray(argv) ? argv : []) {
    const hit = typeof a === 'string' ? authCallbackFrom(a) : null;
    if (hit) return hit;
  }
  return null;
}

/**
 * The keys a browser has for its history and a shell window does not (P22.30): -1 = back, 1 = forward, 0 = another key.
 * `input` is Electron's before-input-event. Alt+Arrow moves the cursor on a Mac, where it is Cmd+[ and Cmd+].
 */
function historyStep(input, platform) {
  if (!input || input.type !== 'keyDown') return 0;
  if (input.key === 'BrowserBack') return -1;
  if (input.key === 'BrowserForward') return 1;
  if (input.control || input.shift) return 0;
  const mac = platform === 'darwin';
  if (mac ? !input.meta || input.alt : !input.alt || input.meta) return 0;
  if (input.key === (mac ? '[' : 'ArrowLeft')) return -1;
  return input.key === (mac ? ']' : 'ArrowRight') ? 1 : 0;
}

module.exports = {
  historyStep,
  APP_SCHEME,
  APP_HOST,
  APP_ORIGIN,
  APP_ENTRY,
  APP_SCHEME_PRIVILEGES,
  DEEP_LINK_SCHEME,
  AUTH_REDIRECT_URI,
  ALLOWED_PERMISSIONS,
  webPreferences,
  isAppUrl,
  resolveAppFile,
  externalUrlAllowed,
  systemBrowserUrlAllowed,
  navigationAllowed,
  permissionAllowed,
  authCallbackFrom,
  authCallbackFromArgv,
};
