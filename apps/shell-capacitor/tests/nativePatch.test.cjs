// SPDX-License-Identifier: AGPL-3.0-only
// P6.09 acceptance (unit): the configuration patches of the generated native projects, applied to the real Capacitor
// 9 templates shipped in @capacitor/cli: sign-in deep link on Android and iOS, no backup or cleartext on Android, the
// single Gradle 9.8.2 -bin; idempotent, and loud when the template no longer matches.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const p = require('../src/nativePatch.cjs');

const ASSETS = path.resolve(__dirname, '..', 'node_modules/@capacitor/cli/assets');
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'cap-tpl-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
execFileSync('tar', ['xzf', path.join(ASSETS, 'android-template.tar.gz'), '-C', tmp]);
execFileSync('tar', ['xzf', path.join(ASSETS, 'ios-spm-template.tar.gz'), '-C', tmp]);
const read = (f) => fs.readFileSync(path.join(tmp, f), 'utf8');

test('AndroidManifest: towhom://auth/callback on MainActivity, no backup, no cleartext; idempotent', () => {
  const src = read('app/src/main/AndroidManifest.xml');
  const out = p.patchManifest(src);
  assert.match(out, /android:allowBackup="false"/);
  assert.doesNotMatch(out, /android:allowBackup="true"/);
  assert.match(out, /android:usesCleartextTraffic="false"/);
  const activity = out.slice(out.indexOf('android:name=".MainActivity"'), out.indexOf('</activity>'));
  assert.match(activity, /<action android:name="android.intent.action.VIEW" \/>/);
  assert.match(activity, /<category android:name="android.intent.category.BROWSABLE" \/>/);
  assert.match(activity, /<data android:scheme="towhom" android:host="auth" android:path="\/callback" \/>/);
  assert.match(activity, /android.intent.category.LAUNCHER/);
  assert.equal(p.patchManifest(out), out);
  assert.equal((out.match(/<manifest/g) || []).length, 1);
  assert.throws(() => p.patchManifest('<manifest><application></application></manifest>'), /no MainActivity/);
});

test('Info.plist: the towhom URL scheme; idempotent; refuses a plist that already declares URL types', () => {
  const out = p.patchInfoPlist(read('App/App/Info.plist'));
  assert.match(out, /<key>CFBundleURLSchemes<\/key>\s*<array>\s*<string>towhom<\/string>/);
  assert.ok(out.trimEnd().endsWith('</dict>\n</plist>'));
  assert.equal(p.patchInfoPlist(out), out);
  assert.throws(() => p.patchInfoPlist('<plist><dict><key>CFBundleURLTypes</key></dict>\n</plist>'), /CFBundleURLTypes/);
});

test('Gradle wrapper: the machine single Gradle 9.8.2 -bin distribution', () => {
  const out = p.patchGradleWrapper(read('gradle/wrapper/gradle-wrapper.properties'));
  assert.match(out, /^distributionUrl=https\\:\/\/services\.gradle\.org\/distributions\/gradle-9\.8\.2-bin\.zip$/m);
  assert.doesNotMatch(out, /-all\.zip/);
  assert.throws(() => p.patchGradleWrapper('x=1'), /distributionUrl/);
  assert.equal(p.localProperties('/sdk'), 'sdk.dir=/sdk\n');
});

test('project.pbxproj: PrivacyInfo.xcprivacy in the App group and Resources phase of both iOS templates; idempotent', () => {
  for (const tpl of ['ios-spm-template.tar.gz', 'ios-pods-template.tar.gz']) {
    const dir = fs.mkdtempSync(path.join(tmp, 'pbx-'));
    execFileSync('tar', ['xzf', path.join(ASSETS, tpl), '-C', dir]);
    const src = fs.readFileSync(path.join(dir, 'App/App.xcodeproj/project.pbxproj'), 'utf8');
    assert.doesNotMatch(src, /PrivacyInfo\.xcprivacy/, `${tpl} gained its own privacy manifest: revisit the patch`);
    const out = p.patchPbxproj(src);
    assert.match(out, /\/\* PrivacyInfo\.xcprivacy in Resources \*\/ = \{isa = PBXBuildFile; fileRef = (\w{24}) /);
    assert.match(out, /\w{24} \/\* PrivacyInfo\.xcprivacy \*\/ = \{isa = PBXFileReference; .*path = PrivacyInfo\.xcprivacy;/);
    const group = out.slice(out.indexOf('/* App */ = {\n\t\t\tisa = PBXGroup;'));
    assert.match(group.slice(0, group.indexOf('};')), /\/\* PrivacyInfo\.xcprivacy \*\/,/, `${tpl}: in the App group`);
    const res = out.slice(out.indexOf('/* Begin PBXResourcesBuildPhase section */'), out.indexOf('/* End PBXResourcesBuildPhase section */'));
    assert.match(res, /\/\* PrivacyInfo\.xcprivacy in Resources \*\/,/, `${tpl}: in the Resources phase`);
    assert.equal(p.patchPbxproj(out), out);
    assert.equal(out.split('\n').length, src.split('\n').length + 4);
  }
  assert.throws(() => p.patchPbxproj('/* Begin PBXBuildFile section */\n'), /PBXFileReference section/);
  assert.throws(() => p.patchPbxproj('x PrivacyInfo.xcprivacy'), /already references/);
});
