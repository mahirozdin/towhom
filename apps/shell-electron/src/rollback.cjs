// SPDX-License-Identifier: AGPL-3.0-only
// Update rollback (blueprint §15.4, docs/self-hosting/distribution.md#rollback). After an update is installed the
// new version runs on trial: each launch counts, and the shell marks it healthy once its window is ready. A version
// that launches MAX_TRIAL_LAUNCHES times without becoming healthy (crash on start, blank window) is rolled back to
// the previous installation, which was kept as a backup, and is never offered again (`badVersions`).
// The state is one small JSON file in the profile directory (written atomically); the AppImage install/rollback
// (the one self-install mode, see updater.installMode) swaps whole files with a backup. fs is injected for tests.
'use strict';
const path = require('node:path');
const { compareVersions } = require('./updater.cjs');

const STATE_FILE = 'update-state.json';
const STATE_SCHEMA = 1;
const MAX_TRIAL_LAUNCHES = 2;
const MAX_BAD_VERSIONS = 20;

const empty = () => ({ schema: STATE_SCHEMA, pending: null, previous: null, badVersions: [] });

/** Reads the state file; a missing or unreadable file is the empty state (never blocks a launch). */
function loadState(fs, dir) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8'));
    if (!s || s.schema !== STATE_SCHEMA) return empty();
    return {
      schema: STATE_SCHEMA,
      pending: s.pending && typeof s.pending.version === 'string' ? { version: s.pending.version, launches: Number(s.pending.launches) || 0 } : null,
      previous: s.previous && typeof s.previous.version === 'string' ? { version: s.previous.version, backup: s.previous.backup ?? null } : null,
      badVersions: Array.isArray(s.badVersions) ? s.badVersions.filter((v) => typeof v === 'string').slice(-MAX_BAD_VERSIONS) : [],
    };
  } catch {
    return empty();
  }
}

/** Writes the state atomically (temp file + rename in the same directory). */
function saveState(fs, dir, state) {
  const file = path.join(dir, STATE_FILE);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** After an installed update: `to` runs on trial; `from` (and its backup, when the shell keeps one) is the rollback target. */
function recordInstalled(state, { from, to, backup = null }) {
  if (compareVersions(to, from) <= 0) throw new Error('rollback: an installed update must be newer');
  return { ...state, pending: { version: to, launches: 0 }, previous: { version: from, backup } };
}

/**
 * Called once per launch with the running version. Returns `{ state, decision }`:
 * `normal` (no update on trial), `trial` (counts this launch), `rollback` (the trial is exhausted: restore the
 * previous installation), `stale` (the update did not take, the old version still runs: forget the trial).
 */
function onLaunch(state, runningVersion) {
  const p = state.pending;
  if (!p) return { state, decision: 'normal' };
  if (p.version !== runningVersion) return { state: { ...state, pending: null }, decision: 'stale' };
  const launches = p.launches + 1;
  if (launches > MAX_TRIAL_LAUNCHES) return { state, decision: 'rollback' };
  return { state: { ...state, pending: { version: p.version, launches } }, decision: 'trial' };
}

/** The running version reached a ready window: the trial ends, the update is kept. */
function markHealthy(state, runningVersion) {
  if (!state.pending || state.pending.version !== runningVersion) return state;
  return { ...state, pending: null };
}

/** After the previous installation was restored: the failed version is remembered and never offered again. */
function recordRolledBack(state) {
  if (!state.pending) return state;
  const bad = [...state.badVersions.filter((v) => v !== state.pending.version), state.pending.version].slice(-MAX_BAD_VERSIONS);
  return { ...state, pending: null, previous: null, badVersions: bad };
}

/**
 * AppImage self-install: keeps the running file as `<target>.previous`, then moves the verified download over the
 * target with one rename (the download is written next to the target, so the rename is atomic). Returns the backup.
 */
function installAppImage(fs, { target, downloaded }) {
  if (path.dirname(path.resolve(downloaded)) !== path.dirname(path.resolve(target))) {
    throw new Error('rollback: the download must sit next to the AppImage (atomic rename)');
  }
  const backup = `${target}.previous`;
  fs.copyFileSync(target, backup);
  fs.chmodSync(downloaded, 0o755);
  fs.renameSync(downloaded, target);
  return backup;
}

/** AppImage rollback: the kept backup replaces the failed version (one rename). */
function rollbackAppImage(fs, { target, backup }) {
  if (!backup || !fs.existsSync(backup)) throw new Error('rollback: no previous installation kept');
  fs.renameSync(backup, target);
}

module.exports = {
  STATE_FILE,
  MAX_TRIAL_LAUNCHES,
  loadState,
  saveState,
  recordInstalled,
  onLaunch,
  markHealthy,
  recordRolledBack,
  installAppImage,
  rollbackAppImage,
};
