// SPDX-License-Identifier: AGPL-3.0-only
// Generates (or refreshes) the native project for one platform and copies the one client build into it:
//   node scripts/native.cjs android [--build]   # Android project; --build also assembles the debug APK
//   node scripts/native.cjs ios                 # iOS project (any host; building it needs the Mac, MV-01)
// Steps: mobile client build (TOWHOM_SURFACE=mobile; skip with TOWHOM_SKIP_CLIENT_BUILD=1; it needs VITE_TOWHOM_BACKEND and
// TOWHOM_BACKEND_ORIGIN, the page origin is https://localhost / capacitor://localhost) → policy check → `cap add` when
// the project is missing → `cap sync` → configuration patches (src/nativePatch.cjs) and the iOS privacy manifest
// (src/privacy.cjs) → Android permission allowlist on the app manifest → optional Gradle assembleDebug, after which
// the merged manifest (Firebase and plugin permissions included) is checked against the same allowlist.
// Store packaging (AAB/APK, iOS archive, signing): `pnpm --filter shell-capacitor run package:<android|ios>`, which
// runs the G-09 scripts (spikes/G-09/scripts/sign.mjs) with this script as its `stage:<target>` build step.
// android/ and ios/ are generated and gitignored; nothing native is committed (I-01).
// Env (Android): JAVA_HOME (default ~/Android/jdk), ANDROID_HOME (default ~/Android/Sdk).
'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkClientBuild, checkConfig, checkPackage } = require('../src/policy.cjs');
const patch = require('../src/nativePatch.cjs');
const privacy = require('../src/privacy.cjs');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..', '..');
const [platform, ...flags] = process.argv.slice(2);

function die(msg) {
  console.error(`FAIL shell-capacitor — ${msg}`);
  process.exit(1);
}
function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit', ...opts });
}
function rewrite(file, fn) {
  if (!fs.existsSync(file)) die(`${path.relative(ROOT, file)} missing after cap sync`);
  const before = fs.readFileSync(file, 'utf8');
  const after = fn(before);
  if (after !== before) fs.writeFileSync(file, after);
}

function findFiles(dir, name) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, String(f)))
    .filter((f) => path.basename(f) === name);
}

if (platform !== 'android' && platform !== 'ios') die('usage: native.cjs android|ios [--build]');
const problems = [
  ...checkConfig(JSON.parse(fs.readFileSync(path.join(ROOT, 'capacitor.config.json'), 'utf8'))),
  ...checkPackage(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))),
];
if (problems.length) die(`policy:\n  ${problems.join('\n  ')}`);

// P16.21: the mobile client build sets its page CSP from a boot script that admits the user's server origin.
if (process.env.TOWHOM_SKIP_CLIENT_BUILD !== '1') {
  run('pnpm', ['--filter', 'client', 'run', 'build'], { cwd: REPO, env: { ...process.env, TOWHOM_SURFACE: 'mobile' } });
}
const indexHtml = path.join(ROOT, '..', 'client', 'dist', 'index.html');
if (!fs.existsSync(indexHtml)) die('no client build in apps/client/dist');
const buildProblems = checkClientBuild(fs.readFileSync(indexHtml, 'utf8'));
if (buildProblems.length) die(`client build:\n  ${buildProblems.join('\n  ')}`);

const cap = path.join(ROOT, 'node_modules', '.bin', 'cap');
if (!fs.existsSync(path.join(ROOT, platform))) run(cap, ['add', platform]);
run(cap, ['sync', platform]);

if (platform === 'android') {
  const sdk = process.env.ANDROID_HOME || path.join(os.homedir(), 'Android', 'Sdk');
  rewrite(path.join(ROOT, 'android/app/src/main/AndroidManifest.xml'), patch.patchManifest);
  rewrite(path.join(ROOT, 'android/gradle/wrapper/gradle-wrapper.properties'), patch.patchGradleWrapper);
  fs.writeFileSync(path.join(ROOT, 'android/local.properties'), patch.localProperties(sdk));
  const perms = privacy.checkPermissions([fs.readFileSync(path.join(ROOT, 'android/app/src/main/AndroidManifest.xml'), 'utf8')]);
  if (perms.length) die(`permissions:\n  ${perms.join('\n  ')}`);
  if (flags.includes('--build')) {
    const env = { ...process.env, ANDROID_HOME: sdk, JAVA_HOME: process.env.JAVA_HOME || path.join(os.homedir(), 'Android', 'jdk') };
    run('./gradlew', ['--quiet', 'assembleDebug'], { cwd: path.join(ROOT, 'android'), env });
    const apk = path.join(ROOT, 'android/app/build/outputs/apk/debug/app-debug.apk');
    if (!fs.existsSync(apk)) die('assembleDebug produced no APK');
    console.log(`APK ${path.relative(REPO, apk)} (${fs.statSync(apk).size} bytes)`);
    const merged = findFiles(path.join(ROOT, 'android/app/build/intermediates'), 'AndroidManifest.xml')
      .filter((f) => f.includes(`${path.sep}merged_manifest`));
    if (!merged.length) die('no merged AndroidManifest.xml to check the permissions of');
    const bad = privacy.checkPermissions(merged.map((f) => fs.readFileSync(f, 'utf8')));
    if (bad.length) die(`merged manifest permissions:\n  ${bad.join('\n  ')}`);
  }
} else {
  rewrite(path.join(ROOT, 'ios/App/App/Info.plist'), patch.patchInfoPlist);
  fs.writeFileSync(path.join(ROOT, 'ios/App/App', patch.PRIVACY_FILE), privacy.privacyManifest());
  rewrite(path.join(ROOT, 'ios/App/App.xcodeproj/project.pbxproj'), patch.patchPbxproj);
  console.log('iOS project apps/shell-capacitor/ios/App (build and sign on the Mac, MV-01 / M07)');
}
