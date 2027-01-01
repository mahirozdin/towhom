// SPDX-License-Identifier: AGPL-3.0-only
// P22.08c — the styles and the components agree (docs/development/live-mvp/p22-design.md): a class in a component has a rule,
// or is listed here as a name that only tests and scripts use; nothing is coloured or fixed to the screen by an inline style,
// and the look from before P22 is gone.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { consentCss } from '../src/design/css/consent';
import { foldersCss } from '../src/design/css/folders';
import { onboardingCss } from '../src/design/css/onboarding';
import { buildLayoutStylesheet } from '../src/design/layout';

/** Classes without a rule: what tests, benches and scripts look for. */
const HOOKS = new Set(`account-deletion-info ai-credits app-lock approval-queue attachment-explorer attachments boxes-intro box-match
  composer-attachments-files composer-attachments-original composer-rows contact-list contact-messages contact-roles contact-summary contacts-explorer
  developer-settings draft-list draft-row explorer-empty inbox-attachment inbox-count inbox-empty inbox-error inbox-loading inbox-pending inbox-source inbox-why
  mail mail-search-done mailbox-name mailbox-state outgoing-state pane-kind plan-panel reader-details reader-note reader-panel-empty reader-remote reader-unsubscribe
  reminder-dialog reminder-reason reminder-state settings-account settings-byok-keys settings-mailboxes settings-models settings-senders-list
  settings-server shortcut-keys shortcut-settings sync-health sync-health-explain sync-health-last sync-health-level sync-health-mailboxes sync-health-pending
  sync-health-storage sync-health-waiting tree-badge tree-items unified unified-toolbar workspace-reader`.split(/\s+/));

const SRC = join(import.meta.dirname, '../src');
const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsx')).map((f) => [f, readFileSync(join(SRC, f), 'utf8')] as const);
const rules = new Set([...[buildLayoutStylesheet(), foldersCss, onboardingCss, consentCss].join('\n').matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1] as string));

/** What stands between the braces that open at `at`. */
function braces(s: string, at: number): string {
  let depth = 1;
  let end = at;
  while (depth > 0 && end < s.length) depth += { '{': 1, '}': -1 }[s[end++] as '{' | '}'] ?? 0;
  return s.slice(at, end - 1);
}

/** Every class name a file writes down, also those of a condition; a name put together at run time is not seen. */
function classes(source: string): string[] {
  const texts = [...source.matchAll(/\b(?:className|itemClassName)="([^"]*)"/g)].map((m) => m[1] as string);
  for (const m of source.matchAll(/\b(?:className|itemClassName)=\{/g)) {
    // without what is compared with
    const code = braces(source, m.index + m[0].length).replace(/===? '[^']*'/g, '');
    texts.push(...[...code.matchAll(/'([^']*)'|`([^`]*)`/g)].map((x) => (x[1] ?? x[2] ?? '').replace(/\$\{[^}]*\}/g, ' ')));
  }
  return texts.flatMap((x) => x.split(/\s+/)).filter(Boolean);
}
const used = new Map(files.flatMap(([f, s]) => classes(s).map((c) => [c, f] as const)));

describe('classes (P22.08c)', () => {
  it('the scan sees plain and conditional names', () => {
    expect(classes('<a className="btn x"/><b className={on ? `tooltip ${y}` : k === "z" || k === \'no\' ? \'menu\' : undefined} />')).toEqual(['btn', 'x', 'tooltip', 'menu']);
    expect(used.size).toBeGreaterThan(300);
  });
  it('every class has a rule or is a known hook', () => {
    expect([...used].filter(([c]) => !rules.has(c) && !HOOKS.has(c)).map(([c, f]) => `${c} (${f})`)).toEqual([]);
  });
  it('no hook in the list is unused or has a rule by now', () => {
    expect([...HOOKS].filter((c) => !used.has(c) || rules.has(c))).toEqual([]);
  });
});

describe('inline styles (P22.08c)', () => {
  it('none has a colour or is fixed to the screen', () => {
    const styles = files.flatMap(([f, s]) => [...s.matchAll(/\bstyle(?:=\{|: )\{/g)].map((m) => [f, braces(s, m.index + m[0].length)] as const));
    expect(styles.length).toBeGreaterThan(3);
    expect(styles.filter(([, s]) => /fixed|colou?r|background|#[0-9a-f]{3}|rgb/i.test(s))).toEqual([]);
  });
});

describe('the look from before P22 (P22.08)', () => {
  it('both files that held it are gone', () => {
    expect(existsSync(join(SRC, 'design/css/base.ts'))).toBe(true);
    expect(['legacy.ts', 'legacyEntry.ts'].filter((f) => existsSync(join(SRC, 'design/css', f)))).toEqual([]);
  });
});
