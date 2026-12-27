// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.02 acceptance (composer UI over the real local store): compose safety and Undo Send. Expected behaviour from
// docs/product/ux.md ("Compose"; "Mail actions and undo": Undo Send is a 5–30 s configurable pre-submission delay)
// and I-08 (nothing is sent without the user's action):
//   * Send with nothing to confirm queues the draft held for the user's window; Undo within it makes it a draft
//     again; when the window ends the send is the dispatcher's (onQueued) and only Cancel sending remains;
//   * an organization mailbox sending outside its domains, a long visible list across domains, and every Reply all
//     show a review first (Reply all lists exactly who receives it, the user's own addresses never among them, and
//     warns when the original came as Bcc); "Back to editing" queues nothing;
//   * the window is a device setting chosen in the composer (5/10/20/30 s);
//   * over the mailbox's message limit Send is blocked, near it a warning shows;
//   * pasted text loses control characters; typing does no store work (typing budget);
//   * while the message is stored Send says so, and the whole window is left after that (P22.16);
//   * who gets the message is who the review listed, whatever changes or is saved for another tab after Send (P20.14);
//   * English and Turkish.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenDrafts, OpenDraftsContext } from '../src/composer/openDrafts';
import { Composer, type ComposerProps } from '../src/features/mail/Composer';
import { OutgoingBar } from '../src/features/mail/OutgoingBar';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { account, memDb, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const D1 = '00000000-0000-4000-8000-0000000000d1';
const ME = 'ayse@acme.com.tr';

/** jsdom swaps the typed-array constructors; re-wrap bound bytes for SQLite WASM (test plumbing only). */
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

let host: HTMLDivElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
  vi.useRealTimers();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-13T10:00:00Z'));
});

// The store seals with WebCrypto (thread pool): let real time pass until the composer's DOM is quiet.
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

/** Settles until `done`: the store may take longer than the DOM stays quiet. */
const until = async (done: () => boolean) => {
  for (let i = 0; i < 100 && !done(); i++) await settle();
};

async function render(props: ComposerProps, locale: Locale = 'en', drafts = new OpenDrafts()) {
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<I18nProvider locale={locale}><OpenDraftsContext.Provider value={drafts}>
    <Composer newId={() => D1} {...props} />
  </OpenDraftsContext.Provider></I18nProvider>));
  await settle();
  const el = host;
  const click = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`missing ${sel}`);
    await act(async () => b.click());
    await settle();
  };
  const type = async (sel: string, value: string) => {
    const i = el.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(sel);
    if (!i) throw new Error(`missing ${sel}`);
    const proto = i instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : i instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(i, value);
      i.dispatchEvent(new Event(i instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    });
  };
  const send = () => click('.composer button[type="submit"]');
  const step = () => el.querySelector('.composer')?.getAttribute('data-composer');
  const text = (sel: string) => el.querySelector(sel)?.textContent ?? null;
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    await settle();
  };
  return { el, click, type, send, step, text, advance, unmount: () => act(() => root.unmount()) };
}

describe('Undo Send', () => {
  it.each([
    ['en', 'Sending…', 'Saving the message first. The time to undo starts after that.', 'Sending in 10 s.'],
    ['tr', 'Gönderiliyor…', 'Önce ileti kaydediliyor. Geri alma süresi bundan sonra başlar.', '10 sn içinde gönderilecek.'],
  ] as const)('while a large message is stored, Send says so, and then the whole window is left (%s, P22.16)', async (locale, busy, note, countdown) => {
    const store = await openStore();
    const inner = caller(store);
    const gate = () => {
      const waiting: (() => void)[] = [];
      let isOpen = false;
      return {
        open: () => {
          isOpen = true;
          waiting.forEach((go) => go());
        },
        pass: () => new Promise<void>((go) => (isOpen ? go() : waiting.push(go))),
      };
    };
    const gates = { saveDraft: gate(), queueSend: gate() };
    const slow = { call: async (m: string, ...a: unknown[]) => {
      if (m === 'saveDraft' || m === 'queueSend') await gates[m].pass();
      return (inner.call as (...x: unknown[]) => Promise<unknown>)(m, ...a);
    } } as unknown as MailStoreCaller;
    const ui = await render({ store: slow, accountId: 'acc-1', own: [ME] }, locale);
    await ui.type('#composer-to', 'can@acme.com.tr');
    const button = () => ui.el.querySelector<HTMLButtonElement>('[data-action="send"]');
    const idle = button()?.textContent;
    expect(idle).not.toBe(busy);
    await ui.send();
    // not `disabled`: that would take the focus from it (P22.18)
    expect([button()?.textContent, button()?.getAttribute('aria-disabled'), button()?.disabled]).toEqual([busy, 'true', false]);
    const said = () => ui.el.querySelector('.composer-notices[aria-live="polite"] [data-part="sending"]')?.textContent ?? null;
    expect(said()).toBeNull(); // a quick save needs no words
    await act(() => new Promise((r) => setTimeout(r, 600)));
    expect(said()).toBe(note);
    vi.setSystemTime(Date.now() + 8_000);
    await act(async () => gates.saveDraft.open());
    await settle();
    expect([button()?.textContent, said()]).toEqual([busy, note]); // one notice for both writes
    vi.setSystemTime(Date.now() + 8_000);
    await act(async () => gates.queueSend.open());
    await until(() => ui.step() === 'holding');
    expect(ui.step()).toBe('holding');
    expect(ui.text('[data-part="countdown"]')).toBe(countdown);
    expect(said()).toBeNull();
    await ui.click('[data-action="undo-send"]');
    await until(() => ui.step() === 'undone');
    expect(button()?.textContent).toBe(idle);
    await ui.unmount();
  });

  it('the held message is in the notices at once, not only when the store has read every draft again (P22.16)', async () => {
    const store = await openStore();
    const inner = caller(store);
    const slow = { call: (m: string, ...a: unknown[]) => (m === 'listDrafts' ? new Promise(() => undefined) : (inner.call as (...x: unknown[]) => Promise<unknown>)(m, ...a)) } as unknown as MailStoreCaller;
    const drafts = new OpenDrafts();
    const bar = document.createElement('div');
    document.body.append(bar);
    const root = createRoot(bar);
    const onOpen = vi.fn();
    await act(async () => root.render(<I18nProvider locale="en"><OpenDraftsContext.Provider value={drafts}>
      <OutgoingBar store={slow} onOpen={onOpen} onUnsent={() => undefined} />
    </OpenDraftsContext.Provider></I18nProvider>));
    const ui = await render({ store: slow, accountId: 'acc-1', own: [ME] }, 'en', drafts);
    await ui.type('#composer-to', 'can@acme.com.tr');
    await ui.send();
    await until(() => ui.step() === 'holding');
    expect(bar.querySelectorAll('[data-send="held"]')).toHaveLength(1);
    expect(bar.querySelector('[data-part="countdown"]')?.textContent).toContain('10');
    await act(async () => bar.querySelector<HTMLElement>('[data-action="undo-send"]')?.click());
    await until(() => onOpen.mock.calls.length > 0);
    expect(onOpen).toHaveBeenCalledWith(D1);
    expect(await store.getDraft(D1)).toMatchObject({ status: 'draft', sendAfter: null });
    await ui.unmount();
    act(() => root.unmount());
    bar.remove();
  });

  it('Save draft does not say that anything is sent (P22.16)', async () => {
    const store = await openStore();
    const inner = caller(store);
    const slow = { call: (m: string, ...a: unknown[]) => (m === 'saveDraft' ? new Promise(() => undefined) : (inner.call as (...x: unknown[]) => Promise<unknown>)(m, ...a)) } as unknown as MailStoreCaller;
    const ui = await render({ store: slow, accountId: 'acc-1', own: [ME] });
    await ui.type('#composer-to', 'can@acme.com.tr');
    await ui.click('[data-action="save-draft"]');
    await act(() => new Promise((r) => setTimeout(r, 600)));
    expect(ui.text('[data-action="send"]')).toBe('Send');
    expect(ui.el.querySelector('[data-part="sending"]')).toBeNull();
    await ui.unmount();
  });

  it('Send holds the message for the window; Undo makes it a draft again and nothing can be dispatched', async () => {
    const store = await openStore();
    const onQueued = vi.fn();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], onQueued });
    await ui.type('#composer-to', 'can@acme.com.tr');
    await ui.type('#composer-body', 'Toplantı 15:00');
    await ui.send();
    expect(ui.step()).toBe('holding');
    expect(ui.text('[data-part="countdown"]')).toBe('Sending in 10 s.');
    const held = await store.getDraft(D1);
    expect(held).toMatchObject({ status: 'pending_send', sendAfter: '2026-12-13T10:00:10.000Z' });
    expect(await store.claimSend(D1, held?.sendKey as string)).toBeNull();
    expect((ui.el.querySelector('#composer-body') as HTMLTextAreaElement).readOnly).toBe(true);
    await ui.advance(4_000);
    expect(ui.text('[data-part="countdown"]')).toBe('Sending in 6 s.');
    await ui.click('[data-action="undo-send"]');
    expect(ui.step()).toBe('undone');
    expect(ui.text('[role="status"]')).toBe('Sending undone. The message is a draft again.');
    expect(await store.getDraft(D1)).toMatchObject({ status: 'draft', sendKey: null, sendAfter: null });
    expect((ui.el.querySelector('#composer-body') as HTMLTextAreaElement).readOnly).toBe(false);
    await ui.advance(30_000);
    expect(onQueued).not.toHaveBeenCalled();
    await ui.unmount();
  });

  it('when the window ends the send is handed to the runtime once; then only Cancel sending remains', async () => {
    const store = await openStore();
    const onQueued = vi.fn();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], onQueued, undoSendSeconds: 5 });
    await ui.type('#composer-to', 'can@acme.com.tr');
    await ui.send();
    expect(ui.text('[data-part="countdown"]')).toBe('Sending in 5 s.');
    await ui.advance(4_900);
    expect(onQueued).not.toHaveBeenCalled();
    await ui.advance(200);
    expect(ui.step()).toBe('queued');
    expect(onQueued).toHaveBeenCalledTimes(1);
    expect(onQueued.mock.calls[0]?.[0]).toMatchObject({ draftId: D1, status: 'pending_send' });
    expect(ui.el.querySelector('[data-action="undo-send"]')).toBeNull();
    const q = await store.getDraft(D1);
    expect(await store.claimSend(D1, q?.sendKey as string)).not.toBeNull();
    await ui.advance(10_000);
    expect(onQueued).toHaveBeenCalledTimes(1);
    await ui.unmount();
  });

  it('the window is the device setting (chosen in Settings, P22.05); a reopened held send keeps counting down', async () => {
    const store = await openStore();
    await store.setSetting('compose.undoSendSeconds', 30);
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME] });
    await ui.type('#composer-to', 'can@acme.com.tr');
    await ui.send();
    expect(ui.text('[data-part="countdown"]')).toBe('Sending in 30 s.');
    await ui.unmount();
    await ui.advance(12_000);
    const draft = await store.getDraft(D1);
    const again = await render({ store: caller(store), accountId: 'acc-1', own: [ME], draft: draft ?? undefined } as ComposerProps, 'tr');
    expect(again.step()).toBe('holding');
    expect(again.text('[data-part="countdown"]')).toBe('18 sn içinde gönderilecek.');
    expect(again.text('[data-action="undo-send"]')).toBe('Geri al');
    await again.unmount();
  });
});

describe('send review', () => {
  it('outside recipients of an organization mailbox are listed; Back to editing queues nothing; Send then holds', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME] });
    await ui.type('#composer-to', 'can@acme.com.tr, bora@client.example');
    await ui.send();
    expect(ui.step()).toBe('review');
    expect(ui.text('#composer-review-title')).toBe('Check before sending');
    expect(document.activeElement?.id).toBe('composer-review-title');
    expect([...ui.el.querySelectorAll('[data-review="external"] li')].map((l) => l.textContent)).toEqual(['bora@client.example']);
    await ui.click('[data-action="review-back"]');
    expect(ui.step()).toBe('editing');
    expect((await store.getDraft(D1))?.status).toBe('draft');
    await ui.send();
    await ui.click('[data-action="confirm-send"]');
    expect(ui.step()).toBe('holding');
    expect((await store.getDraft(D1))?.status).toBe('pending_send');
    await ui.unmount();
  });

  it('a personal mailbox writing to one person sends straight to the hold (no needless warning)', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: ['ayse@gmail.com'] });
    await ui.type('#composer-to', 'bora@client.example');
    await ui.send();
    expect(ui.step()).toBe('holding');
    await ui.unmount();
  });

  it('a long visible list across domains suggests Bcc (Turkish)', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: ['ayse@gmail.com'] }, 'tr');
    await ui.type('#composer-to', Array.from({ length: 10 }, (_, i) => `k${i}@d${i % 4}.example`).join(', '));
    await ui.send();
    expect(ui.text('[data-review="bcc-leak"]')).toBe('Kime ve Bilgi alanındaki herkes birbirinin adresini görür. Alıcıları Gizli alanına taşımayı düşünün.');
    expect(ui.el.querySelector('[data-review="external"]')).toBeNull();
    await ui.unmount();
  });

  it('Reply all: prefilled without the user, previewed exactly, warns when the original came as Bcc', async () => {
    const store = await openStore();
    const original = { from: ['Bora <bora@client.example>'], to: ['can@acme.com.tr'], cc: ['deniz@partner.example'] };
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], replyAllOf: original });
        // bare addresses (the draft model)
    expect(ui.el.querySelector('[data-field="to"]')?.getAttribute('data-value')).toBe('bora@client.example, can@acme.com.tr');
    expect(ui.el.querySelector('[data-field="cc"]')?.getAttribute('data-value')).toBe('deniz@partner.example');
    await ui.send();
    expect(ui.step()).toBe('review');
    expect([...ui.el.querySelectorAll('[data-review="reply-all"] li')].map((l) => l.textContent))
      .toEqual(['bora@client.example', 'can@acme.com.tr', 'deniz@partner.example']);
    expect(ui.text('[data-review="reveals-bcc"]')).toBe('You received the original as Bcc. Replying to all shows everyone that you got a copy.');
    await ui.unmount();
  });

  it('own addresses come from the store when not given (From of cached sent mail)', async () => {
    const store = await openStore();
    await store.upsertFolders('acc-1', [{ folder_id: 'sent', name: 'Sent', role: 'sent', revision: 1 }]);
    await store.upsertMessages('acc-1', [{ message_id: 's1', thread_id: 't', received_at: '2026-12-01T00:00:00Z', flags: { seen: true, flagged: false, answered: false, draft: false }, size: 1, revision: 1, folder_ids: ['sent'] }]);
    await store.putEnvelope('s1', { sender: 'Ayşe', subject: 'x', snippet: '' }, [{ role: 'from', address: ME }]);
    const original = { from: ['bora@client.example'], to: [ME], cc: [] };
    const ui = await render({ store: caller(store), accountId: 'acc-1', replyAllOf: original });
    expect(ui.el.querySelector('[data-field="to"]')?.getAttribute('data-value')).toBe('bora@client.example');
    await ui.send();
    expect(ui.el.querySelector('[data-review="reveals-bcc"]')).toBeNull();
    expect([...ui.el.querySelectorAll('[data-review="external"] li')].map((l) => l.textContent)).toEqual(['bora@client.example']);
    await ui.unmount();
  });
});

describe('what changes after Send (P20.14)', () => {
  /** The composer over a store whose draft saves wait for `go`, then run in the order they were asked for. */
  const slowSaves = async (props: Partial<ComposerProps> = {}) => {
    const store = await openStore();
    const base = caller(store);
    let go = (): void => undefined;
    const held = new Promise<void>((res) => { go = res; });
    const slow = {
      call: async (m: string, ...a: unknown[]) => {
        if (m === 'saveDraft') await held;
        return (base.call as (...x: unknown[]) => Promise<unknown>)(m, ...a);
      },
    } as unknown as MailStoreCaller;
    const drafts = new OpenDrafts();
    const ui = await render({ store: slow, accountId: 'acc-1', own: [ME], ...props }, 'en', drafts);
    const finishSave = async () => {
      await act(async () => go());
      await settle();
      // On a loaded machine the store may still be at work when the DOM is already quiet.
      for (let i = 0; i < 100 && ui.step() === 'saving'; i++) await settle();
    };
    /** Another tab asks for the store: the open composers are saved, and this one stays (the other gave up). */
    const takeoverSave = async () => {
      await act(async () => void await drafts.saveAll());
      await settle();
    };
    /** Types like a user: a read-only field takes nothing. */
    const typeIfOpen = async (sel: string, value: string) => {
      if (!ui.el.querySelector<HTMLInputElement>(sel)?.readOnly) await ui.type(sel, value);
    };
    const external = () => [...ui.el.querySelectorAll('[data-review="external"] li')].map((l) => l.textContent);
    /** Picks a file to attach; the returned function ends its reading. */
    const pickFile = async () => {
      let read = (): void => undefined;
      const file = { name: 'rapor.pdf', type: 'application/pdf', size: 3, arrayBuffer: () => new Promise((res) => {
        read = () => res(new Uint8Array([1, 2, 3]).buffer);
      }) };
      await act(async () => {
        const input = ui.el.querySelector<HTMLInputElement>('#composer-attach');
        Object.defineProperty(input, 'files', { value: [file], configurable: true });
        input?.dispatchEvent(new Event('change', { bubbles: true }));
      });
      return async () => {
        await act(async () => read());
        await settle();
      };
    };
    return { ...ui, store, finishSave, takeoverSave, typeIfOpen, external, pickFile };
  };

  it.each(['#composer-to', '#composer-cc', '#composer-bcc'])(
    'a recipient typed in %s while Send saves is never sent to without being in the review', async (sel) => {
      const ui = await slowSaves();
      await ui.click('[data-action="show-cc"]');
      await ui.click('[data-action="show-bcc"]');
      await ui.type('#composer-to', 'bora@client.example');
      await ui.send();
      const more = 'eklenen@other.example';
      await ui.typeIfOpen(sel, sel === '#composer-to' ? `bora@client.example,${more}` : more);
      await ui.finishSave();
      expect(ui.step()).toBe('review');
      const listed = ui.external();
      await ui.takeoverSave();
      await ui.click('[data-action="confirm-send"]');
      expect(ui.step()).toBe('holding');
      const d = await ui.store.getDraft(D1);
      expect(d?.status).toBe('pending_send');
      expect([...(d?.to ?? []), ...(d?.cc ?? []), ...(d?.bcc ?? [])]).toEqual(listed);
      await ui.unmount();
    });

  it('the fields are read-only while Send saves and open again when that save fails', async () => {
    const ui = await slowSaves();
    const to = () => ui.el.querySelector<HTMLInputElement>('#composer-to');
    await ui.type('#composer-to', 'bora@client.example, yarim');
    await ui.send();
    expect(ui.step()).toBe('saving');
    expect(to()?.readOnly).toBe(true);
    await ui.finishSave();
    expect(ui.step()).toBe('error');
    expect(to()?.readOnly).toBe(false);
    await ui.unmount();
  });

  it('a plain Save leaves the fields writable', async () => {
    const ui = await slowSaves();
    await ui.type('#composer-to', 'bora@client.example');
    await ui.click('.composer-actions button[type="button"]');
    expect(ui.step()).toBe('saving');
    expect(ui.el.querySelector<HTMLInputElement>('#composer-to')?.readOnly).toBe(false);
    await ui.finishSave();
    await ui.unmount();
  });

  it('a file that is read while Send saves stops that send: the next Send reviews and sends all of it', async () => {
    const ui = await slowSaves();
    await ui.type('#composer-to', 'bora@client.example');
    const read = await ui.pickFile();
    await ui.send();
    await read();
    await ui.typeIfOpen('#composer-to', 'bora@client.example,eklenen@other.example');
    await ui.finishSave();
    expect(ui.step()).toBe('editing');
    expect((await ui.store.getDraft(D1))?.status).toBe('draft');
    await ui.send();
    expect(ui.external()).toEqual(['bora@client.example', 'eklenen@other.example']);
    await ui.click('[data-action="confirm-send"]');
    const d = await ui.store.getDraft(D1);
    expect(d).toMatchObject({ status: 'pending_send', to: ['bora@client.example', 'eklenen@other.example'] });
    expect(d?.attachments).toMatchObject([{ name: 'rapor.pdf' }]);
    await ui.unmount();
  });

  it('a second Send while the first still saves: only the second counts, and its review lists the added recipient', async () => {
    const ui = await slowSaves();
    await ui.type('#composer-to', 'ali@acme.com.tr');
    const read = await ui.pickFile();
    await ui.send();
    await read();
    expect(ui.step()).toBe('editing');
    await ui.type('#composer-to', 'ali@acme.com.tr,eklenen@other.example');
    await ui.send();
    await ui.finishSave();
    expect(ui.step()).toBe('review');
    expect(ui.external()).toEqual(['eklenen@other.example']);
    expect((await ui.store.getDraft(D1))?.status).toBe('draft');
    await ui.click('[data-action="confirm-send"]');
    expect(await ui.store.getDraft(D1)).toMatchObject({ status: 'pending_send', to: ['ali@acme.com.tr', 'eklenen@other.example'] });
    await ui.unmount();
  });
});

describe('size limit, paste and typing', () => {
  it('near the limit warns; over it Send is blocked and nothing is queued', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], messageLimitBytes: 50_000 });
    await ui.type('#composer-to', 'can@acme.com.tr');
    await ui.type('#composer-body', 'ş'.repeat(21_000));
    expect(ui.text('[data-size="near"]')).toBe('This message is 0.0 MB; the limit for this mailbox is 0.1 MB.');
    await ui.type('#composer-body', 'ş'.repeat(30_000));
    expect(ui.text('[data-size="over"]')).toBe('This message is 0.1 MB, over the 0.1 MB limit for this mailbox. Remove something to send it.');
    expect(ui.el.querySelector<HTMLButtonElement>('.composer button[type="submit"]')?.disabled).toBe(true);
    await act(async () => ui.el.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await settle();
    expect(await store.getDraft(D1)).toBeNull();
    await ui.unmount();
  });

  it('pasted text loses control characters at the caret; typing makes no store calls', async () => {
    const store = await openStore();
    const calls: string[] = [];
    // P12.01: the signature is given too (else the composer reads the mailbox signature setting when it opens).
    const ui = await render({ store: caller(store, calls), accountId: 'acc-1', own: [ME], undoSendSeconds: 10, signature: '' });
    expect(calls).toEqual([]);
    await ui.type('#composer-body', 'Merhaba  dünya');
    const ta = ui.el.querySelector<HTMLTextAreaElement>('#composer-body') as HTMLTextAreaElement;
    ta.setSelectionRange(8, 8);
    const ev = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
    ev.clipboardData = { getData: (k: string) => (k === 'text/plain' ? 'ılık\u0000\u001b\r\nsu' : '') };
    await act(async () => ta.dispatchEvent(ev));
    expect(ev.defaultPrevented).toBe(true);
    expect(ta.value).toBe('Merhaba ılık\nsu dünya');
    for (const ch of 'yazıyorum') await ui.type('#composer-body', ta.value + ch);
    expect(calls).toEqual([]);
    await ui.unmount();
  });
});
