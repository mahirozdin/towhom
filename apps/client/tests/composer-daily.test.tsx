// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.18 — the composer in daily use (docs/development/live-mvp/p22-walk.md, docs/product/ux.md "Compose"). The composer over the
// real local store; expected values from the points of the walk:
//   * Reply all never goes to an address the mailbox sends from, also when the server names it late; recipients the user changed
//     and a message being sent stay as they are;
//   * what is typed in the moment the original arrives keeps the recipients of the answer;
//   * a saved answer opened again is still that answer, in plain and rich text;
//   * a forward tells the date of the original as the reader does; added files are shown, the focus stays;
//   * the format buttons say what is on where the cursor is, and pressed again switch it off.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Composer, type ComposerProps } from '../src/features/mail/Composer';
import type { RichEditor } from '../src/composer/lexicalEditor';
import type { ReplyContext } from '../src/composer/reply';
import type { SenderAddress } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { account, memDb, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom draws nothing: the rich editor asks where its cursor is
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const D1 = '01900000-0000-7000-8000-0000000000d1';
const ORIGINAL = '01900000-0000-7000-8000-0000000000aa';
const ME = 'deniz@kuzeyatolye.example';
const ALIAS = 'Atolye@kuzeyatolye.example';

async function openStore() {
  const real = await memDb();
  const fix = (bind: unknown) => (Array.isArray(bind)
    ? bind.map((v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v)) : bind);
  const db = wrapDb(real, {
    exec: ((sql: string, opts?: { bind?: unknown }) => (opts ? real.exec(sql, { ...opts, bind: fix(opts.bind) } as never) : real.exec(sql))) as never,
  });
  const store = await LocalStore.open({ db, profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account('acc-1'));
  return store;
}
const caller = (store: LocalStore) => ({
  call: (m: string, ...a: unknown[]) => (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[m]?.(...a),
}) as unknown as MailStoreCaller;

const original: ReplyContext['original'] = {
  from: ['selin@arikan.example'], replyTo: [], to: [ME, 'baran@izbaski.example'], cc: ['matbaa@izbaski.example', ALIAS],
  subject: 'Ölçüler', sender: 'Selin Arıkan', receivedAt: '2026-12-12T09:30:00Z', text: 'Ölçüler ekte.', messageId: ORIGINAL,
};
const address = (a: string, source: SenderAddress['source'], usable = true): SenderAddress =>
  ({ address: a, source, status: usable ? 'verified' : 'unverified', usable }) as SenderAddress;
const ADDRESSES = [address(ME, 'account'), address(ALIAS, 'declared')];

let host: HTMLDivElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
  vi.restoreAllMocks();
});
const settle = () => act(async () => {
  let last = '';
  let quiet = 0;
  for (let i = 0; i < 400 && quiet < 6; i++) {
    await new Promise((r) => setTimeout(r, 3));
    const now = host?.innerHTML ?? '';
    quiet = now === last ? quiet + 1 : 0;
    last = now;
  }
});

async function render(props: Partial<ComposerProps> & { store: MailStoreCaller }, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  const el = host;
  const root = createRoot(el);
  const editor: { current: RichEditor | null } = { current: null };
  const load = async () => {
    const m = await import('../src/composer/lexicalEditor');
    return { ...m, mountRichEditor: (...a: Parameters<typeof m.mountRichEditor>) => (editor.current = m.mountRichEditor(...a)) };
  };
  await act(async () => root.render(
    <I18nProvider locale={locale}>
      <Composer accountId="acc-1" newId={() => crypto.randomUUID()} draftId={D1} signature="" undoSendSeconds={5} richEditor={{ load, options: { changeDelayMs: 5 } }} {...props} />
    </I18nProvider>,
  ));
  await settle();
  /** Types without waiting for a render. */
  const input = (sel: string, v: string) => {
    const i = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(sel);
    if (!i) throw new Error(`missing ${sel}`);
    Object.getOwnPropertyDescriptor(i instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')?.set?.call(i, v);
    i.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const type = (sel: string, v: string) => act(async () => input(sel, v));
  const click = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`missing ${sel}`);
    await act(async () => b.click());
    await settle();
  };
  /** The editor is its own chunk. */
  const ready = async () => {
    await vi.waitFor(() => expect(el.querySelector('[data-editor="ready"]')).not.toBeNull(), 10_000);
    await settle();
  };
  const to = (field: string) => (el.querySelector(`[data-field="${field}"]`)?.getAttribute('data-value') ?? '').split(/,\s*/).filter(Boolean);
  const pressed = (format: string) => el.querySelector(`.composer-format [data-rich="${format}"]`)?.getAttribute('aria-pressed');
  return { el, editor, input, type, click, ready, to, pressed, text: (sel: string) => el.querySelector(sel)?.textContent ?? null, unmount: () => act(() => root.unmount()) };
}

describe('Reply all does not go to its writer (write-5)', () => {
  const OTHERS = { to: ['selin@arikan.example', 'baran@izbaski.example'], cc: ['matbaa@izbaski.example'] };
  const late = () => {
    let answer: (a: SenderAddress[]) => void = () => undefined;
    const list = new Promise<SenderAddress[]>((r) => {
      answer = r;
    });
    return { senders: { list: async () => ({ declarable: true, addresses: await list }) }, answer: async () => {
      await act(async () => answer(ADDRESSES));
      await settle();
    } };
  };

  it('the addresses the mailbox sends from are not among the recipients, whatever their case', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), reply: { mode: 'replyAll', original }, senders: { list: async () => ({ declarable: true, addresses: ADDRESSES }) } });
    expect({ to: ui.to('to'), cc: ui.to('cc') }).toEqual(OTHERS);
    await ui.unmount();
  });

  it('an answer of the server that comes late still takes them out, and the saved draft follows', async () => {
    const store = await openStore();
    const s = late();
    const ui = await render({ store: caller(store), reply: { mode: 'replyAll', original }, senders: s.senders, autosave: {}, autosaveDelayMs: 20 });
    expect(ui.to('to')).toContain(ME);
    await ui.type('#composer-body', 'Tamam');
    await act(() => new Promise((r) => setTimeout(r, 80)));
    expect((await store.getDraft(D1))?.to).toContain(ME);
    await s.answer();
    expect({ to: ui.to('to'), cc: ui.to('cc') }).toEqual(OTHERS);
    await act(() => new Promise((r) => setTimeout(r, 80)));
    expect(await store.getDraft(D1)).toMatchObject({ ...OTHERS, body: expect.stringContaining('Tamam') as string });
    await ui.unmount();
  });

  it('recipients the user changed stay', async () => {
    const store = await openStore();
    const s = late();
    const ui = await render({ store: caller(store), reply: { mode: 'replyAll', original }, senders: s.senders });
    await ui.click('[data-field="to"] .chip:nth-child(1) [data-action="remove-recipient"]');
    const mine = ui.to('to');
    expect(mine).toContain(ME);
    await s.answer();
    expect(ui.to('to')).toEqual(mine);
    await ui.unmount();
  });

  it('a message under review is not changed; back in editing it is', async () => {
    const store = await openStore();
    const s = late();
    const ui = await render({ store: caller(store), reply: { mode: 'replyAll', original }, senders: s.senders });
    await ui.click('.composer button[type="submit"]');
    expect(ui.text('[data-review="reply-all"]')).toContain(ME);
    await s.answer();
    expect(ui.to('to')).toContain(ME);
    await ui.click('[data-action="review-back"]');
    expect({ to: ui.to('to'), cc: ui.to('cc') }).toEqual(OTHERS);
    await ui.unmount();
  });
});

it('the review knows the organization of a mailbox that has not sent anything yet', async () => {
  const store = await openStore();
  const ui = await render({ store: caller(store), senders: { list: async () => ({ declarable: true, addresses: ADDRESSES }) } });
  await ui.type('#composer-to', 'baran@izbaski.example, ece@kuzeyatolye.example');
  await ui.click('.composer button[type="submit"]');
  expect([...ui.el.querySelectorAll('[data-review="external"] li')].map((x) => x.textContent)).toEqual(['baran@izbaski.example']);
  await ui.unmount();
});

it('a letter typed in the moment the original arrives does not take its recipients away', async () => {
  const store = await openStore();
  let arrive: (r: ReplyContext) => void = () => undefined;
  const rest = new Promise<ReplyContext>((r) => {
    arrive = r;
  });
  const known: ReplyContext = { mode: 'reply', original: { ...original, from: [], to: [], cc: [], text: '' } };
  const ui = await render({ store: caller(store), own: [ME], reply: known, rest });
  await act(async () => {
    arrive({ mode: 'reply', original });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    ui.input('#composer-body', 'T'); // before the page shows the original
  });
  await settle();
  expect(ui.to('to')).toEqual(['selin@arikan.example']);
  expect(ui.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value).toBe('T');
  await ui.unmount();
});

describe('a saved answer opened again (write-7)', () => {
  it.each([['reply', 'Reply', 'reply'], ['replyAll', 'Reply all', 'reply'], ['forward', 'Forward', 'new']] as const)('%s keeps its form', async (mode, title, form) => {
    const store = await openStore();
    const first = await render({ store: caller(store), own: [ME], reply: { mode, original } });
    await first.type('#composer-body', 'Tamam');
    await first.click('[data-action="save-draft"]');
    await first.unmount();
    host?.remove();
    const draft = await store.getDraft(D1);
    if (!draft) throw new Error('no draft');
    const again = await render({ store: caller(store), own: [ME], draft });
    expect(again.text('#composer-title')).toBe(title);
    expect(again.el.querySelector('form')?.getAttribute('data-mode')).toBe(form);
    // and it is kept by the next save
    await again.type('#composer-body', 'Tamam.');
    await again.click('[data-action="save-draft"]');
    await again.unmount();
    host?.remove();
    const third = await render({ store: caller(store), own: [ME], draft: (await store.getDraft(D1)) ?? draft });
    expect(third.text('#composer-title')).toBe(title);
    await third.unmount();
  });

  it('a new message stays one', async () => {
    const store = await openStore();
    const draft = await store.saveDraft({ draftId: D1, accountId: 'acc-1', to: [], cc: [], subject: 'Re: elle', body: 'x' });
    const ui = await render({ store: caller(store), own: [ME], draft });
    expect(ui.text('#composer-title')).toBe('New message');
    await ui.unmount();
  });
});

it.each(['en', 'tr'] as const)('a forward has no machine date in its text (%s, write-8)', async (locale) => {
  const store = await openStore();
  const ui = await render({ store: caller(store), own: [ME], reply: { mode: 'forward', original } }, locale);
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(original.receivedAt));
  expect(ui.text('[data-part="quote"] pre')?.split('\n')[2]).toBe(`${locale === 'tr' ? 'Tarih' : 'Date'}: ${date}`);
  await ui.unmount();
});

it('files that are added are scrolled into view, without taking the focus; those of a reopened draft are not (write-9)', async () => {
  const seen: { name: string | null; block: unknown }[] = [];
  Object.assign(Element.prototype, { scrollIntoView(this: Element, o?: ScrollIntoViewOptions) {
    seen.push({ name: this.querySelector('.attachment-name')?.textContent ?? null, block: o?.block });
  } });
  const store = await openStore();
  const ui = await render({ store: caller(store), own: [ME] });
  ui.el.querySelector<HTMLElement>('#composer-body')?.focus();
  const file = ui.el.querySelector<HTMLInputElement>('#composer-attach');
  if (!file) throw new Error('no file input');
  Object.defineProperty(file, 'files', { value: [new File(['a'], 'bir.pdf'), new File(['b'], 'iki.pdf')], configurable: true });
  await act(async () => file.dispatchEvent(new Event('change', { bubbles: true })));
  await settle();
  expect(seen).toEqual([{ name: 'iki.pdf', block: 'nearest' }]);
  expect(document.activeElement?.id).toBe('composer-body');
  await ui.click('[data-attachment] [data-action="remove-attachment"]');
  expect(seen).toHaveLength(1);
  await ui.click('[data-action="save-draft"]');
  await ui.unmount();
  host?.remove();
  const again = await render({ store: caller(store), own: [ME], draft: (await store.getDraft(D1)) as never });
  expect(again.el.querySelectorAll('[data-attachment]')).toHaveLength(1);
  expect(seen).toHaveLength(1);
  await again.unmount();
});

describe('the format buttons say what is on (write-12)', () => {
  it('follow the selection, and a second press switches the format off', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), own: [ME] });
    expect(['bold', 'italic', 'bullets'].map(ui.pressed)).toEqual(['false', 'false', 'false']);
    /** As a user does it, with the pointer: over a whole word. */
    const select = async (word: string) => {
      const walk = document.createTreeWalker(ui.el.querySelector('#composer-body') as Element, NodeFilter.SHOW_TEXT);
      while (walk.nextNode() && !walk.currentNode.textContent?.includes(word));
      const at = walk.currentNode.textContent?.indexOf(word) ?? 0;
      await act(async () => {
        getSelection()?.setBaseAndExtent(walk.currentNode, at, walk.currentNode, at + word.length);
        document.dispatchEvent(new Event('selectionchange'));
      });
      await settle();
    };
    await ui.type('#composer-body', 'Merhaba dünya');
    const area = ui.el.querySelector<HTMLTextAreaElement>('#composer-body');
    area?.setSelectionRange(0, 7);
    await ui.click('[data-rich="bold"]');
    await ui.ready();
    expect([ui.pressed('bold'), ui.pressed('italic')]).toEqual(['true', 'false']);
    await select('dünya');
    expect(ui.pressed('bold')).toBe('false');
    await select('Merhaba');
    expect(ui.pressed('bold')).toBe('true');
    await ui.click('[data-rich="bullets"]');
    expect(ui.pressed('bullets')).toBe('true');
    expect(ui.editor.current?.html()).toContain('<ul');
    await ui.click('[data-rich="bullets"]');
    expect(ui.pressed('bullets')).toBe('false');
    expect(ui.editor.current?.html()).not.toContain('<ul');
    await ui.click('[data-rich="bold"]');
    expect(ui.pressed('bold')).toBe('false');
    await ui.unmount();
  });

  it('the menu says it of the others, and plain text has nothing on', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), own: [ME] });
    await ui.type('#composer-body', 'Bir');
    const choose = async (what: string) => {
      await ui.click('[data-action="format-more"]');
      await ui.click(what);
    };
    const on = async () => {
      await ui.click('[data-action="format-more"]');
      const all = [...ui.el.querySelectorAll('[role="menuitemcheckbox"][aria-checked="true"]')].map((x) => x.getAttribute('data-rich'));
      await ui.click('[data-action="format-more"]');
      return all;
    };
    await choose('[data-rich="numbers"]');
    await ui.ready();
    expect(await on()).toEqual(['numbers']);
    expect(ui.pressed('bullets')).toBe('false');
    await choose('[data-rich="numbers"]');
    await choose('[data-rich="quote"]');
    expect(await on()).toEqual(['quote']);
    await choose('[data-rich="quote"]');
    expect(await on()).toEqual([]);
    await ui.click('[data-rich="italic"]');
    await choose('[data-action="format-plain"]');
    expect(ui.pressed('italic')).toBe('false');
    await ui.unmount();
  });
});
