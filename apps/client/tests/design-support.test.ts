// SPDX-License-Identifier: AGPL-3.0-only
// P23 review r2 — the mailboxes of the browser tests (e2e/design-support.ts). A test that changes its mail, such as the date
// of a message in narrow-heads.spec.ts, changes nothing for the next test of the same Playwright worker: phone.spec.ts then
// looked for its first row at the end of the list, below the screen, and no finger reached it.
import { describe, expect, it } from 'vitest';
import { BOXES, LONG_BOXES } from '../e2e/design-support';

describe('the mailboxes of a browser test', () => {
  it.each([['BOXES', BOXES], ['LONG_BOXES', LONG_BOXES]] as const)('%s: each call gives mail of its own', (_name, boxes) => {
    const before = JSON.stringify(boxes());
    for (const box of boxes()) {
      for (const mail of box.mails) {
        mail.ago += 3000;
        mail.from[0] = 'Changed';
        mail.files = [];
      }
      box.mails.pop();
    }
    expect(JSON.stringify(boxes())).toBe(before);
  });
});
