// SPDX-License-Identifier: AGPL-3.0-only
// G-09 local signing plans for the five packaged targets (macOS, Windows, Linux, iOS, Android).
// A plan is data: ordered steps of argv + environment, where every credential is a reference {env: NAME} that
// is resolved only when a step runs (resolveStep), so a plan can be printed, logged or diffed without a secret.
// Unsigned mode (the default) has no signing step and needs no credential. Signed mode needs every variable of
// SIGNED_ENV[target]; key files must be absolute paths that resolve outside the repository. Any CI marker refuses
// both modes: signing and mobile/Apple builds are local or Mac-mini work only (I-18, ADR-0018).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BUILDER_CONFIG = path.resolve(HERE, '../config/electron-builder.json');
export const MAC_ENTITLEMENTS = path.resolve(HERE, '../config/entitlements.mac.plist');

export const TARGETS = Object.freeze(['macos', 'windows', 'linux', 'ios', 'android']);
export const MODES = Object.freeze(['unsigned', 'signed']);

/** Credentials per target in signed mode: file = absolute path outside the repo, secret = never printed, id = plain value. */
export const SIGNED_ENV = Object.freeze({
  macos: { TOWHOM_MAC_CERT_P12: 'file', TOWHOM_MAC_CERT_PASSWORD: 'secret', TOWHOM_ASC_KEY_P8: 'file', TOWHOM_ASC_KEY_ID: 'id', TOWHOM_ASC_ISSUER_ID: 'id' },
  windows: { TOWHOM_WIN_CERT_PFX: 'file', TOWHOM_WIN_CERT_PASSWORD: 'secret' },
  linux: { TOWHOM_GPG_KEY_ID: 'id' },
  ios: { TOWHOM_ASC_KEY_P8: 'file', TOWHOM_ASC_KEY_ID: 'id', TOWHOM_ASC_ISSUER_ID: 'id', TOWHOM_APPLE_TEAM_ID: 'id' },
  android: { TOWHOM_ANDROID_KEYSTORE: 'file', TOWHOM_ANDROID_KS_PASSWORD: 'secret', TOWHOM_ANDROID_KEY_ALIAS: 'id', TOWHOM_ANDROID_KEY_PASSWORD: 'secret' },
});

const HOSTS = Object.freeze({ macos: ['darwin'], ios: ['darwin'], windows: ['win32'], linux: ['linux'], android: ['linux', 'darwin'] });

/** Environment variables that mark a CI runner (GitHub Actions incl. self-hosted, GitLab, Buildkite, Jenkins, Azure). */
export const CI_VARS = Object.freeze(['CI', 'GITHUB_ACTIONS', 'RUNNER_NAME', 'GITLAB_CI', 'BUILDKITE', 'JENKINS_URL', 'TF_BUILD']);

export class PlanError extends Error {
  constructor(code, message, details = []) {
    super(message);
    this.name = 'PlanError';
    this.code = code;
    this.details = details;
  }
}

export function ciMarker(env) {
  for (const k of CI_VARS) {
    const v = env[k];
    if (v === undefined) continue;
    const t = String(v).trim().toLowerCase();
    if (t === '' || t === 'false' || t === '0') continue;
    return k;
  }
  return null;
}

const ref = (name) => ({ env: name });
const isRef = (v) => v !== null && typeof v === 'object' && typeof v.env === 'string';

function inside(root, p) {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function checkCredentials(target, env, repoRoot) {
  const spec = SIGNED_ENV[target];
  const missing = Object.keys(spec).filter((k) => env[k] === undefined || String(env[k]).trim() === '');
  if (missing.length) throw new PlanError('MISSING_ENV', `signed ${target} needs ${missing.join(', ')}`, missing);
  const realRoot = fs.realpathSync(repoRoot);
  for (const [k, kind] of Object.entries(spec)) {
    if (kind !== 'file') continue;
    const p = env[k];
    if (!path.isAbsolute(p)) throw new PlanError('SECRET_PATH_NOT_ABSOLUTE', `${k} must be an absolute path outside the repository`, [k]);
    if (!fs.existsSync(p)) throw new PlanError('SECRET_FILE_MISSING', `${k} points to a file that does not exist`, [k]);
    if (inside(realRoot, fs.realpathSync(p)) || inside(path.resolve(repoRoot), path.resolve(p))) {
      throw new PlanError('SECRET_IN_REPO', `${k} resolves inside the repository; keep signing material outside it`, [k]);
    }
  }
}

function appPackage(appDir) {
  try { return JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')) || {}; } catch { return {}; }
}

/**
 * The build step: an app that defines `stage:<target>` (the shipping Capacitor shell: client build, policy check,
 * generated native project with its configuration patches) runs that; otherwise `npm run build`.
 */
function buildStep(target, pkg) {
  const stage = `stage:${target}`;
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  return step('build', ['npm', 'run', Object.hasOwn(scripts, stage) ? stage : 'build']);
}

const step = (id, run, extra = {}) => ({ id, run, env: {}, passEnv: [], signing: false, ...extra });

function electronSteps(target, signed, out, version) {
  const flag = { macos: ['--mac', 'dmg', 'zip', '--universal'], windows: ['--win', 'nsis', '--x64'], linux: ['--linux', 'AppImage', 'deb', '--x64'] }[target];
  const run = ['npx', '--no-install', 'electron-builder', ...flag, '--projectDir', '.', '--config', BUILDER_CONFIG,
    `-c.directories.output=${out}`, '--publish', 'never'];
  if (target === 'macos') run.push(`-c.mac.entitlements=${MAC_ENTITLEMENTS}`, `-c.mac.entitlementsInherit=${MAC_ENTITLEMENTS}`);
  const steps = [];
  if (!signed) {
    if (target === 'macos') run.push('-c.mac.identity=null');
    steps.push(step('package', run, { env: { CSC_IDENTITY_AUTO_DISCOVERY: 'false' } }));
    return steps;
  }
  if (target === 'macos') {
    const dmg = path.join(out, `ToWhom-${version}-mac-universal.dmg`);
    const asc = ['--key', ref('TOWHOM_ASC_KEY_P8'), '--key-id', ref('TOWHOM_ASC_KEY_ID'), '--issuer', ref('TOWHOM_ASC_ISSUER_ID')];
    steps.push(step('package-sign', run, { signing: true, env: { CSC_LINK: ref('TOWHOM_MAC_CERT_P12'), CSC_KEY_PASSWORD: ref('TOWHOM_MAC_CERT_PASSWORD') } }));
    steps.push(step('notarize', ['xcrun', 'notarytool', 'submit', dmg, ...asc, '--wait'], { signing: true }));
    steps.push(step('staple', ['xcrun', 'stapler', 'staple', dmg], { signing: true }));
    steps.push(step('verify-codesign', ['codesign', '--verify', '--deep', '--strict', '--verbose=2', path.join(out, 'mac-universal', 'ToWhom.app')]));
    steps.push(step('verify-gatekeeper', ['spctl', '--assess', '--type', 'open', '--context', 'context:primary-signature', '-v', dmg]));
  } else if (target === 'windows') {
    steps.push(step('package-sign', run, { signing: true, env: { WIN_CSC_LINK: ref('TOWHOM_WIN_CERT_PFX'), WIN_CSC_KEY_PASSWORD: ref('TOWHOM_WIN_CERT_PASSWORD') } }));
    steps.push(step('verify-signtool', ['signtool', 'verify', '/pa', '/v', path.join(out, `ToWhom-${version}-win-x64.exe`)]));
  } else {
    steps.push(step('package', run, { env: { CSC_IDENTITY_AUTO_DISCOVERY: 'false' } }));
  }
  return steps;
}

function androidSteps(signed, out, version) {
  const aab = path.join('android', 'app', 'build', 'outputs', 'bundle', 'release', 'app-release.aab');
  const apkDir = path.join('android', 'app', 'build', 'outputs', 'apk', 'release');
  const apk = path.join(apkDir, 'app-release-unsigned.apk');
  const steps = [
    step('cap-sync', ['npx', '--no-install', 'cap', 'sync', 'android']),
    step('bundle', [path.join('android', 'gradlew'), '-p', 'android', ':app:bundleRelease']),
    // The APK for distribution outside Play where permitted (P16.09); Play itself gets the AAB.
    step('apk', [path.join('android', 'gradlew'), '-p', 'android', ':app:assembleRelease']),
  ];
  if (!signed) {
    steps.push(step('collect', ['@copy', aab, path.join(out, `ToWhom-${version}-android-unsigned.aab`)]));
    steps.push(step('collect-apk', ['@copy', apk, path.join(out, `ToWhom-${version}-android-unsigned.apk`)]));
    return steps;
  }
  const signedAab = path.join(out, `ToWhom-${version}-android.aab`);
  steps.push(step('sign', ['jarsigner', '-keystore', ref('TOWHOM_ANDROID_KEYSTORE'),
    '-storepass:env', 'TOWHOM_ANDROID_KS_PASSWORD', '-keypass:env', 'TOWHOM_ANDROID_KEY_PASSWORD',
    '-sigalg', 'SHA256withRSA', '-digestalg', 'SHA-256', '-signedjar', signedAab, aab, ref('TOWHOM_ANDROID_KEY_ALIAS')],
  { signing: true, passEnv: ['TOWHOM_ANDROID_KS_PASSWORD', 'TOWHOM_ANDROID_KEY_PASSWORD'] }));
  steps.push(step('verify-jar', ['jarsigner', '-verify', '-strict', signedAab]));
  // An APK needs the v2+ APK signature (apksigner, after zipalign), not a JAR signature; same credentials.
  const aligned = path.join(apkDir, 'app-release-aligned.apk');
  const signedApk = path.join(out, `ToWhom-${version}-android.apk`);
  steps.push(step('align-apk', ['zipalign', '-p', '-f', '4', apk, aligned]));
  steps.push(step('sign-apk', ['apksigner', 'sign', '--ks', ref('TOWHOM_ANDROID_KEYSTORE'),
    '--ks-key-alias', ref('TOWHOM_ANDROID_KEY_ALIAS'), '--ks-pass', 'env:TOWHOM_ANDROID_KS_PASSWORD',
    '--key-pass', 'env:TOWHOM_ANDROID_KEY_PASSWORD', '--out', signedApk, aligned],
  { signing: true, passEnv: ['TOWHOM_ANDROID_KS_PASSWORD', 'TOWHOM_ANDROID_KEY_PASSWORD'] }));
  steps.push(step('verify-apk', ['apksigner', 'verify', '--verbose', signedApk]));
  return steps;
}

function iosSteps(signed, out, version) {
  const archive = path.join(out, 'App.xcarchive');
  const base = ['xcodebuild', '-project', path.join('ios', 'App', 'App.xcodeproj'), '-scheme', 'App', '-configuration', 'Release',
    '-destination', 'generic/platform=iOS', '-archivePath', archive, 'archive'];
  const asc = ['-allowProvisioningUpdates', '-authenticationKeyPath', ref('TOWHOM_ASC_KEY_P8'),
    '-authenticationKeyID', ref('TOWHOM_ASC_KEY_ID'), '-authenticationKeyIssuerID', ref('TOWHOM_ASC_ISSUER_ID')];
  const steps = [step('cap-sync', ['npx', '--no-install', 'cap', 'sync', 'ios'])];
  if (!signed) {
    steps.push(step('archive', [...base, 'CODE_SIGNING_ALLOWED=NO', 'CODE_SIGNING_REQUIRED=NO', 'CODE_SIGN_IDENTITY=']));
    steps.push(step('collect', ['ditto', '-c', '-k', '--keepParent', archive, path.join(out, `ToWhom-${version}-ios-unsigned.xcarchive.zip`)]));
    return steps;
  }
  const plist = path.join(out, 'ExportOptions.plist');
  steps.push(step('archive-sign', [...base, ...asc, ['DEVELOPMENT_TEAM=', ref('TOWHOM_APPLE_TEAM_ID')]], { signing: true }));
  steps.push(step('export-options', ['@export-options', plist, ref('TOWHOM_APPLE_TEAM_ID')]));
  steps.push(step('export', ['xcodebuild', '-exportArchive', '-archivePath', archive, '-exportPath', out,
    '-exportOptionsPlist', plist, ...asc], { signing: true }));
  steps.push(step('verify-codesign', ['codesign', '--verify', '--deep', '--strict', '--verbose=2',
    path.join(archive, 'Products', 'Applications', 'App.app')]));
  return steps;
}

const PATTERNS = {
  macos: ['*.dmg', '*.zip'], windows: ['*.exe'], linux: ['*.AppImage', '*.deb'],
  android: ['*.aab', '*.apk'], ios: { unsigned: ['*.xcarchive.zip'], signed: ['*.ipa'] },
};

/**
 * Build the plan for one target. Throws PlanError: CI, UNKNOWN_TARGET, BAD_MODE, MISSING_ENV,
 * SECRET_PATH_NOT_ABSOLUTE, SECRET_FILE_MISSING, SECRET_IN_REPO.
 */
export function buildPlan(target, { mode = 'unsigned', env = {}, repoRoot, appDir, outDir } = {}) {
  const ci = ciMarker(env);
  if (ci) throw new PlanError('CI', `refused: ${ci} is set. Signing and packaging run locally, never in CI (I-18)`, [ci]);
  if (!TARGETS.includes(target)) throw new PlanError('UNKNOWN_TARGET', `unknown target "${target}" (one of ${TARGETS.join(', ')})`);
  if (!MODES.includes(mode)) throw new PlanError('BAD_MODE', `unknown mode "${mode}" (unsigned or signed)`);
  if (!repoRoot || !appDir) throw new PlanError('USAGE', 'repoRoot and appDir are required');
  const signed = mode === 'signed';
  if (signed) checkCredentials(target, env, repoRoot);

  const out = path.resolve(outDir || path.join(repoRoot, 'spikes', 'G-09', 'out', `${target}-${mode}`));
  const pkg = appPackage(appDir);
  const version = pkg.version || '0.0.0';
  const steps = [buildStep(target, pkg)];
  if (target === 'android') steps.push(...androidSteps(signed, out, version));
  else if (target === 'ios') steps.push(...iosSteps(signed, out, version));
  else steps.push(...electronSteps(target, signed, out, version));

  const patterns = Array.isArray(PATTERNS[target]) ? PATTERNS[target] : PATTERNS[target][mode];
  const sums = path.join(out, 'SHA256SUMS');
  steps.push(step('checksums', ['@checksums', out, ...patterns]));
  if (signed && target === 'linux') {
    steps.push(step('checksums-sign', ['gpg', '--batch', '--yes', '--local-user', ref('TOWHOM_GPG_KEY_ID'), '--armor',
      '--detach-sign', '--output', `${sums}.asc`, sums], { signing: true }));
    steps.push(step('checksums-verify', ['gpg', '--verify', `${sums}.asc`, sums]));
  }
  return {
    target, mode, version, appDir: path.resolve(appDir), outDir: out, hosts: HOSTS[target],
    requiredEnv: signed ? Object.keys(SIGNED_ENV[target]) : [], steps,
  };
}

export const hostOk = (plan, platform) => plan.hosts.includes(platform);

function shellQuote(s) { return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`; }

function renderArg(a) {
  if (isRef(a)) return `$${a.env}`;
  if (Array.isArray(a)) return a.map((p) => (isRef(p) ? `$${p.env}` : p)).join('');
  return shellQuote(a);
}

/** One printable line; credential references stay `$NAME`, values are never looked up. */
export function renderStep(s) {
  const env = Object.entries(s.env || {}).map(([k, v]) => `${k}=${isRef(v) ? `$${v.env}` : shellQuote(v)}`);
  return [...env, ...s.run.map(renderArg)].join(' ');
}

function need(env, name) {
  const v = env[name];
  if (v === undefined || v === '') throw new PlanError('MISSING_ENV', `${name} is not set`, [name]);
  return String(v);
}

/** Resolve a step for execution: argv with values, plus the child-only environment additions. */
export function resolveStep(s, env) {
  const one = (a) => (isRef(a) ? need(env, a.env) : a);
  const argv = s.run.map((a) => (Array.isArray(a) ? a.map(one).join('') : one(a)));
  const childEnv = {};
  for (const [k, v] of Object.entries(s.env || {})) childEnv[k] = one(v);
  for (const k of s.passEnv || []) childEnv[k] = need(env, k);
  return { argv, env: childEnv };
}
