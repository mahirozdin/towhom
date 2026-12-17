// SPDX-License-Identifier: AGPL-3.0-only
// The debug-only Android build of `verify:smoke mobile` (P12.14, ADR-0023) as pure functions:
//   - the variant configuration: the shipped capacitor.config.json with WebView debugging on (so Playwright can attach to
//     the app's WebView), its own application ID (it never replaces or impersonates the shipped app on a device) and its
//     own web directory (the journey test build); every other hardening rule stays exactly as shipped, and the shipped
//     configuration keeps refusing debugging (src/policy.cjs);
//   - a network security configuration that permits cleartext only to the loopback backend reached over `adb reverse`;
//   - the device preflight: one ready device, or the reason the run FAILs.
// The variant is generated into a gitignored work directory by scripts/smoke-android.cjs and never packaged for a store.
'use strict';
const { checkConfig } = require('./policy.cjs');

const SMOKE_APP_ID = 'app.towhom.client.smoke';
const SMOKE_APP_NAME = 'ToWhom Smoke';
const NETWORK_CONFIG = 'towhom_smoke_network';
const LOOPBACK = Object.freeze(['127.0.0.1', 'localhost']);

const clone = (o) => JSON.parse(JSON.stringify(o));
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The smoke variant of the shipped configuration, serving the web build in `webDir` (relative to its project). */
function smokeConfig(shipped, { webDir }) {
  if (typeof webDir !== 'string' || !webDir) throw new Error('smoke variant: webDir is required');
  const c = clone(shipped);
  c.appId = SMOKE_APP_ID;
  c.appName = SMOKE_APP_NAME;
  c.webDir = webDir;
  c.android = { ...(isObj(c.android) ? c.android : {}), webContentsDebuggingEnabled: true };
  return c;
}

/** Differences between two JSON values as dotted paths. */
function diff(a, b, at = '') {
  if (isObj(a) && isObj(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((k) => diff(a[k], b[k], at ? `${at}.${k}` : k));
  }
  return JSON.stringify(a) === JSON.stringify(b) ? [] : [at];
}

const ALLOWED = new Set(['appId', 'appName', 'webDir', 'android.webContentsDebuggingEnabled']);

/** Violations of the variant rules; empty = the variant is the compliant shipped configuration plus debugging. */
function checkSmokeConfig(shipped, variant) {
  const out = checkConfig(shipped).map((p) => `shipped configuration: ${p}`);
  if (!isObj(variant)) return [...out, 'variant is not an object'];
  if (variant.appId !== SMOKE_APP_ID || variant.appId === shipped?.appId) {
    out.push(`the variant needs its own application ID (${SMOKE_APP_ID})`);
  }
  if (variant.android?.webContentsDebuggingEnabled !== true) out.push('android.webContentsDebuggingEnabled must be true in the variant');
  for (const p of diff(shipped, variant)) if (!ALLOWED.has(p)) out.push(`${p} differs from the shipped configuration`);
  return out;
}

/** res/xml/towhom_smoke_network.xml: cleartext only to the loopback backend (adb reverse). */
function networkSecurityConfig() {
  const domains = LOOPBACK.map((d) => `        <domain includeSubdomains="false">${d}</domain>`).join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- verify:smoke mobile (P12.14): the debug-only smoke build reaches its test backend over adb reverse on loopback. -->
<network-security-config>
    <base-config cleartextTrafficPermitted="false" />
    <domain-config cleartextTrafficPermitted="true">
${domains}
    </domain-config>
</network-security-config>
`;
}

/** Points the application at the loopback-only network security configuration (idempotent). */
function patchSmokeManifest(xml) {
  const at = xml.indexOf('<application');
  if (at < 0) throw new Error('smoke variant: no <application> in AndroidManifest.xml');
  const end = xml.indexOf('>', at);
  const tag = xml.slice(at, end);
  const attr = `android:networkSecurityConfig="@xml/${NETWORK_CONFIG}"`;
  const re = /\sandroid:networkSecurityConfig="[^"]*"/;
  const next = re.test(tag) ? tag.replace(re, ` ${attr}`) : `${tag}\n        ${attr}`;
  return xml.slice(0, at) + next + xml.slice(end);
}

/** `adb devices` output → [{ serial, state }]. */
function parseAdbDevices(text) {
  const out = [];
  let listing = false;
  for (const line of String(text).split('\n')) {
    if (line.startsWith('List of devices attached')) {
      listing = true;
      continue;
    }
    if (!listing || !line.trim() || line.startsWith('*')) continue;
    const [serial, state] = line.trim().split(/\s+/);
    if (serial && state) out.push({ serial, state });
  }
  return out;
}

/** One ready device ({ serial }) or why the run cannot start ({ reason }). `wanted` = ANDROID_SERIAL. */
function chooseDevice(devices, wanted) {
  const not = (d) => `${d.state} device ${d.serial}${d.state === 'unauthorized' ? ' (accept the USB debugging prompt)' : ''}`;
  if (wanted) {
    const d = devices.find((x) => x.serial === wanted);
    if (!d) return { reason: `ANDROID_SERIAL=${wanted} is not connected (adb devices lists ${devices.map((x) => x.serial).join(', ') || 'none'})` };
    return d.state === 'device' ? { serial: d.serial } : { reason: not(d) };
  }
  const ready = devices.filter((d) => d.state === 'device');
  if (ready.length === 1) return { serial: ready[0].serial };
  if (ready.length > 1) return { reason: `${ready.length} devices are ready (${ready.map((d) => d.serial).join(', ')}); choose one with ANDROID_SERIAL` };
  if (devices.length) return { reason: devices.map(not).join('; ') };
  return { reason: 'no Android device: boot an emulator or connect a phone with USB debugging (adb devices lists none)' };
}

module.exports = {
  SMOKE_APP_ID, SMOKE_APP_NAME, NETWORK_CONFIG, LOOPBACK,
  smokeConfig, checkSmokeConfig, networkSecurityConfig, patchSmokeManifest, parseAdbDevices, chooseDevice,
};
