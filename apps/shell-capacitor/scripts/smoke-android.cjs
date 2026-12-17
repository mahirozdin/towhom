// SPDX-License-Identifier: AGPL-3.0-only
// The debug-only Android build of `verify:smoke mobile` (P12.14, ADR-0023; rules: src/smokeVariant.cjs):
//   node scripts/smoke-android.cjs preflight            # prints the one ready device serial, or FAILs with the reason
//   node scripts/smoke-android.cjs build --dist DIR --work DIR
//       # a Capacitor project in DIR-work (gitignored, outside the shipped android/) serving the web build in --dist:
//       # variant config (WebView debugging on, app.towhom.client.smoke) → cap add/sync → the shipped manifest patches
//       # (deep link, no backup) + loopback-only cleartext → Gradle 9.8.2 assembleDebug; prints `APK <path>`
// The shipped project (scripts/native.cjs, android/) is never touched and the variant is never packaged for a store.
// Env: ANDROID_HOME (default ~/Android/Sdk), JAVA_HOME (default ~/Android/jdk), ANDROID_SERIAL (pick one device).
'use strict';
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const patch = require('../src/nativePatch.cjs');
const v = require('../src/smokeVariant.cjs');

const ROOT = path.resolve(__dirname, '..');
const SDK = process.env.ANDROID_HOME || path.join(os.homedir(), 'Android', 'Sdk');

function die(msg) {
  console.error(`FAIL smoke mobile — ${msg}`);
  process.exit(1);
}

/** The adb binary: the SDK's platform-tools, else the one on PATH; null when there is none. */
function adbPath() {
  const sdkAdb = path.join(SDK, 'platform-tools', 'adb');
  if (fs.existsSync(sdkAdb)) return sdkAdb;
  const r = spawnSync('sh', ['-c', 'command -v adb'], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

function preflight() {
  const adb = adbPath();
  if (!adb) die(`no adb: install the Android platform-tools (looked in ${path.join(SDK, 'platform-tools')} and on PATH)`);
  const r = spawnSync(adb, ['devices'], { encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0) die(`adb devices failed: ${(r.stderr || r.error?.message || '').trim()}`);
  const pick = v.chooseDevice(v.parseAdbDevices(r.stdout), process.env.ANDROID_SERIAL || undefined);
  if (!pick.serial) die(pick.reason);
  console.log(pick.serial);
}

function arg(name) {
  const i = process.argv.indexOf(name);
  const val = i > 0 ? process.argv[i + 1] : undefined;
  if (!val) die(`missing ${name}`);
  return path.resolve(val);
}

function build() {
  const dist = arg('--dist');
  const work = arg('--work');
  if (!fs.existsSync(path.join(dist, 'index.html'))) die(`no web build in ${dist}`);
  const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'capacitor.config.json'), 'utf8'));
  const config = v.smokeConfig(shipped, { webDir: 'www' });
  const problems = v.checkSmokeConfig(shipped, config);
  if (problems.length) die(`smoke variant:\n  ${problems.join('\n  ')}`);

  fs.mkdirSync(work, { recursive: true });
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({
    name: 'shell-capacitor-smoke', private: true, license: pkg.license, dependencies: pkg.dependencies, devDependencies: pkg.devDependencies,
  }, null, 2));
  const nm = path.join(work, 'node_modules');
  if (!fs.existsSync(nm)) fs.symlinkSync(path.join(ROOT, 'node_modules'), nm, 'dir');
  fs.writeFileSync(path.join(work, 'capacitor.config.json'), JSON.stringify(config, null, 2));
  fs.rmSync(path.join(work, 'www'), { recursive: true, force: true });
  fs.cpSync(dist, path.join(work, 'www'), { recursive: true });

  const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: work, stdio: 'inherit', ...opts });
  const cap = path.join(ROOT, 'node_modules', '.bin', 'cap');
  if (!fs.existsSync(path.join(work, 'android'))) run(cap, ['add', 'android']);
  run(cap, ['sync', 'android']);

  const manifest = path.join(work, 'android/app/src/main/AndroidManifest.xml');
  fs.writeFileSync(manifest, v.patchSmokeManifest(patch.patchManifest(fs.readFileSync(manifest, 'utf8'))));
  const xmlDir = path.join(work, 'android/app/src/main/res/xml');
  fs.mkdirSync(xmlDir, { recursive: true });
  fs.writeFileSync(path.join(xmlDir, `${v.NETWORK_CONFIG}.xml`), v.networkSecurityConfig());
  const wrapper = path.join(work, 'android/gradle/wrapper/gradle-wrapper.properties');
  fs.writeFileSync(wrapper, patch.patchGradleWrapper(fs.readFileSync(wrapper, 'utf8')));
  fs.writeFileSync(path.join(work, 'android/local.properties'), patch.localProperties(SDK));

  const env = { ...process.env, ANDROID_HOME: SDK, JAVA_HOME: process.env.JAVA_HOME || path.join(os.homedir(), 'Android', 'jdk') };
  run('./gradlew', ['--quiet', 'assembleDebug'], { cwd: path.join(work, 'android'), env });
  const apk = path.join(work, 'android/app/build/outputs/apk/debug/app-debug.apk');
  if (!fs.existsSync(apk)) die('assembleDebug produced no APK');
  console.log(`APK ${apk}`);
}

const [cmd] = process.argv.slice(2);
if (cmd === 'preflight') preflight();
else if (cmd === 'build') build();
else die('usage: smoke-android.cjs preflight | build --dist DIR --work DIR');
