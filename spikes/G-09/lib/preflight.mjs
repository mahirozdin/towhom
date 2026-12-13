// SPDX-License-Identifier: AGPL-3.0-only
// Store-review preflight for a packaged web-view app: the settings that a store reviewer or the shell rules
// (.claude/rules/shells.md) reject. Blockers stop a signed build; warnings are printed. Static checks only:
// nothing here replaces the real review (P3.04, P18.03).
import fs from 'node:fs';
import path from 'node:path';

const f = (id, severity, message) => ({ id, severity, message });

function isLoopback(url) {
  try {
    const h = new URL(url).hostname;
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
  } catch { return false; }
}

/** capacitor.config.json object → findings. */
export function preflightCapacitor(cfg) {
  const out = [];
  const plats = [cfg.android || {}, cfg.ios || {}];
  if (cfg.webContentsDebuggingEnabled === true || plats.some((p) => p.webContentsDebuggingEnabled === true)) {
    out.push(f('cap-webview-debuggable', 'blocker', 'webContentsDebuggingEnabled is true: a release WebView must not be inspectable'));
  }
  // Capacitor loggingBehavior: "debug" (the default) logs only in debuggable builds, "production" logs in release
  // builds too, "none" never. A platform value overrides the top-level one.
  const logging = (p) => p.loggingBehavior ?? cfg.loggingBehavior ?? 'debug';
  if (plats.some((p) => logging(p) === 'production')) {
    out.push(f('cap-debug-logging', 'blocker', 'loggingBehavior "production" logs bridge traffic in release builds; use "none" (or "debug", which logs only in debuggable builds)'));
  }
  const server = cfg.server || {};
  if (typeof server.url === 'string' && server.url && !isLoopback(server.url)) {
    out.push(f('cap-remote-code', 'blocker', `server.url loads the app from ${server.url}: the bundle must ship inside the binary (App Review 2.5.2, shell rules)`));
  }
  if (server.cleartext === true) out.push(f('cap-cleartext', 'blocker', 'server.cleartext allows plain HTTP; the client talks HTTPS only'));
  if (plats.some((p) => p.allowMixedContent === true)) out.push(f('cap-mixed-content', 'blocker', 'allowMixedContent loads HTTP content into the HTTPS app'));
  if (!cfg.webDir) out.push(f('cap-no-bundle', 'blocker', 'no webDir: nothing is bundled into the binary'));
  if (typeof cfg.appId === 'string' && /(^|\.)(spike|example|test|demo)(\.|$)/i.test(cfg.appId)) {
    out.push(f('cap-placeholder-id', 'warn', `appId ${cfg.appId} is a placeholder; the store listing needs the final bundle id (M07/M08)`));
  }
  return out;
}

/** Electron main-process source → findings (text checks on the documented hardening flags). */
export function preflightElectron(src) {
  const out = [];
  const has = (re) => re.test(src);
  if (!has(/contextIsolation\s*:\s*true/) || has(/contextIsolation\s*:\s*false/)) out.push(f('el-context-isolation', 'blocker', 'contextIsolation must be true'));
  if (!has(/sandbox\s*:\s*true/) || has(/sandbox\s*:\s*false/)) out.push(f('el-sandbox', 'blocker', 'sandbox must be true'));
  if (!has(/nodeIntegration\s*:\s*false/) || has(/nodeIntegration\s*:\s*true/)) out.push(f('el-node-integration', 'blocker', 'nodeIntegration must be false'));
  if (!has(/['"]will-navigate['"]/) || !has(/setWindowOpenHandler\s*\(/)) out.push(f('el-navigation', 'blocker', 'navigation and new windows must be locked (will-navigate + setWindowOpenHandler)'));
  for (const m of src.matchAll(/loadURL\(\s*['"`](https?:\/\/[^'"`]+)['"`]/g)) {
    if (!isLoopback(m[1])) { out.push(f('el-remote-code', 'blocker', `loadURL(${m[1]}) loads app code remotely; bundle it`)); break; }
  }
  return out;
}

/**
 * Read an app directory (capacitor.config.json + package.json "main") and run the checks of the surfaces being
 * packaged: `capacitor` for iOS/Android targets, `electron` for desktop targets (both by default). A mobile-only
 * app (the shipping Capacitor shell) has no Electron main and is not judged on one.
 */
export function preflightApp(appDir, { capacitor = true, electron = true } = {}) {
  const r = { capacitor: [], electron: [], blockers: 0 };
  if (capacitor) {
    const cap = path.join(appDir, 'capacitor.config.json');
    if (fs.existsSync(cap)) r.capacitor = preflightCapacitor(JSON.parse(fs.readFileSync(cap, 'utf8')));
    else r.capacitor = [f('cap-missing', 'blocker', 'no capacitor.config.json')];
  }
  if (electron) {
    let main = null;
    try { main = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')).main; } catch { /* reported below */ }
    if (main && fs.existsSync(path.join(appDir, main))) r.electron = preflightElectron(fs.readFileSync(path.join(appDir, main), 'utf8'));
    else r.electron = [f('el-missing', 'blocker', 'package.json has no readable Electron "main"')];
  }
  r.blockers = [...r.capacitor, ...r.electron].filter((x) => x.severity === 'blocker').length;
  return r;
}
