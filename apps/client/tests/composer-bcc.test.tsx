// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.01 acceptance: Bcc in the composer (UX-04 "To/CC/BCC"; docs/product/ux.md "Compose": BCC leak prevention).
// Expected behaviour from docs/product/ux.md and contracts/openapi.yaml (DraftContent.bcc):
//   * the Bcc field is closed until the user asks for it ("Add Bcc"); a reopened draft with blind recipients opens
//     with it; the saved local draft keeps the Bcc addresses;
//   * an address already in To or Cc is not also a blind recipient; Bcc counts toward the 100-recipient limit and
//     is checked like To and Cc; a draft whose only recipients are Bcc can be sent;
//   * the provider draft autosave sends the Bcc addresses as `bcc` (omitted when there are none, so older backends
//     see the same request);
//   * an external Bcc recipient is listed in the send review like any other external recipient;
//   * English and Turkish.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { Composer, type ComposerProps } from '../src/features/mail/Composer';
import { autosaveProviderDraft, type AutosaveApi } from '../src/composer/autosave';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { checkDraft, checkSendable, DraftError, type DraftInput, type LocalDraft } from '../src/store/drafts';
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

function caller(store: LocalStore): MailStoreCaller {
  return {
    call: (m: string, ...a: unknown[]) => (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[m]?.(...a),
  } as unknown as MailStoreCaller;
}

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

async function render(props: ComposerProps, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<I18nProvider locale={locale}><Composer newId={() => D1} {...props} /></I18nProvider>));
  await settle();
  const el = host;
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
  const value = (sel: string) => (el.querySelector(sel) as HTMLInputElement | null)?.value ?? null;
  return { el, type, click, text, value, unmount: () => act(() => root.unmount()) };
}

const input = (over: Partial<DraftInput> = {}): DraftInput => ({
  draftId: D1, accountId: 'acc-1', to: ['can@partner.com'], cc: [], subject: 'Teklif', body: 'Merhaba', ...over,
});

describe('Bcc in the draft rules', () => {
  it('drops a blind copy of a visible address, checks addresses and counts toward the limit', () => {
    const d = checkDraft(input({ cc: ['ece@partner.com'], bcc: ['CAN@partner.com', 'gizli@örnek.tr', 'ece@PARTNER.com', 'gizli@örnek.tr'] }));
    expect(d.bcc).toEqual(['gizli@örnek.tr']);
    expect(() => checkDraft(input({ bcc: ['Name <x@partner.com>'] }))).toThrow(DraftError);
    expect(() => checkDraft(input({ bcc: ['x@partner.com\r\nX-Evil: 1'] }))).toThrow(DraftError);
    const many = Array.from({ length: 99 }, (_, i) => `u${i}@partner.com`);
    expect(checkDraft(input({ bcc: many })).bcc).toHaveLength(99);
    try {
      checkDraft(input({ bcc: [...many, 'z@partner.com'] }));
      throw new Error('expected too_many_recipients');
    } catch (e) {
      expect((e as DraftError).problem).toBe('too_many_recipients');
    }
    // No blind recipients: no bcc key (drafts saved before P12.01 look the same).
    expect('bcc' in checkDraft(input({ bcc: [] }))).toBe(false);
  });

  it('a draft whose only recipients are Bcc can be sent; none at all cannot', () => {
    expect(() => checkSendable(input({ to: [], bcc: ['gizli@örnek.tr'] }))).not.toThrow();
    expect(() => checkSendable(input({ to: [] }))).toThrow(DraftError);
  });

  it('the provider draft autosave sends bcc, and omits it when there is none', async () => {
    const bodies: unknown[] = [];
    const api: AutosaveApi = {
      createDraft: async (a) => {
        bodies.push(a.body);
        return { draft_id: D1, account_id: 'acc-1', revision: 1, held: false };
      },
      getDraft: async () => ({ draft_id: D1, account_id: 'acc-1', revision: 1, held: false }),
      updateDraft: async (a) => {
        bodies.push(a.body);
        return { draft_id: D1, account_id: 'acc-1', revision: 2, held: false };
      },
    };
    await autosaveProviderDraft(api, input({ bcc: ['gizli@örnek.tr'] }), null, { online: true, newKey: () => 'k1' });
    await autosaveProviderDraft(api, input(), 1, { online: true, newKey: () => 'k2' });
    expect(bodies).toEqual([
      { draft_id: D1, account_id: 'acc-1', content: { to: ['can@partner.com'], cc: [], bcc: ['gizli@örnek.tr'], subject: 'Teklif', body_text: 'Merhaba' } },
      { base_revision: 1, content: { to: ['can@partner.com'], cc: [], subject: 'Teklif', body_text: 'Merhaba' } },
    ]);
  });
});

describe('Bcc in the composer', () => {
  it('opens on request, saves the blind recipients and reopens with the field shown', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '' });
    expect(ui.el.querySelector('#composer-bcc')).toBeNull();
    expect(ui.text('[data-action="show-bcc"]')).toBe('Bcc');
    await ui.click('[data-action="show-bcc"]');
    expect(ui.el.querySelector('label[for="composer-bcc"]')?.textContent).toBe('Bcc');
    await ui.type('#composer-to', 'can@partner.com');
    await ui.type('#composer-bcc', 'gizli@örnek.tr, can@partner.com');
    await ui.type('#composer-subject', 'Teklif');
    await ui.click('.composer-actions button[type="button"]');
    const saved = await store.getDraft(D1);
    expect(saved).toMatchObject({ to: ['can@partner.com'], cc: [], bcc: ['gizli@örnek.tr'], subject: 'Teklif' });
    await ui.unmount();

    const again = await render({ store: caller(store), accountId: 'acc-1', own: [ME], draft: saved as LocalDraft });
    expect(again.el.querySelector('[data-field="bcc"]')?.getAttribute('data-value')).toBe('gizli@örnek.tr');
    expect(again.el.querySelector('[data-action="show-bcc"]')).toBeNull();
    await again.unmount();
  });

  it('an external Bcc recipient is listed in the send review', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', undoSendSeconds: 5 });
    await ui.type('#composer-to', 'deniz@acme.com.tr');
    await ui.click('[data-action="show-bcc"]');
    await ui.type('#composer-bcc', 'rakip@partner.com');
    await ui.click('.composer button[type="submit"]');
    expect(ui.text('[data-review="external"]')).toContain('rakip@partner.com');
    expect((await store.getDraft(D1))?.bcc).toEqual(['rakip@partner.com']);
    await ui.unmount();
  });

  it('Turkish', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '' }, 'tr');
    expect(ui.text('[data-action="show-bcc"]')).toBe('Gizli (Bcc)');
    await ui.click('[data-action="show-bcc"]');
    expect(ui.el.querySelector('label[for="composer-bcc"]')?.textContent).toBe('Gizli (Bcc)');
    await ui.unmount();
  });
});
