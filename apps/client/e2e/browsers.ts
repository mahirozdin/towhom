// SPDX-License-Identifier: AGPL-3.0-only
// The browser builds of the multi-surface Playwright configs (playwright.corpus.config.ts, P11.05;
// playwright.surfaces.config.ts, P11.06): Chromium may be CHROME_PATH; Firefox and WebKit are the builds pinned by
// @playwright/test (`playwright install firefox webkit`). WebKit runs through infra/scripts/webkit_host.sh, which
// supplies the host libraries it lacks without root.
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export const chromePath: string | undefined = process.env['CHROME_PATH'];

/** WebKit's executable on this host: TOWHOM_WEBKIT_EXECUTABLE, else the wrapper of webkit_host.sh on Linux. */
export function webkitExecutable(): string | undefined {
  if (process.env['TOWHOM_WEBKIT_EXECUTABLE']) return process.env['TOWHOM_WEBKIT_EXECUTABLE'];
  if (process.platform !== 'linux') return undefined;
  try {
    return execFileSync('bash', [join(here, '..', '..', '..', 'infra', 'scripts', 'webkit_host.sh')], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined; // Playwright then reports the missing host dependencies itself
  }
}
