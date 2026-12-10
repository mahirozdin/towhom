// SPDX-License-Identifier: AGPL-3.0-only
// Release hashes (distribution: every release has hashes): sha256sum-compatible SHA256SUMS, sorted, verifiable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256File, writeSums, verifySums, collectArtifacts } from '../lib/checksums.mjs';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'towhom-g09-sums-')); }

test('known SHA-256 vectors', async () => {
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, 'empty'), '');
    fs.writeFileSync(path.join(d, 'abc'), 'abc');
    assert.equal(await sha256File(path.join(d, 'empty')), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(await sha256File(path.join(d, 'abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('SHA256SUMS is sorted, sha256sum format, and verifies; a tampered or missing file fails', async () => {
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, 'ToWhom-1.0.0-linux-x86_64.AppImage'), 'abc');
    fs.writeFileSync(path.join(d, 'ToWhom-1.0.0-linux-amd64.deb'), '');
    fs.writeFileSync(path.join(d, 'Gönderen-ışık.deb'), 'x');
    const files = collectArtifacts(d, ['*.AppImage', '*.deb']);
    assert.equal(files.length, 3);
    const out = path.join(d, 'SHA256SUMS');
    await writeSums(files, out);
    const lines = fs.readFileSync(out, 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 3);
    const names = lines.map((l) => l.slice(66));
    assert.deepEqual(names, [...names].sort());
    assert.ok(lines.includes('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  ToWhom-1.0.0-linux-x86_64.AppImage'));
    for (const l of lines) assert.match(l, /^[0-9a-f]{64}  \S/);
    assert.deepEqual(await verifySums(out), { ok: true, bad: [] });
    fs.writeFileSync(path.join(d, 'ToWhom-1.0.0-linux-amd64.deb'), 'tampered');
    fs.rmSync(path.join(d, 'Gönderen-ışık.deb'));
    const r = await verifySums(out);
    assert.equal(r.ok, false);
    assert.deepEqual(r.bad.sort(), ['Gönderen-ışık.deb', 'ToWhom-1.0.0-linux-amd64.deb']);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('collectArtifacts ignores the sums file itself, signatures and non-matching files; empty dir gives none', () => {
  const d = tmp();
  try {
    assert.deepEqual(collectArtifacts(d, ['*.dmg']), []);
    assert.deepEqual(collectArtifacts(path.join(d, 'missing'), ['*.dmg']), []);
    for (const f of ['a.dmg', 'a.dmg.asc', 'SHA256SUMS', 'notes.txt', 'b.zip']) fs.writeFileSync(path.join(d, f), f);
    assert.deepEqual(collectArtifacts(d, ['*.dmg', '*.zip']).map((p) => path.basename(p)), ['a.dmg', 'b.zip']);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
