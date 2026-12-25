// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.18 acceptance (client half): a Reply / Reply all / Forward names its original so the backend can write
// `In-Reply-To` / `References`. Expected behaviour from the task and contracts/openapi.yaml
// (CreateDraftRequest / UpdateDraftRequest `original_message_id`):
//   * the composer opened for a reply or forward keeps the original's canonical message ID with the local draft; a
//     reopened draft keeps the one it was saved with; a new message has none;
//   * the provider draft autosave and the queued-send dispatch send it as `original_message_id` on create and on
//     every update (an update composes the draft anew); a new conversation omits the field (older backends);
//   * the local draft rules accept only a message ID (UUID), never a raw header value.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { Composer, type ComposerProps } from '../src/features/mail/Composer';
import { autosaveProviderDraft, type AutosaveApi } from '../src/composer/autosave';
import type { ReplyContext } from '../src/composer/reply';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { checkDraft, DraftError, type DraftInput, type LocalDraft } from '../src/store/drafts';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { dispatchPendingSends, type DraftApi, type DraftQueue } from '../src/sync/drafts';
import { ApiError } from '../src/generated/api';
import { account, memDb, wrapDb } from './store-support';

const D1 = '00000000-0000-4000-8000-0000000000d1';
const ORIGINAL = '01900000-0000-7000-8000-00000004a001';
const ME = 'ayse@acme.com.tr';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;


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

const original: ReplyContext['original'] = {
  from: ['can@partner.com'], replyTo: [], to: [ME], cc: [], subject: 'Teklif', sender: 'Can Yılmaz',
  receivedAt: '2026-12-12T09:30:00Z', text: 'Fiyat ekte.', messageId: ORIGINAL,
};

const input = (over: Partial<DraftInput> = {}): DraftInput => ({
  draftId: D1, accountId: 'acc-1', to: ['can@partner.com'], cc: [], subject: 'Re: Teklif', body: 'Tamam', ...over,
});

describe('the original in the local draft rules', () => {
  it('keeps a message ID, refuses anything else, and has no key for a new conversation', () => {
    expect(checkDraft(input({ originalMessageId: ORIGINAL })).originalMessageId).toBe(ORIGINAL);
    expect('originalMessageId' in checkDraft(input())).toBe(false);
    for (const bad of ['<orig@partner.com>', 'x\r\nBcc: e@evil.test', '']) {
      if (bad === '') {
        expect('originalMessageId' in checkDraft(input({ originalMessageId: bad }))).toBe(false);
        continue;
      }
      expect(() => checkDraft(input({ originalMessageId: bad }))).toThrow(DraftError);
    }
  });
});

describe('the original reaches the backend', () => {
  it('autosave names it on create and on every update; a new conversation omits it', async () => {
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
    await autosaveProviderDraft(api, input({ originalMessageId: ORIGINAL }), null, { online: true, newKey: () => 'k1' });
    await autosaveProviderDraft(api, input({ originalMessageId: ORIGINAL }), 1, { online: true, newKey: () => 'k2' });
    await autosaveProviderDraft(api, input(), 2, { online: true, newKey: () => 'k3' });
    const content = { to: ['can@partner.com'], cc: [], subject: 'Re: Teklif', body_text: 'Tamam' };
    expect(bodies).toEqual([
      { draft_id: D1, account_id: 'acc-1', content, original_message_id: ORIGINAL },
      { base_revision: 1, content, original_message_id: ORIGINAL },
      { base_revision: 2, content },
    ]);
  });

  it('the queued send names it when it creates the draft and when it brings an existing one up to date', async () => {
    const queued = (id: string): LocalDraft => ({
      ...input({ draftId: id, originalMessageId: ORIGINAL }), status: 'pending_send', sendKey: `key-${id}`,
      queuedAt: '2026-12-17T08:00:00Z', updatedAt: '2026-12-17T08:00:00Z',
    });
    const D2 = '00000000-0000-4000-8000-0000000000d2';
    const drafts = [queued(D1), queued(D2)];
    const queue: DraftQueue = {
      listDrafts: async () => drafts,
      claimSend: async (id) => drafts.find((d) => d.draftId === id) ?? null,
      pinSendRevision: async (_id, _key, revision) => revision,
      moveSend: async () => null,
      recordDraftProvider: async () => undefined,
      releaseSend: async () => undefined,
      finishSend: async () => undefined,
      failSend: async () => undefined,
    };
    const bodies: unknown[] = [];
    const api: DraftApi = {
      createDraft: async (a) => {
        bodies.push(a.body);
        // D2 is already at the backend (an earlier dispatch got that far): 409, then an update.
        if (a.body.draft_id === D2) {
          throw new ApiError({ status: 409, code: 'conflict', message: 'x', retryable: false, requestId: 'r', retryAfterSeconds: undefined });
        }
        return { draft_id: a.body.draft_id, account_id: 'acc-1', revision: 1, held: false };
      },
      getDraft: async (a) => ({ draft_id: a.draftId, account_id: 'acc-1', revision: 1, held: false }),
      updateDraft: async (a) => {
        bodies.push(a.body);
        return { draft_id: a.draftId, account_id: 'acc-1', revision: 2, held: false };
      },
      sendDraft: async (a) => ({
        operation_id: `op-${a.draftId}`, account_id: 'acc-1', kind: 'send', state: 'pending_undo', provider_confirmed: false,
      }) as never,
    };
    await dispatchPendingSends(queue, api);
    expect(bodies).toEqual([
      expect.objectContaining({ draft_id: D1, original_message_id: ORIGINAL }),
      expect.objectContaining({ draft_id: D2, original_message_id: ORIGINAL }),
      expect.objectContaining({ base_revision: 1, original_message_id: ORIGINAL }),
    ]);
  });
});

describe('the composer keeps the original with the draft', () => {
  for (const mode of ['reply', 'replyAll', 'forward'] as const) {
    it(`${mode} saves the original's message ID; reopening keeps it`, async () => {
      const store = await openStore();
      const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', reply: { mode, original } });
      await ui.type('#composer-to', 'can@partner.com');
      await ui.click('.composer-actions button[type="button"]');
      const saved = await store.getDraft(D1);
      expect(saved?.originalMessageId).toBe(ORIGINAL);
      await ui.unmount();

      const again = await render({ store: caller(store), accountId: 'acc-1', own: [ME], draft: saved as LocalDraft });
      await again.type('#composer-body', 'Tekrar baktım.');
      await again.click('.composer-actions button[type="button"]');
      expect((await store.getDraft(D1))?.originalMessageId).toBe(ORIGINAL);
      await again.unmount();
    });
  }

  it('a new message has no original', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '' });
    await ui.type('#composer-to', 'can@partner.com');
    await ui.click('.composer-actions button[type="button"]');
    const saved = await store.getDraft(D1);
    expect(saved).toBeTruthy();
    expect(saved?.originalMessageId).toBeUndefined();
    await ui.unmount();
  });
});
