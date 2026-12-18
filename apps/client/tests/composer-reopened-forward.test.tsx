// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.26 acceptance: a reopened forward draft lists the original attachments it keeps. Expected behaviour from the
// task and P12.19 (docs/product/ux.md UX-04 "attachments"): everything a draft carries is shown in the composer and
// can be removed before it is sent. A reopened draft has no forward offer list (the original is not loaded again),
// so the kept original parts are listed like files, each with a remove control; removing one drops it from the
// sealed local draft, so it is no longer sent.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { Composer, type ComposerProps } from '../src/features/mail/Composer';
import type { ReplyContext } from '../src/composer/reply';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { LocalDraft } from '../src/store/drafts';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { account, memDb, wrapDb } from './store-support';

const D1 = '00000000-0000-4000-8000-0000000000d1';
const ORIGINAL = '01900000-0000-7000-8000-00000004a001';
const ME = 'ayse@acme.com.tr';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

const caller = (store: LocalStore): MailStoreCaller => ({
  call: (m: string, ...a: unknown[]) => (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[m]?.(...a),
}) as unknown as MailStoreCaller;

let host: HTMLDivElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
});

const settle = () => act(async () => {
  let last = '';
  let quiet = 0;
  for (let i = 0; i < 400 && quiet < 5; i++) {
    await new Promise((r) => setTimeout(r, 2));
    const now = host?.innerHTML ?? '';
    quiet = now === last ? quiet + 1 : 0;
    last = now;
  }
});

async function render(props: ComposerProps) {
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let ids = 0;
  const newId = () => (ids++ === 0 ? D1 : `00000000-0000-4000-8000-${String(ids).padStart(12, '0')}`);
  await act(async () => root.render(<I18nProvider locale="tr"><Composer newId={newId} {...props} /></I18nProvider>));
  await settle();
  const el = host;
  const type = async (sel: string, v: string) => {
    const i = el.querySelector<HTMLInputElement>(sel);
    if (!i) throw new Error(`missing ${sel}`);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(i, v);
      i.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const click = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`missing ${sel}`);
    await act(async () => b.click());
    await settle();
  };
  return { el, type, click, unmount: () => act(() => root.unmount()) };
}

const original: ReplyContext['original'] = {
  from: ['can@partner.com'], replyTo: [], to: [ME], cc: [], subject: 'Teklif', sender: 'Can Yılmaz',
  receivedAt: '2026-12-12T09:30:00Z', text: 'Fiyat ekte.', messageId: ORIGINAL,
  attachments: [
    { partId: '2', filename: 'fatura şubat.pdf', mimeType: 'application/pdf', size: 1200 },
    { partId: '3', filename: 'logo.png', mimeType: 'image/png', size: 300 },
  ],
};
const save = '.composer-actions button[type="button"]';

describe('a reopened forward draft shows the original attachments it keeps (P12.26)', () => {
  it('lists each kept original part with a remove control; removing one drops it from the draft', async () => {
    const store = await openStore();
    const first = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', reply: { mode: 'forward', original } });
    await first.type('#composer-to', 'ali@example.com');
    await first.click(save);
    const saved = await store.getDraft(D1);
    expect(saved?.attachments?.map((a) => a.original)).toEqual(['2', '3']);
    await first.unmount();

    // Reopened from the drafts list: no reply context, so no offer list; the kept parts are still on the draft.
    const again = await render({ store: caller(store), accountId: 'acc-1', own: [ME], draft: saved as LocalDraft });
    const rows = [...again.el.querySelectorAll<HTMLElement>('[data-part="attachments"] [data-attachment]')];
    expect(rows.map((r) => r.dataset.attachment)).toEqual(['original-2', 'original-3']);
    expect(rows[0]?.textContent).toContain('fatura şubat.pdf');
    expect(rows[1]?.textContent).toContain('logo.png');
    expect(rows.every((r) => r.querySelector('[data-action="remove-attachment"]') !== null)).toBe(true);
    expect(again.el.querySelectorAll('input[data-original-part]')).toHaveLength(0);

    await again.click('[data-attachment="original-2"] [data-action="remove-attachment"]');
    expect([...again.el.querySelectorAll<HTMLElement>('[data-attachment]')].map((r) => r.dataset.attachment)).toEqual(['original-3']);
    await again.click(save);
    const after = await store.getDraft(D1);
    expect(after?.originalMessageId).toBe(ORIGINAL);
    expect(after?.attachments).toEqual([{ key: 'original-3', name: 'logo.png', type: 'image/png', size: 300, original: '3' }]);

    // Removing the last one leaves a draft that carries no attachment.
    await again.click('[data-attachment="original-3"] [data-action="remove-attachment"]');
    expect(again.el.querySelectorAll('[data-attachment]')).toHaveLength(0);
    await again.click(save);
    expect((await store.getDraft(D1))?.attachments ?? []).toEqual([]);
    await again.unmount();
  });

  it('a new forward still offers the originals as keep choices, not as removable files', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', reply: { mode: 'forward', original } });
    expect(ui.el.querySelectorAll('input[data-original-part]')).toHaveLength(2);
    expect(ui.el.querySelectorAll('[data-attachment]')).toHaveLength(0);
    await ui.unmount();
  });
});
