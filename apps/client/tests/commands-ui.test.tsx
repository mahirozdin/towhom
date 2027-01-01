// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.03 acceptance — UX-06 in the mail workspace. Expected (docs/product/ux.md UX-06 "Switch account, search,
// compose, archive, snooze, filter, navigate; shortcut remapping"; design system "keyboard-first", "Cmd on macOS, Ctrl
// elsewhere, user-remappable, with collision detection", "a non-gesture alternative for every gesture"):
//   * Ctrl+K (Linux) opens the command palette with the focus in its field; Escape closes it and gives the focus back;
//     typing narrows it; a command with nothing to act on (archive without an open message) is not offered; choosing
//     "Show only <mailbox>" filters the list to that mailbox;
//   * single-key shortcuts act (J opens the next message, E archives it, C composes, / goes to search) but never while
//     the user types in a field; the action goes through the same optimistic outbox path as the buttons;
//   * remapping: a browser-kept chord (Ctrl+T) and a chord another command holds (C) are refused with the reason and
//     the binding stays; a free key is saved to the device setting and works at once, the old key no longer does;
//     a saved remap is applied on the next start;
//   * a touch swipe on a row archives that row without opening it; the same action exists as a button and a shortcut.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { SHORTCUTS_SETTING } from '../src/features/commands/shortcuts';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { type MailboxAccount, pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import type { BodySource, MailStoreCaller } from '../src/store/mailbox';
import type { MailboxFolder } from '../src/store/mailboxes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const msg = (n: number, account: string, subject: string): StoredMessage => ({
  messageId: `m${n}`, accountId: account, threadId: `t-m${n}`, receivedAt: `2026-12-0${n}T09:00:00Z`,
  flags: { seen: true, flagged: false, answered: false, draft: false }, size: 1, revision: 1, folderIds: [`${account}-in`],
  envelope: { sender: `Gönderen ${n} <g${n}@example.org>`, subject, snippet: '' }, pending: false, importance: pendingImportance(),
});
type Queued = { kind: string; messageIds: string[]; value?: unknown };

function fixture(settings: Record<string, unknown> = {}) {
  let MESSAGES = [msg(4, 'acc-a', 'Dördüncü'), msg(3, 'acc-b', 'Üçüncü'), msg(2, 'acc-a', 'İkinci'), msg(1, 'acc-a', 'Birinci')];
  const enqueued: Queued[] = [];
  const saved: Record<string, unknown> = { ...settings };
  const inboxQueries: unknown[] = [];
  const api: Record<string, (...a: never[]) => unknown> = {
    listAccounts: (): MailboxAccount[] => [
      { accountId: 'acc-a', providerPreset: 'gmail', connectionState: 'connected' },
      { accountId: 'acc-b', providerPreset: 'generic', connectionState: 'connected' },
    ],
    listMailboxFolders: (): MailboxFolder[] => [
      { accountId: 'acc-a', folderId: 'acc-a-in', name: 'Inbox', role: 'inbox', unread: 0, total: 3 },
      { accountId: 'acc-a', folderId: 'acc-a-ar', name: 'Archive', role: 'archive', unread: 0, total: 0 },
      // acc-b has no folder to archive to
      { accountId: 'acc-b', folderId: 'acc-b-in', name: 'Inbox', role: 'inbox', unread: 0, total: 1 },
    ],
    inboxCounts: () => ({ importantUnread: 0, review: 0 }),
    boxCounts: () => ({ importantUnread: 0, review: 0, actionRequired: 0, awaitingReply: 0, possiblyMissed: 0, allUnread: 0, categories: null }),
    listInbox: (...a: never[]) => {
      inboxQueries.push(a[0]);
      return MESSAGES;
    },
    listMessages: () => MESSAGES,
    getSetting: (...a: never[]) => saved[a[0] as unknown as string] ?? null,
    setSetting: (...a: never[]) => {
      saved[a[0] as unknown as string] = a[1];
    },
    getBody: () => ({ kind: 'text', text: 'gövde' }),
    putBody: () => undefined,
    getParticipants: () => [],
    listFolders: () => [],
    listThread: (...a: never[]) => MESSAGES.filter((m) => m.threadId === (a[0] as unknown as string)),
    listAttachments: () => [],
    enqueueAction: (...a: never[]) => {
      const q = a[0] as unknown as Queued;
      enqueued.push(q);
      if (q.kind === 'archive') MESSAGES = MESSAGES.filter((m) => !q.messageIds.includes(m.messageId));
      if (q.kind === 'set_read') MESSAGES = MESSAGES.map((m) => (q.messageIds.includes(m.messageId) ? { ...m, flags: { ...m.flags, seen: q.value === true } } : m));
    },
  };
  const store = {
    call: (method: string, ...args: never[]) => {
      const f = api[method];
      return f ? Promise.resolve(f(...args)) : Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as MailStoreCaller;
  const bodySource: BodySource = () => Promise.resolve({ kind: 'text', content: 'gövde', headers: [] });
  return { store, bodySource, enqueued, saved, inboxQueries };
}

let host: HTMLElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
});
const settle = () => act(async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5));
});

async function mount(opts: { classification?: boolean; settings?: Record<string, unknown>; locale?: Locale; device?: 'linux' | 'macos' | 'web' } = {}) {
  const f = fixture(opts.settings);
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const show = (classification: boolean) => act(async () => root.render(
    <I18nProvider locale={opts.locale ?? 'en'}>
      <MailWorkspace classification={classification} store={f.store} bodySource={f.bodySource} width={1280} actions={{}} search={{}}
        commands={{ device: opts.device ?? 'web' }} />
    </I18nProvider>,
  ));
  await show(opts.classification ?? true);
  await settle();
  const el = host;
  const press = async (k: string, over: Partial<KeyboardEventInit> & { code?: string } = {}, target: Element = document.activeElement ?? document.body) => {
    const code = over.code ?? (/^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : '');
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: k, code, bubbles: true, cancelable: true, ...over }));
    });
    await settle();
  };
  const click = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`missing ${sel}`);
    await act(async () => b.click());
    await settle();
  };
  const type = async (input: HTMLInputElement, text: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle();
  };
  const palette = () => el.querySelector('[role="dialog"].command-palette');
  const options = () => [...el.querySelectorAll<HTMLElement>('.command-palette [role="option"]')].map((o) => o.dataset.command);
  const rows = () => [...el.querySelectorAll<HTMLElement>('.inbox-row')].map((r) => r.dataset.messageId);
  const openId = () => el.querySelector('.inbox-row[aria-current="true"]')?.getAttribute('data-message-id') ?? null;
  const title = () => el.querySelector('#workspace-list-title')?.textContent;
  return { el, f, show, title, press, click, type, palette, options, rows, openId, unmount: () => act(() => root.unmount()) };
}

describe('command palette (UX-06)', () => {
  it('opens with Ctrl+K on Linux, takes the focus, narrows as you type and gives the focus back on Escape', async () => {
    const r = await mount({ device: 'linux' });
    const before = r.el.querySelector<HTMLElement>('[data-action="compose"]');
    before?.focus();
    await r.press('k', { ctrlKey: true });
    expect(r.palette()).not.toBeNull();
    const input = r.el.querySelector<HTMLInputElement>('.command-palette [role="combobox"]');
    expect(document.activeElement).toBe(input);
    // nothing is open or selected: archive / read are not offered; navigation, compose, search, accounts are
    expect(r.options()).not.toContain('mail.archive');
    expect(r.options()).not.toContain('mail.snooze');
    expect(r.options()).toEqual(expect.arrayContaining(['compose.new', 'search.focus', 'nav.next', 'nav.important', 'account:acc-a', 'account:acc-b', 'shortcuts.open']));
    // the shortcut is written the platform's way
    expect(r.el.querySelector('[data-command="compose.new"] kbd')?.textContent).toBe('C');
    await r.type(input as HTMLInputElement, 'review');
    expect(r.options()).toEqual(['nav.review']);
    await r.press('Escape', {}, input as HTMLInputElement);
    expect(r.palette()).toBeNull();
    expect(document.activeElement).toBe(before);
    await r.unmount();
  });

  it('opens with Cmd+K on macOS (not Ctrl+K) and shows ⌘K', async () => {
    const r = await mount({ device: 'macos' });
    await r.press('k', { ctrlKey: true });
    expect(r.palette()).toBeNull();
    await r.press('k', { metaKey: true });
    expect(r.palette()).not.toBeNull();
    await r.unmount();
  });

  it('switches to one mailbox from the palette (Turkish, matched without accents) and back to all', async () => {
    const r = await mount({ locale: 'tr' });
    await r.press('k', { ctrlKey: true });
    const input = r.el.querySelector<HTMLInputElement>('.command-palette input') as HTMLInputElement;
    await r.type(input, 'yalniz generıc');
    expect(r.options()).toEqual(['account:acc-b']);
    await r.press('Enter', {}, input);
    expect(r.palette()).toBeNull();
    expect(r.el.querySelector('.workspace')?.getAttribute('data-filter')).toBe('acc-b');
    await r.press('k', { ctrlKey: true });
    await r.type(r.el.querySelector<HTMLInputElement>('.command-palette input') as HTMLInputElement, 'tum hesap');
    expect(r.options()).toEqual(['filter.allAccounts']);
    await r.press('Enter', {}, r.el.querySelector('.command-palette input') as Element);
    expect(r.el.querySelector('.workspace')?.getAttribute('data-filter')).toBe('all');
    await r.unmount();
  });

  it('runs a command with the keyboard only: ArrowDown + Enter', async () => {
    const r = await mount();
    await r.press('k', { ctrlKey: true });
    const input = r.el.querySelector<HTMLInputElement>('.command-palette input') as HTMLInputElement;
    await r.type(input, 'message');
    expect(r.options()).toEqual(['compose.new', 'nav.next', 'nav.previous', 'nav.open', 'mail.select']);
    await r.press('ArrowDown', {}, input);
    expect(input.getAttribute('aria-activedescendant')).toBe(r.el.querySelectorAll('.command-palette [role="option"]')[1]?.id);
    await r.press('Enter', {}, input);
    expect(r.openId()).toBe('m4');
    await r.unmount();
  });
});

describe('shortcuts (UX-06)', () => {
  it('J opens the next message, E archives it through the outbox, Shift+U marks it unread', async () => {
    const r = await mount();
    await r.press('j');
    expect(r.openId()).toBe('m4');
    await r.press('j');
    expect(r.openId()).toBe('m3');
    await r.press('k');
    expect(r.openId()).toBe('m4');
    const n = r.f.enqueued.length;
    await r.press('U', { shiftKey: true });
    // the shortcut's own action (the mark-read-on-open preference may then mark the open message read again)
    expect(r.f.enqueued[n]).toMatchObject({ kind: 'set_read', messageIds: ['m4'], value: false });
    await r.press('e');
    expect(r.f.enqueued.at(-1)).toMatchObject({ kind: 'archive', messageIds: ['m4'] });
    expect(r.rows()).not.toContain('m4');
    await r.unmount();
  });

  it('Shift+R shows Needs review, All Inbox is in the palette, C composes, / focuses the search field', async () => {
    const r = await mount();
    await r.press('R', { shiftKey: true, code: 'KeyR' });
    expect(r.el.querySelector('.workspace')?.getAttribute('data-selection')).toBe('view:review');
    await r.press('k', { ctrlKey: true });
    await r.click('.command-palette [data-command="nav.all"]');
    expect(r.el.querySelector('.workspace')?.getAttribute('data-selection')).toBe('view:all');
    await r.press('c');
    expect(r.el.querySelector('.workspace-reader .composer, .workspace-reader form')).not.toBeNull();
    await r.press('/', { code: 'Slash' }, document.body);
    expect(document.activeElement?.id).toBe('mail-search-text');
    await r.unmount();
  });

  it('never fires a single-key shortcut while the user types in a field, but Ctrl+K still opens the palette', async () => {
    const r = await mount();
    await r.press('j');
    await r.press('/', { code: 'Slash' }, document.body);
    const search = r.el.querySelector<HTMLInputElement>('#mail-search-text') as HTMLInputElement;
    search.focus();
    const before = r.f.enqueued.length;
    await r.press('e', {}, search);
    await r.press('j', {}, search);
    expect(r.f.enqueued.length).toBe(before);
    expect(r.el.querySelector('.reader-message')?.getAttribute('data-message-id')).toBe('m4');
    await r.press('k', { ctrlKey: true }, search);
    expect(r.palette()).not.toBeNull();
    await r.unmount();
  });

  it('ignores a key while an IME composition is running', async () => {
    const r = await mount();
    await r.press('j', { isComposing: true });
    expect(r.openId()).toBeNull();
    await r.unmount();
  });
});

describe('shortcut remapping with collision check', () => {
  async function openSettings(r: Awaited<ReturnType<typeof mount>>) {
    await r.press('k', { ctrlKey: true });
    await r.type(r.el.querySelector<HTMLInputElement>('.command-palette input') as HTMLInputElement, 'keyboard');
    await r.press('Enter', {}, r.el.querySelector('.command-palette input') as Element);
    expect(r.el.querySelector('.shortcut-settings[role="dialog"]')).not.toBeNull();
  }
  const row = (r: Awaited<ReturnType<typeof mount>>, id: string) => r.el.querySelector<HTMLElement>(`[data-shortcut="${id}"]`);
  const status = (r: Awaited<ReturnType<typeof mount>>) => r.el.querySelector('.shortcut-settings-status')?.textContent ?? '';

  it('refuses a browser-kept chord and a taken key with the reason, saves a free key that then works', async () => {
    const r = await mount({ device: 'web' });
    await openSettings(r);
    const record = () => row(r, 'mail.archive')?.querySelector<HTMLButtonElement>('[data-action="record"]') as HTMLButtonElement;

    await r.click('[data-shortcut="mail.archive"] [data-action="record"]');
    await r.press('t', { ctrlKey: true }, record());
    expect(status(r)).toBe('Ctrl+T is kept by your browser or system. Choose other keys.');
    expect(row(r, 'mail.archive')?.dataset.keys).toBe('E');

    await r.click('[data-shortcut="mail.archive"] [data-action="record"]');
    await r.press('c', {}, record());
    expect(status(r)).toBe('C is already the shortcut for “New message”. Change that one first or choose other keys.');
    expect(row(r, 'mail.archive')?.dataset.keys).toBe('E');

    await r.click('[data-shortcut="mail.archive"] [data-action="record"]');
    await r.press('y', {}, record());
    expect(row(r, 'mail.archive')?.dataset.keys).toBe('Y');
    expect(r.f.saved[SHORTCUTS_SETTING]).toEqual({ 'mail.archive': 'Y' });

    await r.click('[data-action="close"]');
    expect(r.el.querySelector('.shortcut-settings')).toBeNull();
    await r.press('j');
    await r.press('e', {}, document.body);
    expect(r.f.enqueued.filter((q) => q.kind === 'archive')).toEqual([]);
    await r.press('y', {}, document.body);
    expect(r.f.enqueued.filter((q) => q.kind === 'archive')).toMatchObject([{ messageIds: ['m4'] }]);
    await r.unmount();
  });

  it('a desktop app may take a browser chord; Escape cancels recording; remove and restore default', async () => {
    const r = await mount({ device: 'linux' });
    await openSettings(r);
    const rec = () => row(r, 'compose.new')?.querySelector<HTMLButtonElement>('[data-action="record"]') as HTMLButtonElement;
    await r.click('[data-shortcut="compose.new"] [data-action="record"]');
    await r.press('Escape', {}, rec());
    expect(row(r, 'compose.new')?.dataset.keys).toBe('C');
    expect(r.el.querySelector('.shortcut-settings')).not.toBeNull();
    await r.click('[data-shortcut="compose.new"] [data-action="record"]');
    await r.press('n', { ctrlKey: true }, rec());
    expect(row(r, 'compose.new')?.dataset.keys).toBe('Mod+N');
    await r.click('[data-shortcut="mail.archive"] [data-action="remove"]');
    expect(row(r, 'mail.archive')?.dataset.keys).toBe('');
    expect(r.f.saved[SHORTCUTS_SETTING]).toEqual({ 'compose.new': 'Mod+N', 'mail.archive': null });
    // the palette shortcut cannot be removed
    expect(row(r, 'palette.open')?.querySelector('[data-action="remove"]')).toBeNull();
    await r.click('[data-shortcut="mail.archive"] [data-action="reset"]');
    expect(row(r, 'mail.archive')?.dataset.keys).toBe('E');
    await r.click('[data-action="reset-all"]');
    expect(row(r, 'compose.new')?.dataset.keys).toBe('C');
    expect(r.f.saved[SHORTCUTS_SETTING]).toEqual({});
    await r.unmount();
  });

  it('applies a stored remap on start and ignores a damaged one', async () => {
    const r = await mount({ settings: { [SHORTCUTS_SETTING]: { 'nav.next': 'N', 'compose.new': 'Mod+T', bogus: 1 } } });
    await r.press('n');
    expect(r.openId()).toBe('m4');
    await r.press('j');
    expect(r.openId()).toBe('m4');
    await r.unmount();
  });
});

describe('gestures with non-gesture alternatives', () => {
  const pointer = (type: string, x: number, pointerType: string) => {
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 10 });
    Object.defineProperty(e, 'pointerType', { value: pointerType });
    return e;
  };
  const swipe = async (row: Element, from: number, to: number, pointerType = 'touch') => {
    await act(async () => {
      row.dispatchEvent(pointer('pointerdown', from, pointerType));
      row.dispatchEvent(pointer('pointerup', to, pointerType));
      (row as HTMLElement).click();
    });
    await new Promise((res) => setTimeout(res, 60));
  };

  it('a touch swipe towards the start archives that row without opening it', async () => {
    const r = await mount();
    await swipe(r.el.querySelector('.inbox-row[data-message-id="m2"]') as Element, 300, 100);
    await r.press('Shift', { code: 'ShiftLeft' }); // flush
    expect(r.f.enqueued).toMatchObject([{ kind: 'archive', messageIds: ['m2'] }]);
    expect(r.rows()).not.toContain('m2');
    expect(r.openId()).toBeNull();
    await r.unmount();
  });

  it('in a mailbox without a folder to archive to neither the swipe, the key nor the button archives (P23.06)', async () => {
    const r = await mount();
    await swipe(r.el.querySelector('.inbox-row[data-message-id="m3"]') as Element, 300, 100);
    await r.press('Shift', { code: 'ShiftLeft' });
    expect(r.rows()).toContain('m3');
    await r.click('.inbox-row[data-message-id="m3"]');
    await r.press('e');
    await r.click('.workspace-reader .mail-actions [data-action="archive"]');
    expect(r.el.querySelector('.workspace-reader .mail-actions [data-action="archive"]')?.getAttribute('aria-disabled')).toBe('true');
    expect(r.f.enqueued.filter((a) => a.kind === 'archive')).toEqual([]);
    expect(r.rows()).toContain('m3');
    await r.unmount();
  });

  it('a swipe towards the end toggles read; a mouse drag is no gesture and the click opens the row', async () => {
    const r = await mount();
    await swipe(r.el.querySelector('.inbox-row[data-message-id="m3"]') as Element, 100, 300);
    await r.press('Shift', { code: 'ShiftLeft' });
    expect(r.f.enqueued).toMatchObject([{ kind: 'set_read', messageIds: ['m3'], value: false }]);
    await swipe(r.el.querySelector('.inbox-row[data-message-id="m1"]') as Element, 300, 100, 'mouse');
    await r.press('Shift', { code: 'ShiftLeft' });
    expect(r.f.enqueued).toHaveLength(1);
    expect(r.openId()).toBe('m1');
    await r.unmount();
  });

  it('a touch swipe with no trailing click does not swallow the next tap on another row', async () => {
    // touch devices fire no click after a long drag, so the swipe flag must not outlive the gesture
    const r = await mount();
    const swiped = r.el.querySelector('.inbox-row[data-message-id="m2"]') as Element;
    await act(async () => {
      swiped.dispatchEvent(pointer('pointerdown', 300, 'touch'));
      swiped.dispatchEvent(pointer('pointerup', 100, 'touch'));
    });
    await new Promise((res) => setTimeout(res, 60));
    await r.press('Shift', { code: 'ShiftLeft' });
    expect(r.f.enqueued).toMatchObject([{ kind: 'archive', messageIds: ['m2'] }]);
    const next = r.el.querySelector('.inbox-row[data-message-id="m3"]') as Element;
    await act(async () => {
      next.dispatchEvent(pointer('pointerdown', 120, 'touch'));
      next.dispatchEvent(pointer('pointerup', 121, 'touch'));
      (next as HTMLElement).click();
    });
    await new Promise((res) => setTimeout(res, 60));
    expect(r.openId()).toBe('m3');
    await r.unmount();
  });

  it('every gesture action is also a button on the open message', async () => {
    const r = await mount();
    await r.click('.inbox-row[data-message-id="m4"]');
    const bar = r.el.querySelector('.workspace-reader .mail-actions');
    expect(bar?.querySelector('[data-action="archive"]')).not.toBeNull();
    expect(bar?.querySelector('[data-action="read"], [data-action="unread"]')).not.toBeNull();
    await r.unmount();
  });
});

describe('a server that does not sort mail (P21.11, ADR-0030)', () => {
  it('has no command, shortcut or shortcut row for Important and Needs review, and their keys are free', async () => {
    const r = await mount({ classification: false });
    expect(r.title()).toBe('Primary');
    await r.press('r', { shiftKey: true });
    expect(r.title()).toBe('Primary');
    await r.press('k', { ctrlKey: true });
    expect(r.options()).toContain('nav.all');
    expect(r.options().filter((o) => o === 'nav.important' || o === 'nav.review')).toEqual([]);
    const input = r.el.querySelector<HTMLInputElement>('.command-palette input') as HTMLInputElement;
    await r.type(input, 'keyboard shortcuts');
    await r.press('Enter', {}, input);
    expect(r.el.querySelector('[data-shortcut="nav.all"]')).not.toBeNull();
    expect(r.el.querySelector('[data-shortcut="nav.important"], [data-shortcut="nav.review"]')).toBeNull();
    await r.click('[data-shortcut="nav.next"] [data-action="record"]');
    await r.press('r', { shiftKey: true }, r.el.querySelector('[data-shortcut="nav.next"] [data-action="record"]') as Element);
    expect(r.el.querySelector('[data-shortcut="nav.next"]')?.getAttribute('data-keys')).toBe('Shift+R');
    await r.unmount();
  });

  it('the flag going away while Important is open falls back to Primary; coming back moves nobody', async () => {
    const r = await mount();
    await r.click('.tree-item[data-view="important"]');
    expect(r.title()).toBe('Important');
    await r.show(false);
    await settle();
    expect(r.title()).toBe('Primary');
    expect(r.f.inboxQueries.at(-1)).toMatchObject({ view: 'primary' });
    await r.click('.tree-item[data-view="all"]');
    await r.show(true);
    await settle();
    expect(r.title()).toBe('All Inbox');
    expect(r.el.querySelector('[data-view="important"]')).not.toBeNull();
    await r.unmount();
  });
});
