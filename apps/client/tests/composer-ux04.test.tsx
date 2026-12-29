// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.01 acceptance (composer UI over the real local store, ADR-0025 slice 1). Expected behaviour from docs/product/ux.md
// (UX-04: Reply / Reply all / Forward, signature, drafts, offline pending send; "Compose": signature separation, drafts
// auto-saved to the provider where possible) and ADR-0004 (quoted history outside the editable area):
//   * Reply opens with To = the original's Reply-To/From (never the user), subject "Re: …", an empty editable text and
//     the quoted history shown read-only; Save stores text + "-- " signature + quoted history;
//   * Forward opens with no recipients, "Fwd: …" and the forwarded original; Reply all is previewed before sending;
//   * the mailbox signature comes from its device setting, edits are stored there (not per keystroke), and a reopened
//     draft does not get a second signature;
//   * after the user stops typing the local draft is saved and, online, the provider draft is created then updated;
//     offline only the local draft is saved; a conflict from another device stops provider autosave;
//   * English and Turkish.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { Composer, type ComposerProps } from '../src/features/mail/Composer';
import type { AutosaveApi } from '../src/composer/autosave';
import type { ReplyContext } from '../src/composer/reply';
import { ApiError } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { account, memDb, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const D1 = '00000000-0000-4000-8000-0000000000d1';
const ME = 'ayse@acme.com.tr';

async function jsdomDb() {
  const real = await memDb();
  const fix = (bind: unknown) => (Array.isArray(bind)
    ? bind.map((v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v)) : bind);
  return wrapDb(real, {
    exec: ((sql: string, opts?: { bind?: unknown }) => (opts ? real.exec(sql, { ...opts, bind: fix(opts.bind) } as never) : real.exec(sql))) as never,
  });
}

async function openStore() {
  const store = await LocalStore.open({ db: await jsdomDb(), profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account('acc-1'));
  return store;
}

function caller(store: LocalStore, calls: string[] = []): MailStoreCaller {
  return {
    call: (m: string, ...a: unknown[]) => {
      calls.push(m);
      return (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[m]?.(...a);
    },
  } as unknown as MailStoreCaller;
}

const original: ReplyContext['original'] = {
  from: ['can@partner.com'],
  replyTo: [],
  to: [ME, 'deniz@acme.com.tr'],
  cc: ['ece@partner.com'],
  subject: 'Teklif',
  sender: 'Can Yılmaz',
  receivedAt: '2026-12-12T09:30:00Z',
  text: 'Fiyat ekte.',
};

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

/** Waits (real time) until `check` holds. */
async function until(check: () => Promise<boolean> | boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  throw new Error('condition not met');
}

async function render(props: ComposerProps, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<I18nProvider locale={locale}><Composer newId={() => D1} {...props} /></I18nProvider>));
  await settle();
  const el = host;
  const value = (sel: string) => (el.querySelector(sel) as HTMLInputElement | HTMLTextAreaElement | null)?.value ?? null;
  const type = async (sel: string, v: string) => {
    const i = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(sel);
    if (!i) throw new Error(`missing ${sel}`);
    const proto = i instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(i, v);
      i.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const click = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`missing ${sel}`);
    await act(async () => b.click());
    await settle();
  };
  const text = (sel: string) => el.querySelector(sel)?.textContent ?? null;
  return { el, value, type, click, text, unmount: () => act(() => root.unmount()) };
}

function fakeApi(opts: { conflictOnUpdate?: boolean } = {}) {
  const ops: { op: string; body?: unknown }[] = [];
  let revision = 0;
  const api: AutosaveApi = {
    createDraft: async (a) => {
      ops.push({ op: 'create', body: a.body });
      revision = 1;
      return { draft_id: D1, account_id: 'acc-1', revision, held: false };
    },
    getDraft: async () => {
      ops.push({ op: 'get' });
      return { draft_id: D1, account_id: 'acc-1', revision: revision + 3, held: false };
    },
    updateDraft: async (a) => {
      ops.push({ op: 'update', body: a.body });
      if (opts.conflictOnUpdate) throw new ApiError({ status: 409, code: 'conflict', message: 'conflict', retryable: false } as never);
      revision += 1;
      return { draft_id: D1, account_id: 'acc-1', revision, held: false };
    },
  };
  return { api, ops };
}

describe('Reply, Reply all, Forward', () => {
  it('Reply prefills the sender and "Re:", keeps the quote outside the text and saves text + signature + quote', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: 'Ayşe\nAcme', reply: { mode: 'reply', original } });
    expect(ui.text('#composer-title')).toBe('Reply');
    expect(ui.el.querySelector('[data-field="to"]')?.getAttribute('data-value')).toBe('can@partner.com');
    expect(ui.el.querySelector('#composer-cc')).toBeNull(); // nobody in Cc: the row opens by its link
    expect(ui.value('#composer-subject')).toBe('Re: Teklif');
    expect(ui.value('#composer-body')).toBe('');
    const quote = ui.text('[data-part="quote"] pre') ?? '';
    expect(quote.endsWith('wrote:\n> Fiyat ekte.')).toBe(true);
    expect(quote).toContain('Can Yılmaz');
    expect(ui.value('#composer-signature')).toBe('Ayşe\nAcme');
    await ui.type('#composer-body', 'Teşekkürler, inceliyorum.');
    await ui.click('.composer-actions button[type="button"]');
    const saved = await store.getDraft(D1);
    expect(saved).toMatchObject({ to: ['can@partner.com'], cc: [], subject: 'Re: Teklif' });
    expect(saved?.body).toBe(`Teşekkürler, inceliyorum.\n\n-- \nAyşe\nAcme\n\n${quote}`);
    await ui.unmount();
  });

  it('Forward opens with no recipients, "Fwd:" and the forwarded original', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', reply: { mode: 'forward', original } });
    expect(ui.text('#composer-title')).toBe('Forward');
    expect(ui.el.querySelector('[data-field="to"]')?.getAttribute('data-value')).toBe('');
    expect(ui.value('#composer-subject')).toBe('Fwd: Teklif');
    const quote = ui.text('[data-part="quote"] pre') ?? '';
    expect(quote.split('\n').slice(0, 2)).toEqual(['---------- Forwarded message ----------', 'From: Can Yılmaz']);
    expect(quote.endsWith('\n\nFiyat ekte.')).toBe(true);
    await ui.unmount();
  });

  it('Reply all prefills everyone but the user and is previewed before sending', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', undoSendSeconds: 5, reply: { mode: 'replyAll', original } });
    // (an email input with `multiple` normalizes the list to "a,b")
    expect(ui.el.querySelector('[data-field="to"]')?.getAttribute('data-value')?.split(/,\s*/)).toEqual(['can@partner.com', 'deniz@acme.com.tr']);
    expect(ui.el.querySelector('[data-field="cc"]')?.getAttribute('data-value')).toBe('ece@partner.com');
    await ui.click('.composer button[type="submit"]');
    expect(ui.el.querySelector('[data-review="reply-all"]')).not.toBeNull();
    expect((await store.getDraft(D1))?.status).toBe('draft');
    await ui.unmount();
  });

  it('Turkish', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: 'Ayşe', reply: { mode: 'reply', original } }, 'tr');
    expect(ui.text('#composer-title')).toBe('Yanıtla');
    expect(ui.text('[data-part="signature"] summary')).toBe('İmza');
    expect(ui.text('[data-part="quote"] pre')?.split('\n')[0]).toMatch(/ tarihinde Can Yılmaz şunu yazdı:$/);
    await ui.unmount();
  });
});

describe('signature', () => {
  it('comes from the mailbox setting, is stored when its field is left (not per keystroke), and is not doubled on reopen', async () => {
    const store = await openStore();
    await store.setSetting('compose.signature.acc-1', 'Ayşe');
    const calls: string[] = [];
    const ui = await render({ store: caller(store, calls), accountId: 'acc-1', own: [ME], undoSendSeconds: 10 });
    expect(ui.value('#composer-signature')).toBe('Ayşe');
    for (const s of ['Ayşe Y', 'Ayşe Yı', 'Ayşe Yıl']) await ui.type('#composer-signature', s);
    expect(calls.filter((c) => c === 'setSetting')).toEqual([]);
    await act(async () => {
      ui.el.querySelector<HTMLTextAreaElement>('#composer-signature')?.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    await settle();
    expect(await store.getSetting('compose.signature.acc-1')).toBe('Ayşe Yıl');
    await ui.type('#composer-to', 'can@partner.com');
    await ui.type('#composer-body', 'Merhaba');
    await ui.click('.composer-actions button[type="button"]');
    const saved = await store.getDraft(D1);
    expect(saved?.body).toBe('Merhaba\n\n-- \nAyşe Yıl');
    await ui.unmount();
    if (!saved) throw new Error('no draft');
    const again = await render({ store: caller(store), accountId: 'acc-1', own: [ME], draft: saved, undoSendSeconds: 10 });
    expect(again.el.querySelector('#composer-signature')).toBeNull();
    await again.click('.composer-actions button[type="button"]');
    expect((await store.getDraft(D1))?.body).toBe('Merhaba\n\n-- \nAyşe Yıl');
    await again.unmount();
  });
});

describe('autosave', () => {
  it('after typing stops: the local draft, then the provider draft created and updated', async () => {
    const store = await openStore();
    const { api, ops } = fakeApi();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', autosave: { api, online: () => true }, autosaveDelayMs: 50 });
    await ui.type('#composer-to', 'can@partner.com');
    await ui.type('#composer-body', 'Mer');
    await until(() => ops.length === 1);
    expect(ops[0]).toMatchObject({ op: 'create', body: { draft_id: D1, content: { to: ['can@partner.com'], body_text: 'Mer' } } });
    expect((await store.getDraft(D1))?.body).toBe('Mer');
    await until(() => ui.el.querySelector('[data-autosave="saved"]') !== null);
    expect(ui.text('[data-autosave]')).toBe('Draft saved');
    await ui.type('#composer-body', 'Merhaba');
    await until(() => ops.length === 2);
    expect(ops[1]).toMatchObject({ op: 'update', body: { base_revision: 1, content: { body_text: 'Merhaba' } } });
    await until(async () => (await store.getDraft(D1))?.body === 'Merhaba');
    await ui.unmount();
  });

  it('offline only the local draft is saved, a half-typed address with it (P21.05)', async () => {
    const store = await openStore();
    const { api, ops } = fakeApi();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', autosave: { api, online: () => false }, autosaveDelayMs: 50 });
    await ui.type('#composer-to', 'can@');
    await ui.type('#composer-body', 'Uçakta yazıyorum');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(await store.getDraft(D1)).toMatchObject({ to: [], raw: { to: 'can@' }, body: 'Uçakta yazıyorum' });
    await ui.type('#composer-to', 'can@partner.com');
    await until(() => ui.el.querySelector('[data-autosave="offline"]') !== null);
    const whole = await store.getDraft(D1);
    expect(whole).toMatchObject({ to: ['can@partner.com'], body: 'Uçakta yazıyorum' });
    expect(whole?.raw).toBeUndefined();
    expect(ops).toEqual([]);
    await ui.unmount();
  });

  it('a save that did not get through is tried again while the draft stays open, each time later (P23.19)', async () => {
    const store = await openStore();
    const { api, ops } = fakeApi();
    let down = 2;
    const tries: number[] = [];
    const create = api.createDraft;
    api.createDraft = async (a) => {
      tries.push(Date.now());
      if (down-- > 0) throw new TypeError('Failed to fetch');
      return create(a);
    };
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', autosave: { api, online: () => true }, autosaveDelayMs: 50, autosaveRetryMs: 100 });
    await ui.type('#composer-to', 'can@partner.com');
    await ui.type('#composer-body', 'Merhaba');
    await until(() => ui.el.querySelector('[data-autosave="failed"]') !== null);
    expect(ui.text('[data-autosave]')).toBe('Draft saved on this device. Saving to your mailbox failed; it is tried again by itself.');
    await until(() => ui.el.querySelector('[data-autosave="saved"]') !== null);
    expect(ops.map((o) => o.op)).toEqual(['create']);
    expect(ops[0]).toMatchObject({ body: { content: { body_text: 'Merhaba' } } });
    expect(tries).toHaveLength(3);
    expect((tries[2] ?? 0) - (tries[1] ?? 0)).toBeGreaterThanOrEqual(200);
    expect((await store.getDraft(D1))?.provider).toEqual({ revision: 1, saved: (await store.getDraft(D1))?.edit });
    await ui.unmount();
  });

  it('the same when the device was offline; not once the draft is closed or edited again (P23.19)', async () => {
    const store = await openStore();
    const { api, ops } = fakeApi();
    let online = false;
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', autosave: { api, online: () => online }, autosaveDelayMs: 50, autosaveRetryMs: 100 });
    await ui.type('#composer-body', 'bir');
    await until(() => ui.el.querySelector('[data-autosave="offline"]') !== null);
    online = true;
    await until(() => ops.length === 1);
    online = false;
    await ui.type('#composer-body', 'iki');
    await until(() => ui.el.querySelector('[data-autosave="offline"]') !== null);
    await ui.type('#composer-body', 'üç');
    await until(async () => (await store.getDraft(D1))?.body === 'üç');
    online = true;
    await until(() => ops.length === 2);
    expect(ops[1]).toMatchObject({ op: 'update', body: { content: { body_text: 'üç' } } });
    online = false;
    await ui.type('#composer-body', 'dört');
    await until(async () => (await store.getDraft(D1))?.body === 'dört');
    await ui.unmount();
    online = true;
    await new Promise((r) => setTimeout(r, 300));
    expect(ops).toHaveLength(2); // the runtime saves a closed draft (sync/draftSaves.ts)
  });

  it('a draft changed on another device stops provider autosave instead of overwriting it', async () => {
    const store = await openStore();
    const { api, ops } = fakeApi({ conflictOnUpdate: true });
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', autosave: { api, online: () => true }, autosaveDelayMs: 50 });
    await ui.type('#composer-body', 'bir');
    await until(() => ops.length === 1);
    await ui.type('#composer-body', 'iki');
    await until(() => ui.el.querySelector('[data-autosave="conflict"]') !== null);
    expect(ops.map((o) => o.op)).toEqual(['create', 'update', 'get']);
    await ui.type('#composer-body', 'üç');
    await until(async () => (await store.getDraft(D1))?.body === 'üç');
    expect(ops.map((o) => o.op)).toEqual(['create', 'update', 'get']);
    await ui.unmount();
  });
});
