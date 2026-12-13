// SPDX-License-Identifier: AGPL-3.0-only
// P12.09 — reads the published capability matrix (docs/product/capability-matrix.md): one row per PlatformAdapter flag,
// one `yes` / `no` column per surface. The E01 journeys compare what each machine surface's adapter reports with it
// (journeys*.spec.ts); tests/capability-matrix.test.ts checks the iOS / Android columns and that every flag has a row.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CapabilityFlag } from '../src/platform/adapter';

export type MatrixSurface = 'chromium' | 'firefox' | 'webkit' | 'electron' | 'ios' | 'android';
export const MATRIX_COLUMNS: readonly MatrixSurface[] = ['chromium', 'firefox', 'webkit', 'electron', 'ios', 'android'];
export const MATRIX_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'product', 'capability-matrix.md');

/** Parses the matrix table of `md`: flag → yes/no per surface. Throws on a cell that is neither, or a repeated flag. */
export function parseMatrix(md: string): Record<MatrixSurface, Record<CapabilityFlag, boolean>> {
  const out = Object.fromEntries(MATRIX_COLUMNS.map((c) => [c, {}])) as Record<MatrixSurface, Record<string, boolean>>;
  for (const line of md.split('\n')) {
    const m = /^\| `([a-zA-Z]+)` \|(.*)\|\s*$/.exec(line);
    if (!m) continue;
    const flag = m[1] as string;
    if (flag in out.chromium) throw new Error(`capability matrix: ${flag} listed twice`);
    const cells = (m[2] as string).split('|').map((c) => c.trim());
    if (cells.length !== MATRIX_COLUMNS.length) throw new Error(`capability matrix: ${flag} has ${cells.length} columns`);
    MATRIX_COLUMNS.forEach((c, i) => {
      const v = cells[i];
      if (v !== 'yes' && v !== 'no') throw new Error(`capability matrix: ${flag} / ${c} is "${v}"`);
      out[c][flag] = v === 'yes';
    });
  }
  return out as Record<MatrixSurface, Record<CapabilityFlag, boolean>>;
}

export const publishedMatrix = () => parseMatrix(readFileSync(MATRIX_FILE, 'utf8'));
