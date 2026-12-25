// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.21 acceptance: the composer's From picker (owner decision KR39, ADR-0027; contracts/openapi.yaml
// `DraftContent.from`, `listSenderAddresses`). Expected behaviour from the owner decision and the contract:
//   * From is always shown (P21.07; before it only with a choice): it lists the usable addresses only (an unverified or
//     refused alias is never offered), the own address first and preselected;
//   * the pick is kept with the local draft and reopens with it; picking the own address again drops `from`;
//   * the provider draft autosave sends the pick as `from`, and omits it for the own address (older backends see the
//     same request);
//   * `from` must be one address (no display name, no header injection);
//   * English and Turkish.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { Composer, type ComposerProps } from '../src/features/mail/Composer';
import { autosaveProviderDraft, type AutosaveApi } from '../src/composer/autosave';
import { ApiError, type SenderAddress } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { checkDraft, DraftError, type DraftInput, type LocalDraft } from '../src/store/drafts';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { SenderChoices } from '../src/features/settings/senderAliases';
import { account, memDb, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const D1 = '00000000-0000-4000-8000-0000000000f1';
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
    const i = el.querySelector<HTMLInputElement>(sel);
    if (!i) throw new Error(`missing ${sel}`);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(i, v);
      i.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const pick = async (v: string) => {
    const s = el.querySelector<HTMLSelectElement>('#composer-from');
    if (!s) throw new Error('missing #composer-from');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(s, v);
      s.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  const click = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`missing ${sel}`);
    await act(async () => b.click());
    await settle();
  };
  const options = () => [...el.querySelectorAll<HTMLOptionElement>('#composer-from option')].map((o) => [o.value, o.textContent]);
  return { el, type, pick, click, options, unmount: () => act(() => root.unmount()) };
}

const addr = (address: string, source: SenderAddress['source'], status: SenderAddress['status'], name?: string): SenderAddress => ({
  address, source, status, usable: status === 'verified', ...(name ? { name } : {}),
});

function senders(addresses: SenderAddress[]): SenderChoices & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    list: async (accountId) => {
      asked.push(accountId);
      return { addresses, declarable: true };
    },
  };
}

const LIST = [
  addr(ME, 'account', 'verified'),
  addr('satis@acme.com.tr', 'declared', 'verified'),
  addr('yeni@acme.com.tr', 'declared', 'unverified'),
  addr('patron@baska.com', 'declared', 'failed'),
  addr('Destek@Acme.com.tr', 'provider', 'verified', 'Destek Ekibi'),
];

const input = (over: Partial<DraftInput> = {}): DraftInput => ({
  draftId: D1, accountId: 'acc-1', to: ['can@partner.com'], cc: [], subject: 'Teklif', body: 'Merhaba', ...over,
});

describe('From in the draft rules', () => {
  it('keeps one bare address and refuses anything else', () => {
    expect(checkDraft(input({ from: ' satis@acme.com.tr ' })).from).toBe('satis@acme.com.tr');
    expect('from' in checkDraft(input())).toBe(false);
    expect('from' in checkDraft(input({ from: '' }))).toBe(false);
    for (const bad of ['Satış <satis@acme.com.tr>', 'satis@acme.com.tr\r\nBcc: x@y.com', 'no-at-sign']) {
      expect(() => checkDraft(input({ from: bad }))).toThrow(DraftError);
    }
  });

  it('the provider draft autosave sends from, and omits it for the own address', async () => {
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
    await autosaveProviderDraft(api, input({ from: 'satis@acme.com.tr' }), null, { online: true, newKey: () => 'k1' });
    await autosaveProviderDraft(api, input(), 1, { online: true, newKey: () => 'k2' });
    expect(bodies).toEqual([
      { draft_id: D1, account_id: 'acc-1', content: { to: ['can@partner.com'], cc: [], subject: 'Teklif', body_text: 'Merhaba', from: 'satis@acme.com.tr' } },
      { base_revision: 1, content: { to: ['can@partner.com'], cc: [], subject: 'Teklif', body_text: 'Merhaba' } },
    ]);
  });
});

describe('the From picker', () => {
  it('shows the own address when it is the only one', async () => {
    const store = await openStore();
    const s = senders([addr(ME, 'account', 'verified'), addr('yeni@acme.com.tr', 'declared', 'unverified')]);
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', senders: s });
    expect(s.asked).toEqual(['acc-1']);
    expect(ui.options()).toEqual([['', ME]]);
    await ui.unmount();
  });

  it('offers the usable addresses, keeps the pick with the draft and reopens with it', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', senders: senders(LIST) });
    expect(ui.el.querySelector('label[for="composer-from"]')?.textContent).toBe('From');
    expect(ui.options()).toEqual([
      ['', ME],
      ['satis@acme.com.tr', 'satis@acme.com.tr'],
      ['Destek@Acme.com.tr', 'Destek Ekibi <Destek@Acme.com.tr>'],
    ]);
    expect((ui.el.querySelector('#composer-from') as HTMLSelectElement).value).toBe('');
    await ui.pick('satis@acme.com.tr');
    await ui.type('#composer-to', 'can@partner.com');
    await ui.click('.composer-actions button[type="button"]');
    const saved = await store.getDraft(D1);
    expect(saved).toMatchObject({ from: 'satis@acme.com.tr', to: ['can@partner.com'] });
    await ui.unmount();

    const again = await render({ store: caller(store), accountId: 'acc-1', own: [ME], draft: saved as LocalDraft, senders: senders(LIST) });
    expect((again.el.querySelector('#composer-from') as HTMLSelectElement).value).toBe('satis@acme.com.tr');
    // Back to the own address: no `from` is kept.
    await again.pick('');
    await again.click('.composer-actions button[type="button"]');
    expect((await store.getDraft(D1))?.from).toBeUndefined();
    await again.unmount();
  });

  it('a failed load leaves the own address', async () => {
    const store = await openStore();
    const failing: SenderChoices = { list: () => Promise.reject(new Error('offline')) };
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', senders: failing });
    expect(ui.options()).toEqual([['', ME]]);
    await ui.unmount();
  });

  it('a mailbox this member may not send from is not offered; one that could not be asked is, by its label (P21.07)', async () => {
    const store = await openStore();
    const answers: SenderChoices = { list: (id) => (id === 'acc-1' ? Promise.resolve({ addresses: LIST.slice(0, 1), declarable: true })
      : Promise.reject(id === 'acc-read'
        ? new ApiError({ status: 403, code: 'scope_required', message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined })
        : new Error('offline'))) };
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', senders: answers, mailboxes: [
      { accountId: 'acc-1', label: 'Acme' }, { accountId: 'acc-read', label: 'Okunur' }, { accountId: 'acc-3', label: 'Fastmail' },
    ] });
    expect(ui.options().map((o) => o[1])).toEqual([ME, 'Fastmail']);
    await ui.unmount();
  });

  it('Turkish', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', senders: senders(LIST) }, 'tr');
    expect(ui.el.querySelector('label[for="composer-from"]')?.textContent).toBe('Kimden');
    await ui.unmount();
  });
});
