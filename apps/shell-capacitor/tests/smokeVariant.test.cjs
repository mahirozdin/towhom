// SPDX-License-Identifier: AGPL-3.0-only
// P12.14 acceptance (unit): the debug-only Android smoke variant of `verify:smoke mobile` (ADR-0023) and its device
// preflight (src/smokeVariant.cjs).
//   - the variant is the shipped configuration with only WebView debugging on, its own application ID and its own web
//     directory; every other hardening rule of the shipped configuration stays as it is, and the shipped
//     configuration itself still refuses debugging (policy.test.cjs);
//   - cleartext is allowed to the loopback backend reached over `adb reverse` only, never to another host;
//   - the preflight answers with one ready device, or FAILs with the reason (no adb, no device, unauthorized, offline,
//     several devices without ANDROID_SERIAL, the named serial missing).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { checkConfig } = require('../src/policy.cjs');
const v = require('../src/smokeVariant.cjs');

const ROOT = path.resolve(__dirname, '..');
const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'capacitor.config.json'), 'utf8'));
const clone = (o) => JSON.parse(JSON.stringify(o));

test('the variant differs from the shipped configuration only in debugging, application ID and web directory', () => {
  const c = v.smokeConfig(shipped, { webDir: 'dist' });
  assert.equal(c.android.webContentsDebuggingEnabled, true);
  assert.equal(c.appId, 'app.towhom.client.smoke');
  assert.notEqual(c.appId, shipped.appId);
  assert.equal(c.webDir, 'dist');
  assert.deepEqual(v.checkSmokeConfig(shipped, c), []);
  // the shipped configuration is untouched and still refuses WebView debugging
  assert.equal(shipped.android.webContentsDebuggingEnabled, false);
  assert.deepEqual(checkConfig(shipped), []);
  // apart from the three allowed differences the variant is the shipped configuration
  const back = clone(c);
  back.android.webContentsDebuggingEnabled = false;
  back.appId = shipped.appId;
  back.appName = shipped.appName;
  back.webDir = shipped.webDir;
  assert.deepEqual(back, shipped);
});

test('every other change of the variant is refused', () => {
  const base = v.smokeConfig(shipped, { webDir: 'dist' });
  const cases = [
    [(c) => (c.server.cleartext = true), /server\.cleartext/],
    [(c) => (c.server.url = 'http://10.0.2.2:5173'), /server\.url/],
    [(c) => (c.server.allowNavigation = ['*']), /server\.allowNavigation/],
    [(c) => (c.android.allowMixedContent = true), /android\.allowMixedContent/],
    [(c) => (c.plugins.CapacitorHttp.enabled = true), /plugins\.CapacitorHttp/],
    [(c) => (c.loggingBehavior = 'debug'), /loggingBehavior/],
    [(c) => (c.ios.webContentsDebuggingEnabled = true), /ios\.webContentsDebuggingEnabled/],
    [(c) => (c.appId = shipped.appId), /application ID/],
    [(c) => (c.android.webContentsDebuggingEnabled = false), /webContentsDebuggingEnabled/],
  ];
  for (const [mut, msg] of cases) {
    const c = clone(base);
    mut(c);
    assert.match(v.checkSmokeConfig(shipped, c).join('\n'), msg, String(mut));
  }
  // a non-compliant shipped configuration cannot be the base of a variant
  const bad = clone(shipped);
  bad.android.webContentsDebuggingEnabled = true;
  assert.match(v.checkSmokeConfig(bad, v.smokeConfig(bad, { webDir: 'dist' })).join('\n'), /shipped configuration/);
  assert.throws(() => v.smokeConfig(shipped, { webDir: '' }), /webDir/);
});

test('cleartext only to the loopback backend', () => {
  const xml = v.networkSecurityConfig();
  assert.match(xml, /<base-config cleartextTrafficPermitted="false"/);
  const domains = [...xml.matchAll(/<domain[^>]*>([^<]+)<\/domain>/g)].map((m) => m[1]);
  assert.deepEqual(domains.sort(), ['127.0.0.1', 'localhost']);
  assert.match(xml, /<domain-config cleartextTrafficPermitted="true">/);
  assert.doesNotMatch(xml, /10\.0\.2\.2|0\.0\.0\.0/);

  const manifest = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application
        android:allowBackup="false"
        android:usesCleartextTraffic="false"
        android:label="@string/app_name">
        <activity android:name=".MainActivity"></activity>
    </application>
</manifest>`;
  const once = v.patchSmokeManifest(manifest);
  assert.match(once, /android:networkSecurityConfig="@xml\/towhom_smoke_network"/);
  assert.equal(v.patchSmokeManifest(once), once, 'idempotent');
  assert.throws(() => v.patchSmokeManifest('<manifest></manifest>'), /application/);
});

test('adb device list parsing', () => {
  const out = 'List of devices attached\nemulator-5554\tdevice product:sdk model:x\nR58M\tunauthorized usb:1-1\n0123\toffline\n\n';
  assert.deepEqual(v.parseAdbDevices(out), [
    { serial: 'emulator-5554', state: 'device' },
    { serial: 'R58M', state: 'unauthorized' },
    { serial: '0123', state: 'offline' },
  ]);
  assert.deepEqual(v.parseAdbDevices('List of devices attached\n\n'), []);
  assert.deepEqual(v.parseAdbDevices('* daemon not running; starting now at tcp:5037\n* daemon started successfully\nList of devices attached\nemulator-5556\tdevice\n'),
    [{ serial: 'emulator-5556', state: 'device' }]);
});

test('the preflight picks one ready device or FAILs with the reason', () => {
  const ready = { serial: 'emulator-5554', state: 'device' };
  assert.deepEqual(v.chooseDevice([ready]), { serial: 'emulator-5554' });
  assert.match(v.chooseDevice([]).reason, /no Android device/);
  assert.match(v.chooseDevice([{ serial: 'R58M', state: 'unauthorized' }]).reason, /unauthorized.*R58M/);
  assert.match(v.chooseDevice([{ serial: '0123', state: 'offline' }]).reason, /offline.*0123/);
  const two = [ready, { serial: 'emulator-5556', state: 'device' }];
  assert.match(v.chooseDevice(two).reason, /2 devices.*ANDROID_SERIAL/);
  assert.deepEqual(v.chooseDevice(two, 'emulator-5556'), { serial: 'emulator-5556' });
  assert.match(v.chooseDevice([ready], 'R58M').reason, /ANDROID_SERIAL=R58M/);
  assert.match(v.chooseDevice([{ serial: 'R58M', state: 'unauthorized' }], 'R58M').reason, /unauthorized/);
  // only one ready device among others: it is picked
  assert.deepEqual(v.chooseDevice([{ serial: '0123', state: 'offline' }, ready]), { serial: 'emulator-5554' });
});
