// SPDX-License-Identifier: AGPL-3.0-only
// Signed desktop auto-update metadata (blueprint §15.4, docs/self-hosting/distribution.md#desktop-auto-update).
// The update feed is one JSON document: the release manifest's exact bytes (base64) plus Ed25519 signatures over
// those bytes. Nothing in a manifest is trusted before a signature from a key in the build's update configuration
// verifies, and a downloaded artifact is used only when its size and SHA-256 match the signed manifest. An update
// replaces the whole application; no code is ever loaded remotely into the running app.
// Pure functions plus `checkForUpdate`, whose network (`fetch`) is injected; tests/updater.test.cjs covers them.
'use strict';
const crypto = require('node:crypto');

const MANIFEST_SCHEMA = 1;
const PRODUCT = 'towhom-desktop';
const CHANNELS = Object.freeze(['stable', 'beta']);
const PLATFORMS = Object.freeze(['darwin', 'win32', 'linux']);
const ARCHES = Object.freeze(['x64', 'arm64']);
/** Artifact kinds the updater knows; which ones it installs itself is `installMode` below. */
const ARTIFACT_KINDS = Object.freeze(['zip', 'nsis', 'appimage', 'deb']);
const MAX_FEED_BYTES = 256 * 1024;
const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
// DER prefix of an Ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows it.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

class UpdateError extends Error {
  constructor(message) {
    super(`update: ${message}`);
    this.name = 'UpdateError';
  }
}

/** Parses a semantic version; `null` when it is not one. */
function parseVersion(v) {
  if (typeof v !== 'string') return null;
  const m = SEMVER_RE.exec(v);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] };
}

/** -1 / 0 / 1 by semantic-version precedence (a pre-release sorts before its release). Throws on a non-version. */
function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new UpdateError(`not a version: ${!x ? a : b}`);
  for (const k of ['major', 'minor', 'patch']) {
    if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  }
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    if (i >= x.pre.length) return -1;
    if (i >= y.pre.length) return 1;
    const [p, q] = [x.pre[i], y.pre[i]];
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (p === q) continue;
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** An Ed25519 public key from base64 of its raw 32 bytes. */
function publicKeyFromRaw(base64) {
  const raw = Buffer.from(String(base64), 'base64');
  if (raw.length !== 32) throw new UpdateError('an update public key is 32 raw bytes (base64)');
  return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

function isHttpsUrl(u) {
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && !url.username && !url.password && url.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * Validates the update configuration a build carries (`update-config.json`, written by packaging/stage.cjs):
 * `{ feedUrl, channel, official, keys: [{ id, publicKey }] }`. `official: true` marks the official ToWhom release
 * feed (the official build sets it; an own build points at its own feed). Returns a normalized copy or throws.
 */
function parseUpdateConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : null;
  if (!c) throw new UpdateError('update configuration is not an object');
  if (!isHttpsUrl(c.feedUrl)) throw new UpdateError('feedUrl must be an https URL without credentials');
  const channel = c.channel === undefined ? 'stable' : c.channel;
  if (!CHANNELS.includes(channel)) throw new UpdateError(`unknown channel: ${channel}`);
  if (!Array.isArray(c.keys) || c.keys.length === 0) throw new UpdateError('at least one update public key');
  const keys = c.keys.map((k) => {
    if (!k || !KEY_ID_RE.test(k.id || '')) throw new UpdateError('every key has an id');
    publicKeyFromRaw(k.publicKey);
    return { id: k.id, publicKey: k.publicKey };
  });
  if (new Set(keys.map((k) => k.id)).size !== keys.length) throw new UpdateError('key ids are unique');
  if (c.official !== undefined && typeof c.official !== 'boolean') throw new UpdateError('official is a boolean');
  return Object.freeze({ feedUrl: new URL(c.feedUrl).href, channel, official: c.official === true, keys: Object.freeze(keys) });
}

/**
 * I-12: with a custom server address nothing calls official endpoints, so the official feed is used only while the
 * app's server is the official cloud (`serverOfficial` from the `GET /v1/capabilities` handshake). A build's own
 * (non-official) feed is always allowed.
 */
function feedAllowed(config, { serverOfficial }) {
  if (!config || !isHttpsUrl(config.feedUrl)) return false;
  return config.official !== true || serverOfficial === true;
}

function validateManifest(m) {
  if (!m || typeof m !== 'object') throw new UpdateError('manifest is not an object');
  if (m.schema !== MANIFEST_SCHEMA) throw new UpdateError(`unsupported manifest schema ${m.schema}`);
  if (m.product !== PRODUCT) throw new UpdateError('manifest is for another product');
  if (!CHANNELS.includes(m.channel)) throw new UpdateError('manifest channel unknown');
  if (!parseVersion(m.version)) throw new UpdateError('manifest version is not a semantic version');
  if (m.minimumVersion !== undefined && !parseVersion(m.minimumVersion)) {
    throw new UpdateError('minimumVersion is not a semantic version');
  }
  const pct = m.rolloutPercent === undefined ? 100 : m.rolloutPercent;
  if (!Number.isInteger(pct) || pct < 0 || pct > 100) throw new UpdateError('rolloutPercent is 0..100');
  if (!Array.isArray(m.artifacts) || m.artifacts.length === 0) throw new UpdateError('manifest has no artifacts');
  const seen = new Set();
  const artifacts = m.artifacts.map((a) => {
    if (!a || !PLATFORMS.includes(a.platform) || !ARCHES.includes(a.arch) || !ARTIFACT_KINDS.includes(a.kind)) {
      throw new UpdateError('artifact platform/arch/kind unknown');
    }
    if (!isHttpsUrl(a.url)) throw new UpdateError('artifact URL must be https');
    if (!SHA256_RE.test(a.sha256 || '')) throw new UpdateError('artifact sha256 is 64 lowercase hex');
    if (!Number.isInteger(a.size) || a.size <= 0 || a.size > MAX_ARTIFACT_BYTES) {
      throw new UpdateError('artifact size out of range');
    }
    const key = `${a.platform}/${a.arch}/${a.kind}`;
    if (seen.has(key)) throw new UpdateError(`duplicate artifact ${key}`);
    seen.add(key);
    return Object.freeze({ platform: a.platform, arch: a.arch, kind: a.kind, url: a.url, sha256: a.sha256, size: a.size });
  });
  return Object.freeze({
    schema: m.schema,
    product: m.product,
    channel: m.channel,
    version: m.version,
    minimumVersion: m.minimumVersion,
    releasedAt: typeof m.releasedAt === 'string' ? m.releasedAt : undefined,
    rolloutPercent: pct,
    artifacts: Object.freeze(artifacts),
  });
}

/**
 * Verifies a signed feed document `{ manifest: base64, signatures: [{ keyId, sig }] }` against the configured keys
 * and returns the validated manifest. One valid signature from a configured key is required (key rotation: a new
 * build trusts the old and the new key while the feed is signed by both). Anything else throws.
 */
function verifyFeed(feed, keys) {
  if (!feed || typeof feed !== 'object' || typeof feed.manifest !== 'string' || !Array.isArray(feed.signatures)) {
    throw new UpdateError('feed is not a signed manifest document');
  }
  const bytes = Buffer.from(feed.manifest, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_FEED_BYTES) throw new UpdateError('manifest size out of range');
  const trusted = new Map(keys.map((k) => [k.id, publicKeyFromRaw(k.publicKey)]));
  const verified = feed.signatures.some((s) => {
    if (!s || typeof s.keyId !== 'string' || typeof s.sig !== 'string') return false;
    const key = trusted.get(s.keyId);
    if (!key) return false;
    const sig = Buffer.from(s.sig, 'base64');
    if (sig.length !== 64) return false;
    try {
      return crypto.verify(null, bytes, key, sig);
    } catch {
      return false;
    }
  });
  if (!verified) throw new UpdateError('no valid signature from a trusted update key');
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new UpdateError('signed manifest is not JSON');
  }
  return validateManifest(parsed);
}

/** Signs manifest bytes (release tooling and tests): returns the feed document. `keys`: [{ id, privateKey }]. */
function signFeed(manifestBytes, keys) {
  const bytes = Buffer.from(manifestBytes);
  return {
    manifest: bytes.toString('base64'),
    signatures: keys.map((k) => ({ keyId: k.id, sig: crypto.sign(null, bytes, k.privateKey).toString('base64') })),
  };
}

/** Deterministic staged-rollout bucket 0..99 of this installation for this version (the install ID never leaves the device). */
function rolloutBucket(installId, version) {
  const h = crypto.createHash('sha256').update(`${installId}:${version}`).digest();
  return h.readUInt32BE(0) % 100;
}

/**
 * How this installation updates. Self-install happens only where the shell can replace the whole app atomically
 * and roll it back: an AppImage on Linux. A deb belongs to the package manager and Flatpak to its own runtime
 * (updates: notify / none). macOS (zip) and Windows (NSIS) installs need the signed installers (TODO P16.11) and
 * notify until then.
 */
function installMode({ platform, env = {}, flatpakInfo = false }) {
  if (platform === 'linux') {
    if (env.FLATPAK_ID || flatpakInfo) return { kind: null, mode: 'none' };
    if (env.APPIMAGE) return { kind: 'appimage', mode: 'self' };
    return { kind: 'deb', mode: 'notify' };
  }
  if (platform === 'darwin') return { kind: 'zip', mode: 'notify' };
  if (platform === 'win32') return { kind: 'nsis', mode: 'notify' };
  return { kind: null, mode: 'none' };
}

/**
 * Picks the update this installation should take from a verified manifest, or `{ update: null, reason }`.
 * Never offers a version that is not newer than the running one (no downgrade through the feed: a rollback is a
 * local action), a version that already failed its trial launches (`badVersions`), another channel, or an
 * installation outside the staged-rollout bucket. Below `minimumVersion` the update is `required` and the
 * rollout bucket does not apply.
 */
function selectUpdate(manifest, { currentVersion, platform, arch, kind, channel, installId, badVersions = [] }) {
  if (manifest.channel !== channel) return { update: null, reason: 'channel' };
  if (compareVersions(manifest.version, currentVersion) <= 0) return { update: null, reason: 'not-newer' };
  if (badVersions.includes(manifest.version)) return { update: null, reason: 'rolled-back' };
  const artifact = manifest.artifacts.find((a) => a.platform === platform && a.arch === arch && a.kind === kind);
  if (!artifact) return { update: null, reason: 'no-artifact' };
  const required = manifest.minimumVersion !== undefined && compareVersions(currentVersion, manifest.minimumVersion) < 0;
  if (!required && rolloutBucket(installId, manifest.version) >= manifest.rolloutPercent) {
    return { update: null, reason: 'rollout' };
  }
  return { update: { version: manifest.version, required, artifact }, reason: null };
}

/** Throws unless `bytes` are exactly the signed artifact (size and SHA-256). */
function verifyArtifact(bytes, artifact) {
  const buf = Buffer.from(bytes);
  if (buf.length !== artifact.size) throw new UpdateError('artifact size does not match the signed manifest');
  const digest = crypto.createHash('sha256').update(buf).digest('hex');
  if (digest !== artifact.sha256) throw new UpdateError('artifact SHA-256 does not match the signed manifest');
  return buf;
}

/**
 * Fetches and verifies the feed, then selects. `fetch` is injected (Electron `net.fetch` in the shell). Returns
 * `{ update, reason }`; `reason: 'feed-not-allowed'` when I-12 forbids calling the feed.
 */
async function checkForUpdate({ fetch, config, serverOfficial, ...install }) {
  if (!feedAllowed(config, { serverOfficial })) return { update: null, reason: 'feed-not-allowed' };
  const res = await fetch(config.feedUrl, { redirect: 'error', cache: 'no-store' });
  if (!res.ok) throw new UpdateError(`feed answered ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_FEED_BYTES * 2) throw new UpdateError('feed too large');
  let feed;
  try {
    feed = JSON.parse(text);
  } catch {
    throw new UpdateError('feed is not JSON');
  }
  const manifest = verifyFeed(feed, config.keys);
  return selectUpdate(manifest, { channel: config.channel, ...install });
}

module.exports = {
  MANIFEST_SCHEMA,
  PRODUCT,
  CHANNELS,
  PLATFORMS,
  ARCHES,
  ARTIFACT_KINDS,
  UpdateError,
  parseVersion,
  compareVersions,
  publicKeyFromRaw,
  parseUpdateConfig,
  feedAllowed,
  validateManifest,
  verifyFeed,
  signFeed,
  rolloutBucket,
  installMode,
  selectUpdate,
  verifyArtifact,
  checkForUpdate,
};
