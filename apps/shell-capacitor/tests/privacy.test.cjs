// SPDX-License-Identifier: AGPL-3.0-only
// P16.09 acceptance (store checklist S-05, S-06, S-12): the iOS privacy manifest and the Play data safety answers come
// from one data inventory (no tracking, nothing shared, app functionality only, bodies never declared as stored); the
// Android permission allowlist holds for the real app template and every plugin manifest, and refuses what the store
// rules single out (SMS, call log, all-files access, location).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const pv = require('../src/privacy.cjs');
const { ALLOWED_PLUGINS } = require('../src/policy.cjs');

const ROOT = path.resolve(__dirname, '..');
const ASSETS = path.join(ROOT, 'node_modules/@capacitor/cli/assets');

/** Minimal plist reader for the manifest shape (dict, array, string, true/false): enough to read it back. */
function parsePlist(xml) {
  const tokens = xml.replace(/<\?xml[^>]*>|<!DOCTYPE[^>]*>/g, '').match(/<[^>]+>|[^<]+/g).map((t) => t.trim()).filter(Boolean);
  let i = 0;
  const value = () => {
    const t = tokens[i++];
    if (t === '<true/>') return true;
    if (t === '<false/>') return false;
    if (t === '<array/>') return [];
    if (t === '<string>') { const s = tokens[i] === '</string>' ? '' : tokens[i++]; i++; return s; }
    if (t === '<array>') { const a = []; while (tokens[i] !== '</array>') a.push(value()); i++; return a; }
    if (t === '<dict>') {
      const o = {};
      while (tokens[i] !== '</dict>') { assert.equal(tokens[i++], '<key>'); const k = tokens[i++]; assert.equal(tokens[i++], '</key>'); o[k] = value(); }
      i++; return o;
    }
    throw new Error(`unexpected ${t}`);
  };
  assert.equal(tokens[i++], '<plist version="1.0">');
  return value();
}

test('privacy manifest: no tracking, no tracking domains, each inventoried type linked, untracked, app functionality', () => {
  const m = parsePlist(pv.privacyManifest());
  assert.equal(m.NSPrivacyTracking, false);
  assert.deepEqual(m.NSPrivacyTrackingDomains, []);
  assert.deepEqual(m.NSPrivacyAccessedAPITypes, [], 'the app target has no native code of its own (I-01)');
  const types = m.NSPrivacyCollectedDataTypes.map((d) => d.NSPrivacyCollectedDataType);
  assert.deepEqual(types, [
    'NSPrivacyCollectedDataTypeEmailAddress', 'NSPrivacyCollectedDataTypeEmailsOrTextMessages',
    'NSPrivacyCollectedDataTypeOtherUserContent', 'NSPrivacyCollectedDataTypeUserID',
    'NSPrivacyCollectedDataTypeDeviceID', 'NSPrivacyCollectedDataTypePurchaseHistory',
  ]);
  for (const d of m.NSPrivacyCollectedDataTypes) {
    assert.equal(d.NSPrivacyCollectedDataTypeLinked, true);
    assert.equal(d.NSPrivacyCollectedDataTypeTracking, false);
    assert.deepEqual(d.NSPrivacyCollectedDataTypePurposes, ['NSPrivacyCollectedDataTypePurposeAppFunctionality']);
  }
  assert.ok(!/Advertising|Analytics|ThirdParty|Crash|Performance|Location|Contacts/.test(pv.privacyManifest()),
    'no ads, analytics, telemetry or location type is declared (I-15: telemetry is opt-in and not shipped)');
  // An escaped value cannot break out of its <string>.
  const evil = parsePlist(pv.privacyManifest([{ ...pv.DATA_INVENTORY[0], apple: 'A</string><true/>&' }]));
  assert.equal(evil.NSPrivacyCollectedDataTypes[0].NSPrivacyCollectedDataType, 'A</string><true/>&'.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
});

test('the Capacitor runtime ships its own privacy manifest for its native code', () => {
  for (const f of ['Sources/Capacitor/PrivacyInfo.xcprivacy', 'Sources/Cordova/PrivacyInfo.xcprivacy']) {
    const m = parsePlist(fs.readFileSync(path.join(ROOT, 'node_modules/@capacitor/ios', f), 'utf8'));
    assert.equal(m.NSPrivacyTracking, false, f);
  }
});

test('Play data safety: same inventory, nothing shared, encrypted in transit, deletion requests answered yes', () => {
  const ds = pv.dataSafety();
  assert.equal(ds.collectsData, true);
  assert.equal(ds.sharesData, false);
  assert.equal(ds.encryptedInTransit, true);
  // P16.13 (S-04): users can request deletion in the app (Settings → Your data) and through the public web link.
  assert.equal(ds.deletionRequest, true);
  assert.deepEqual(ds.accountDeletion, { inApp: true, webPath: '/delete-account' });
  assert.deepEqual(ds.types.map((t) => `${t.category} / ${t.type}`), [
    'Personal info / Email address', 'Messages / Emails', 'App activity / Other user-generated content',
    'Device or other IDs / Device or other IDs', 'Financial info / Purchase history',
  ]);
  for (const t of ds.types) {
    assert.equal(t.shared, false);
    assert.deepEqual(t.purposes, ['App functionality']);
  }
  assert.deepEqual(ds.types.filter((t) => t.required).map((t) => t.type), ['Email address', 'Emails']);
  // Every inventory entry is either a Play type or carries the reason it has none.
  for (const d of pv.DATA_INVENTORY) assert.ok(d.play.type || d.play.note, d.id);
  assert.equal(pv.dataSafety([]).collectsData, false);
});

test('Android permissions: the app template and every plugin manifest stay inside the allowlist (S-12)', () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'cap-perm-'));
  try {
    execFileSync('tar', ['xzf', path.join(ASSETS, 'android-template.tar.gz'), '-C', tmp]);
    const manifests = [fs.readFileSync(path.join(tmp, 'app/src/main/AndroidManifest.xml'), 'utf8')];
    for (const name of [...Object.keys(ALLOWED_PLUGINS), '@capacitor/android']) {
      const dir = path.join(ROOT, 'node_modules', name);
      for (const f of fs.readdirSync(dir, { recursive: true }).map(String)) {
        if (path.basename(f) === 'AndroidManifest.xml' && !/[\\/](test|androidTest)[\\/]/.test(f)) {
          manifests.push(fs.readFileSync(path.join(dir, f), 'utf8'));
        }
      }
    }
    assert.ok(manifests.length >= 6, 'template + runtime + plugin manifests');
    assert.deepEqual(pv.checkPermissions(manifests), []);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('Android permission check refuses store-restricted permissions and passes the Firebase push set', () => {
  const xml = (names) => `<manifest>${names.map((n) => `<uses-permission android:name="${n}" />`).join('')}</manifest>`;
  assert.deepEqual(pv.checkPermissions([xml([
    'android.permission.INTERNET', 'android.permission.POST_NOTIFICATIONS', 'android.permission.WAKE_LOCK',
    'android.permission.ACCESS_NETWORK_STATE', 'com.google.android.c2dm.permission.RECEIVE',
    'app.towhom.client.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION',
  ])]), []);
  for (const bad of ['android.permission.READ_SMS', 'android.permission.READ_CALL_LOG',
    'android.permission.MANAGE_EXTERNAL_STORAGE', 'android.permission.ACCESS_FINE_LOCATION', 'android.permission.READ_CONTACTS']) {
    const out = pv.checkPermissions([xml(['android.permission.INTERNET', bad])]);
    assert.equal(out.length, 1, bad);
    assert.match(out[0], new RegExp(bad.replace(/\./g, '\\.')));
  }
  assert.equal(pv.checkPermissions([xml(['android.permission.CAMERA']), xml(['android.permission.CAMERA'])]).length, 1, 'reported once');
  assert.equal(pv.checkPermissions(['<uses-permission-sdk-23 android:name="android.permission.READ_SMS"/>']).length, 1);
  assert.deepEqual(pv.checkPermissions(['', '<manifest/>']), []);
});

test('account deletion web link (S-04): the web client\'s public path, as an https URL of the official web origin', () => {
  // The same path the web client answers (apps/client/src/features/settings/accountData.ts).
  const client = fs.readFileSync(path.join(ROOT, '../client/src/features/settings/accountData.ts'), 'utf8');
  assert.equal(/export const ACCOUNT_DELETION_PATH = '([^']+)'/.exec(client)?.[1], pv.ACCOUNT_DELETION_PATH);
  assert.equal(pv.ACCOUNT_DELETION_PATH, '/delete-account');
  assert.equal(pv.accountDeletionUrl('https://app.towhom.example'), 'https://app.towhom.example/delete-account');
  assert.equal(pv.accountDeletionUrl('https://app.towhom.example/'), 'https://app.towhom.example/delete-account');
  for (const bad of ['http://app.towhom.example', 'https://app.towhom.example/web', 'https://u:p@app.towhom.example',
    'https://app.towhom.example?x=1', 'https://app.towhom.example#a', 'app.towhom.example', '', undefined]) {
    assert.throws(() => pv.accountDeletionUrl(bad), /origin/, String(bad));
  }
});
