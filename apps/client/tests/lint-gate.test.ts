// SPDX-License-Identifier: AGPL-3.0-only
// P4.04 acceptance: the client lint that `verify:batch` runs (`eslint --max-warnings 0`) really rejects a
// planted error — a lint step that never fails checks nothing — and the test step runs in parallel workers.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import viteConfig from '../vite.config';

const clientRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const eslint = new ESLint({ cwd: clientRoot });

async function lint(code: string, file = 'src/app/planted.ts') {
  const [result] = await eslint.lintText(code, { filePath: join(clientRoot, file) });
  if (!result) throw new Error('eslint returned no result');
  return result;
}

// ESLint's first run loads typescript-eslint; under the parallel K2 lanes that can exceed the 5 s default.
describe('verify:batch client lint gate (P4.04)', { timeout: 30_000 }, () => {
  it('passes clean code', async () => {
    const result = await lint('export const answer = (n: number): number => n * 2;\n');
    expect(result.errorCount + result.warningCount).toBe(0);
  });

  it('fails a planted explicit any', async () => {
    const result = await lint('export const leak = (n: any) => n;\n');
    expect(result.messages.map((m) => m.ruleId)).toContain('@typescript-eslint/no-explicit-any');
    expect(result.errorCount).toBeGreaterThan(0);
  });

  it('fails a planted unused variable', async () => {
    const result = await lint('const unused = 1;\nexport {};\n');
    expect(result.messages.map((m) => m.ruleId)).toContain('@typescript-eslint/no-unused-vars');
  });

  it('fails a planted rules-of-hooks violation in a component', async () => {
    const code =
      "import { useState } from 'react';\n" +
      'export function Bad({ on }: { on: boolean }) {\n' +
      '  if (on) {\n    const [v] = useState(0);\n    return v;\n  }\n  return null;\n}\n';
    const result = await lint(code, 'src/app/Planted.tsx');
    expect(result.messages.map((m) => m.ruleId)).toContain('react-hooks/rules-of-hooks');
  });
});

describe('verify:batch client test workers (P4.04)', () => {
  it('runs test files in parallel worker threads', () => {
    const test = (viteConfig as { test?: { pool?: unknown; fileParallelism?: unknown; maxWorkers?: unknown } }).test;
    expect(test?.pool).toBe('threads');
    expect(test?.fileParallelism).toBe(true);
    expect(test?.maxWorkers).toBeTruthy();
  });
});
