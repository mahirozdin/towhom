// SPDX-License-Identifier: AGPL-3.0-only
// Stages the desktop app (blueprint §15.4, docs/self-hosting/distribution.md#staging): the pinned Electron runtime
// plus `resources/app` = the shell's src/, the one client build (client-dist/), a package.json carrying the release
// version, and the optional update configuration (update-config.json: feed URL + public keys, never a private key).
// The app is bundled, never remote-loaded. The result is a runnable unpacked app for Linux or Windows that the
// installer tools wrap (AppImage/deb, NSIS; TODO P16.11), and `SHA256SUMS` over the app files, sorted, so two
// stagings of the same inputs are byte-identical. A macOS bundle is assembled by the signing pipeline (M07).
//
//   node packaging/stage.cjs --client-dist ../client/dist --out DIR --version 1.2.3 \
//     [--electron-dist node_modules/electron/dist] [--platform linux] [--update-config FILE]
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseVersion, parseUpdateConfig } = require('../src/updater.cjs');
const { STAGE_PLATFORMS } = require('./targets.cjs');

const SHELL_DIR = path.resolve(__dirname, '..');

function copyTree(from, to) {
  fs.cpSync(from, to, { recursive: true, dereference: true, preserveTimestamps: false });
}

function listFiles(root, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(root, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

/** `sha256  path` lines over every file under `root`, sorted by path. */
function sha256sums(root) {
  return listFiles(root)
    .map((f) => `${crypto.createHash('sha256').update(fs.readFileSync(path.join(root, f))).digest('hex')}  ${f}`)
    .join('\n') + '\n';
}

/**
 * Stages the app into `outDir` (must not exist). Returns `{ appDir, root, binary }`; `root`/`binary` are null
 * without `electronDist` (app directory only).
 */
function stageApp({ clientDist, outDir, version, electronDist = null, platform = process.platform, updateConfig = null }) {
  if (!parseVersion(version)) throw new Error(`stage: --version must be a semantic version (got ${version})`);
  if (!fs.existsSync(path.join(clientDist, 'index.html'))) {
    throw new Error(`stage: ${clientDist} is not a client build (no index.html); run pnpm --filter client build`);
  }
  if (fs.existsSync(outDir)) throw new Error(`stage: ${outDir} already exists`);
  const config = updateConfig === null ? null : parseUpdateConfig(updateConfig);

  let root = null;
  let binary = null;
  let appDir = outDir;
  if (electronDist) {
    const layout = STAGE_PLATFORMS[platform];
    if (!layout) throw new Error(`stage: platform ${platform} is assembled by its signing pipeline, not here`);
    root = outDir;
    copyTree(electronDist, root);
    // The bundled sample app must not ship: only resources/app runs.
    fs.rmSync(path.join(root, layout.resources, 'default_app.asar'), { force: true });
    binary = path.join(root, layout.renameTo);
    fs.renameSync(path.join(root, layout.binary), binary);
    appDir = path.join(root, layout.resources, 'app');
  }
  fs.mkdirSync(appDir, { recursive: true });
  copyTree(path.join(SHELL_DIR, 'src'), path.join(appDir, 'src'));
  copyTree(clientDist, path.join(appDir, 'client-dist'));
  const pkg = JSON.parse(fs.readFileSync(path.join(SHELL_DIR, 'package.json'), 'utf8'));
  const appPkg = {
    name: 'towhom',
    productName: 'ToWhom',
    version,
    license: pkg.license,
    description: pkg.description,
    main: pkg.main,
  };
  fs.writeFileSync(path.join(appDir, 'package.json'), `${JSON.stringify(appPkg, null, 2)}\n`);
  if (config) fs.writeFileSync(path.join(appDir, 'update-config.json'), `${JSON.stringify(config, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'SHA256SUMS'), sha256sums(appDir));
  return { appDir, root, binary };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    if (!k.startsWith('--') || argv[i + 1] === undefined) throw new Error(`stage: bad argument ${k}`);
    out[k.slice(2)] = argv[i + 1];
  }
  return out;
}

if (require.main === module) {
  try {
    const a = parseArgs(process.argv.slice(2));
    const r = stageApp({
      clientDist: path.resolve(a['client-dist'] || path.join(SHELL_DIR, '..', 'client', 'dist')),
      outDir: path.resolve(a.out || ''),
      version: a.version,
      electronDist: a['electron-dist'] ? path.resolve(a['electron-dist']) : null,
      platform: a.platform || process.platform,
      updateConfig: a['update-config'] ? JSON.parse(fs.readFileSync(a['update-config'], 'utf8')) : null,
    });
    process.stdout.write(`${JSON.stringify(r)}\n`);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}

module.exports = { stageApp, sha256sums, listFiles };
