// SPDX-License-Identifier: AGPL-3.0-only
// The shell's update lifecycle: glue between updater.cjs (signed metadata, selection, artifact check) and
// rollback.cjs (trial launches, rollback). shell.cjs starts it only in a packaged build that carries an
// `update-config.json` (packaging/stage.cjs); a development run and an own build without a feed have no updater.
// Electron, fs and the network are injected so tests/updateLifecycle.test.cjs drives it without a real app.
'use strict';
const path = require('node:path');
const updater = require('./updater.cjs');
const rollback = require('./rollback.cjs');

const CONFIG_FILE = 'update-config.json';
const INSTALL_ID_FILE = 'update-install-id';

/** The build's update configuration next to the app code, or `null` when the build has none. Invalid → throws. */
function readUpdateConfig(fs, appDir) {
  const file = path.join(appDir, CONFIG_FILE);
  if (!fs.existsSync(file)) return null;
  return updater.parseUpdateConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/** A random per-installation ID used only for the local staged-rollout bucket; it is never sent anywhere. */
function installId(fs, dir, randomBytes) {
  const file = path.join(dir, INSTALL_ID_FILE);
  try {
    const id = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{32}$/.test(id)) return id;
  } catch {
    // first launch
  }
  const id = randomBytes(16).toString('hex');
  fs.writeFileSync(file, id, { mode: 0o600 });
  return id;
}

/**
 * Runs the launch step and returns the controller. `{ decision }` is the rollback decision of this launch; when it
 * is `rollback` the previous AppImage is already back in place and the caller relaunches it (`relaunchPath`).
 * `ready()` ends a trial; `check({ serverOfficial })` checks the feed and, where the shell installs itself
 * (AppImage), downloads, verifies and installs the update, which then runs on trial at the next launch. While an
 * installed update is still pending (not yet launched, or on trial) no further update is installed (`update-pending`).
 */
function startUpdateLifecycle({ fs, dir, config, version, platform, arch, env, flatpakInfo, fetch, randomBytes }) {
  const mode = updater.installMode({ platform, env, flatpakInfo });
  const target = mode.mode === 'self' ? env.APPIMAGE : null;
  let state = rollback.loadState(fs, dir);
  const launch = rollback.onLaunch(state, version);
  state = launch.state;
  let relaunchPath = null;
  if (launch.decision === 'rollback') {
    const backup = state.previous && state.previous.backup;
    if (target && backup && fs.existsSync(backup)) {
      rollback.rollbackAppImage(fs, { target, backup });
      relaunchPath = target;
    }
    state = rollback.recordRolledBack(state);
  }
  rollback.saveState(fs, dir, state);

  return {
    decision: launch.decision,
    relaunchPath,
    mode,
    ready() {
      const next = rollback.markHealthy(state, version);
      if (next !== state) {
        state = next;
        rollback.saveState(fs, dir, state);
      }
    },
    async check({ serverOfficial }) {
      if (!config || mode.mode === 'none') return { update: null, reason: 'no-updater' };
      const result = await updater.checkForUpdate({
        fetch,
        config,
        serverOfficial,
        currentVersion: version,
        platform,
        arch,
        kind: mode.kind,
        installId: installId(fs, dir, randomBytes),
        badVersions: state.badVersions,
      });
      if (!result.update || mode.mode !== 'self') return { ...result, installed: false };
      // An installed update that has not yet proven healthy (waiting for the restart, or on trial) holds the
      // rollback target in `.previous`: installing again would copy the unproven build over it, so rollback would
      // restore a broken build. The next update installs once the trial ends (markHealthy clears `pending`).
      if (state.pending) return { ...result, installed: false, reason: 'update-pending' };
      const { artifact } = result.update;
      const res = await fetch(artifact.url, { redirect: 'follow', cache: 'no-store' });
      if (!res.ok) throw new updater.UpdateError(`artifact download answered ${res.status}`);
      const bytes = updater.verifyArtifact(Buffer.from(await res.arrayBuffer()), artifact);
      const downloaded = `${target}.download`;
      fs.writeFileSync(downloaded, bytes, { mode: 0o600 });
      const backup = rollback.installAppImage(fs, { target, downloaded });
      state = rollback.recordInstalled(state, { from: version, to: result.update.version, backup });
      rollback.saveState(fs, dir, state);
      return { ...result, installed: true };
    },
  };
}

module.exports = { CONFIG_FILE, readUpdateConfig, installId, startUpdateLifecycle };
