// SPDX-License-Identifier: AGPL-3.0-only
// The Capacitor shell's hardening and plugin policy as pure functions (P6.09, .claude/rules/shells.md):
//   - the app bundle ships inside the binary: webDir is the one client build, no server.url (no remote loading);
//   - WebView navigation locked: no allowNavigation entries (Capacitor then opens every other URL outside the app),
//     no cleartext, no mixed content, no release web debugging;
//   - CapacitorHttp / CapacitorCookies stay off, so every request keeps the page's CSP and the client's one network
//     layer (I-03) instead of a native HTTP stack;
//   - only maintained official/community plugins from the allowlist below, each pinned to an exact version.
'use strict';

/** Native plugins the shell may ship: package → registered plugin name, kind and why it exists. */
const ALLOWED_PLUGINS = Object.freeze({
  '@capacitor/app': { name: 'App', kind: 'official', why: 'sign-in redirect towhom://auth/callback (URL open)' },
  '@capacitor/browser': { name: 'Browser', kind: 'official', why: 'sign-in and web links in the system browser view' },
  '@capacitor/push-notifications': { name: 'PushNotifications', kind: 'official', why: 'APNs / FCM wake-up hint' },
  'capacitor-secure-storage-plugin': {
    name: 'SecureStoragePlugin', kind: 'community', why: 'iOS Keychain / Android Keystore for the local profile keys',
  },
});
/** The Capacitor runtime itself (not plugins). */
const RUNTIME = Object.freeze(['@capacitor/core', '@capacitor/android', '@capacitor/ios']);
const TOOLING = Object.freeze(['@capacitor/cli']);
const CLIENT_DIST = '../client/dist';
const EXACT = /^\d+\.\d+\.\d+$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Violations of the shell hardening rules in a parsed capacitor.config.json; empty = compliant. */
function checkConfig(c) {
  const out = [];
  if (!isObj(c)) return ['config is not an object'];
  if (typeof c.appId !== 'string' || !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(c.appId)) out.push('appId is not a reverse-DNS id');
  if (c.webDir !== CLIENT_DIST) out.push(`webDir must be the one client build (${CLIENT_DIST})`);
  if (c.bundledWebRuntime !== undefined) out.push('bundledWebRuntime is not a Capacitor 9 option');
  const s = isObj(c.server) ? c.server : {};
  if (s.url !== undefined) out.push('server.url loads the app remotely (the bundle ships inside the binary)');
  if (s.cleartext !== false) out.push('server.cleartext must be false');
  if (!Array.isArray(s.allowNavigation) || s.allowNavigation.length !== 0) {
    out.push('server.allowNavigation must be empty (WebView navigation locked to the bundled app)');
  }
  if (s.androidScheme !== 'https') out.push('server.androidScheme must be https (secure context)');
  if (s.hostname !== undefined && s.hostname !== 'localhost') out.push('server.hostname must stay localhost');
  if (s.errorPath !== undefined || s.appStartPath !== undefined) out.push('server.errorPath/appStartPath are not used');
  const a = isObj(c.android) ? c.android : {};
  if (a.allowMixedContent !== false) out.push('android.allowMixedContent must be false');
  if (a.webContentsDebuggingEnabled !== false) out.push('android.webContentsDebuggingEnabled must be false');
  const i = isObj(c.ios) ? c.ios : {};
  if (i.webContentsDebuggingEnabled !== false) out.push('ios.webContentsDebuggingEnabled must be false');
  const p = isObj(c.plugins) ? c.plugins : {};
  for (const native of ['CapacitorHttp', 'CapacitorCookies']) {
    if (!isObj(p[native]) || p[native].enabled !== false) out.push(`plugins.${native}.enabled must be false`);
  }
  if (c.loggingBehavior !== 'none') out.push('loggingBehavior must be none (no mail data in device logs)');
  return out;
}

/** Violations of the plugin allowlist and version pins in the shell's parsed package.json; empty = compliant. */
function checkPackage(pkg) {
  const out = [];
  const deps = isObj(pkg?.dependencies) ? pkg.dependencies : {};
  const dev = isObj(pkg?.devDependencies) ? pkg.devDependencies : {};
  for (const [name, version] of Object.entries({ ...deps, ...dev })) {
    if (!EXACT.test(String(version))) out.push(`${name}@${version} is not pinned to an exact version`);
  }
  for (const name of Object.keys(deps)) {
    if (!RUNTIME.includes(name) && !Object.hasOwn(ALLOWED_PLUGINS, name)) {
      out.push(`${name} is not an allowed plugin (add it to ALLOWED_PLUGINS with a reason first)`);
    }
  }
  for (const name of Object.keys(dev)) {
    if (!TOOLING.includes(name)) out.push(`${name} is not allowed as a dev dependency of the shell`);
  }
  for (const name of [...RUNTIME, ...Object.keys(ALLOWED_PLUGINS)]) {
    if (!Object.hasOwn(deps, name)) out.push(`${name} is missing from dependencies`);
  }
  return out;
}

/** Boot script a mobile client build loads first (apps/client/src/sync/csp.ts CSP_BOOT_PATH). */
const CSP_BOOT_SCRIPT = '/csp-boot.js';

/**
 * Violations in the client build's index.html for this shell (P16.21): it must be the mobile build
 * (TOWHOM_SURFACE=mobile), whose first <head> element is the CSP boot script that admits the user's server origin,
 * and must carry no static CSP meta (a second policy would keep connect-src at the build's backend). Empty = ok.
 */
function checkClientBuild(html) {
  const out = [];
  const head = /<head[^>]*>([\s\S]*?)<\/head>/i.exec(String(html ?? ''));
  if (!head) return ['client build index.html has no <head>'];
  const first = /^\s*(?:<!--[\s\S]*?-->\s*)*(<[^>]+>)/.exec(head[1]);
  if (!first || !new RegExp(`^<script\\s+src="${CSP_BOOT_SCRIPT}"\\s*>$`).test(first[1])) {
    out.push(`client build is not a mobile build: the first <head> element must be <script src="${CSP_BOOT_SCRIPT}"> (build with TOWHOM_SURFACE=mobile)`);
  }
  if (/<meta\s+http-equiv="Content-Security-Policy"/i.test(head[1])) {
    out.push('client build carries a static CSP meta: a mobile build sets its policy from the boot script only');
  }
  return out;
}

module.exports = { ALLOWED_PLUGINS, RUNTIME, CLIENT_DIST, CSP_BOOT_SCRIPT, checkConfig, checkPackage, checkClientBuild };
