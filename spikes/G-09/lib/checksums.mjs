// SPDX-License-Identifier: AGPL-3.0-only
// Release hashes: a sha256sum-compatible SHA256SUMS ("<hex>  <name>", sorted by name) and its verification.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex')));
  });
}

function globToRe(g) {
  return new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);
}

/** Regular files directly in dir whose name matches one of the globs, sorted; SHA256SUMS and .asc are never artifacts. */
export function collectArtifacts(dir, patterns) {
  if (!fs.existsSync(dir)) return [];
  const res = patterns.map(globToRe);
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name !== 'SHA256SUMS' && !e.name.endsWith('.asc') && res.some((r) => r.test(e.name)))
    .map((e) => path.join(dir, e.name))
    .sort();
}

export async function writeSums(files, outFile) {
  const rows = [];
  for (const f of files) rows.push([path.basename(f), await sha256File(f)]);
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  fs.writeFileSync(outFile, rows.map(([n, h]) => `${h}  ${n}\n`).join(''));
  return rows.length;
}

export async function verifySums(sumsFile) {
  const dir = path.dirname(sumsFile);
  const bad = [];
  for (const line of fs.readFileSync(sumsFile, 'utf8').split('\n')) {
    if (!line) continue;
    const hex = line.slice(0, 64);
    const name = line.slice(66);
    const p = path.join(dir, name);
    if (!fs.existsSync(p) || (await sha256File(p)) !== hex) bad.push(name);
  }
  return { ok: bad.length === 0, bad };
}
