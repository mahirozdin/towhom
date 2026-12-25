// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.19 acceptance (client half): composer attachments. Expected behaviour from the task, docs/product/ux.md
// (UX-04 "attachments", size limits) and contracts/openapi.yaml (`attachments` on CreateDraftRequest /
// UpdateDraftRequest, `addDraftAttachment` as a streamed application/octet-stream upload):
//   * the composer attaches files (each at most 25 MiB) and removes them; their sizes count against the mailbox
//     limit (near: warning, over: Send blocked);
//   * the files stay in the sealed local draft (offline, and reopened drafts keep them byte for byte);
//   * a forward offers the original's attachments, all kept at first; the user's choice decides which go with the
//     draft (as `original` parts the backend copies, never re-uploaded by the client);
//   * the provider draft save names the parts it keeps; a file the provider draft does not hold yet is uploaded
//     once, as the raw bytes with its name percent-encoded, from the revision the save produced; a later save keeps
//     it by its part ID instead of uploading it again; a removed file is no longer named;
//   * P17.23: a replayed upload's answer gives each file its own part even when the provider holds the files in another
//     order than the list, so an uploaded file is never swapped for a forwarded one;
//   * a queued send uploads the draft's files before it pins the revision, so the send is of the copy with them;
//   * the local draft rules refuse files that do not match their size, empty or oversized files, original parts
//     without an original, and more than the limits.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Composer, type ComposerProps } from '../src/features/mail/Composer';
import { autosaveProviderDraft, type AutosaveApi } from '../src/composer/autosave';
import { attachFile, fromBase64, toBase64 } from '../src/composer/attachments';
import type { ReplyContext } from '../src/composer/reply';
import { I18nProvider } from '../src/i18n/I18nProvider';
import {
  checkDraft, DraftError, MAX_ATTACHMENT_BYTES, type DraftAttachment, type DraftInput, type LocalDraft,
} from '../src/store/drafts';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { dispatchPendingSends, type DraftApi, type DraftQueue } from '../src/sync/drafts';
import { ApiError, type AddDraftAttachmentOptions, type Draft } from '../src/generated/api';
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
  vi.restoreAllMocks();
});

/**
 * P17.27: the composer's autosave timer, run only when the test says so. Timers of exactly HELD_DELAY_MS are held, all
 * others stay real. The delay is shorter than one settle(), so an autosave that escaped the hold would run between two
 * edits every time, not only on a loaded machine.
 */
const HELD_DELAY_MS = 7;
function holdAutosave() {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const held = new Map<unknown, () => void>();
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...args: unknown[]) => {
    if (ms !== HELD_DELAY_MS) return realSet(run, ms, ...args);
    const handle = {};
    held.set(handle, run);
    return handle;
  }) as never);
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((handle: never) => {
    if (!held.delete(handle)) realClear(handle);
  }) as never);
  /** The user stopped typing: runs the one autosave that is due. */
  return async () => {
    const due = [...held.values()];
    expect(due).toHaveLength(1);
    held.clear();
    await act(async () => due[0]?.());
  };
}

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

let ids = 0;
async function render(props: ComposerProps) {
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const newId = () => (ids++ === 0 ? D1 : `00000000-0000-4000-8000-${String(ids).padStart(12, '0')}`);
  ids = 0;
  await act(async () => root.render(<I18nProvider locale="tr"><Composer newId={newId} {...props} /></I18nProvider>));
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
  const attach = async (...files: File[]) => {
    const i = el.querySelector<HTMLInputElement>('#composer-attach');
    if (!i) throw new Error('missing #composer-attach');
    Object.defineProperty(i, 'files', { configurable: true, value: files });
    await act(async () => i.dispatchEvent(new Event('change', { bubbles: true })));
    await settle();
  };
  return { el, type, click, attach, unmount: () => act(() => root.unmount()) };
}

const bytes = (text: string, extra: number[] = [0, 255, 254, 10, 13]) => new Uint8Array([...new TextEncoder().encode(text), ...extra]);
const fileOf = (name: string, data: Uint8Array, type = 'application/pdf') => new File([data as Uint8Array<ArrayBuffer>], name, { type });
// jsdom's btoa is plain JavaScript: encode each buffer once (the 18 MiB case reuses one buffer twice), so the test
// stays far from the timeout on a loaded machine. The bytes and assertions are unchanged.
const encoded = new WeakMap<Uint8Array, string>();
const base64Of = (data: Uint8Array) => {
  let b = encoded.get(data);
  if (b === undefined) encoded.set(data, (b = toBase64(data)));
  return b;
};
const att = (key: string, data: Uint8Array, over: Partial<DraftAttachment> = {}): DraftAttachment => ({
  key, name: `${key}.pdf`, type: 'application/pdf', size: data.length, data: base64Of(data), ...over,
});
const input = (over: Partial<DraftInput> = {}): DraftInput => ({
  draftId: D1, accountId: 'acc-1', to: ['can@partner.com'], cc: [], subject: 'Rapor', body: 'Ekte.', ...over,
});
const draftAt = (revision: number, parts: string[] = []): Draft => ({
  draft_id: D1, account_id: 'acc-1', revision, held: false,
  attachments: parts.map((p, i) => ({ part_id: String(i + 2), filename: p, content_type: 'application/pdf', size: 1 })),
});

describe('attachments in the local draft rules', () => {
  const pdf = bytes('%PDF Canary-Ek-3b9d');
  it('keeps files and chosen original parts, byte for byte', () => {
    const d = checkDraft(input({
      originalMessageId: ORIGINAL,
      attachments: [att('a', pdf), { key: 'o', name: 'fatura.pdf', type: 'application/pdf', size: 900, original: '2.1' }],
    }));
    expect(d.attachments?.map((a) => a.key)).toEqual(['a', 'o']);
    expect(fromBase64(d.attachments?.[0]?.data ?? '')).toEqual(pdf);
    expect(d.attachments?.[1]).toEqual({ key: 'o', name: 'fatura.pdf', type: 'application/pdf', size: 900, original: '2.1' });
    expect('attachments' in checkDraft(input())).toBe(false);
    expect(checkDraft(input({ attachments: [] })).attachments).toEqual([]);
  });

  it('refuses broken, empty, oversized and orphaned attachments', () => {
    const problem = (over: Partial<DraftInput>) => {
      try {
        checkDraft(input(over));
        return 'ok';
      } catch (e) {
        return e instanceof DraftError ? e.problem : 'other';
      }
    };
    expect(problem({ attachments: [att('a', pdf, { size: pdf.length + 1 })] })).toBe('bad_attachment');
    expect(problem({ attachments: [att('a', pdf, { data: 'not base64!' })] })).toBe('bad_attachment');
    expect(problem({ attachments: [att('a', new Uint8Array())] })).toBe('bad_attachment');
    expect(problem({ attachments: [att('a', pdf), att('a', pdf)] })).toBe('bad_attachment');
    expect(problem({ attachments: [{ key: 'o', name: 'x', type: '', size: 1, original: '2' }] })).toBe('bad_attachment');
    expect(problem({ originalMessageId: ORIGINAL, attachments: [{ key: 'o', name: 'x', type: '', size: 1, original: '2.' }] }))
      .toBe('bad_attachment');
    const big = new Uint8Array(18 * 1024 * 1024);
    expect(problem({ attachments: [att('a', big), att('b', big)] })).toBe('too_large');
    expect(problem({ attachments: Array.from({ length: 101 }, (_, i) => att(`k${i}`, pdf)) })).toBe('too_large');
  });

  it('a picked file over 25 MiB is refused before it is read; an empty one too', async () => {
    let read = false;
    const huge = { name: 'video.mp4', type: 'video/mp4', size: MAX_ATTACHMENT_BYTES + 1, arrayBuffer: async () => { read = true; return new ArrayBuffer(0); } };
    await expect(attachFile(huge, 'k')).rejects.toMatchObject({ problem: 'too_large' });
    expect(read).toBe(false);
    await expect(attachFile(fileOf('bos.txt', new Uint8Array()), 'k')).rejects.toMatchObject({ problem: 'bad_attachment' });
  });
});

describe('attachments reach the provider draft through the backend', () => {
  const pdf = bytes('%PDF Canary-Ek-3b9d');

  function fakeApi() {
    const calls: { op: string; body?: unknown; upload?: Omit<AddDraftAttachmentOptions, 'body'> & { bytes: Uint8Array } }[] = [];
    let revision = 0;
    let parts: string[] = [];
    const api: AutosaveApi & DraftApi = {
      createDraft: async (a) => {
        calls.push({ op: 'create', body: a.body });
        revision = 1;
        parts = (a.body.attachments ?? []).map((r) => `${r.source}:${r.part_id}`);
        return draftAt(revision, parts);
      },
      getDraft: async () => ({ draft_id: D1, account_id: 'acc-1', revision, held: false }),
      updateDraft: async (a) => {
        calls.push({ op: 'update', body: a.body });
        if (a.body.base_revision !== revision) throw new Error('stale');
        revision += 1;
        if (a.body.attachments) parts = a.body.attachments.map((r) => `${r.source}:${r.part_id}`);
        return draftAt(revision, parts);
      },
      addDraftAttachment: async (a) => {
        const { body, ...rest } = a;
        calls.push({ op: 'upload', upload: { ...rest, bytes: new Uint8Array(body as Uint8Array) } });
        if (a.baseRevision !== revision) throw new Error('stale');
        revision += 1;
        parts = [...parts, decodeURIComponent(a.attachmentName)];
        return draftAt(revision, parts);
      },
      sendDraft: async (a) => {
        calls.push({ op: 'send', body: a.body });
        return { operation_id: 'op-1', account_id: 'acc-1', kind: 'send', state: 'pending_undo', provider_confirmed: false } as never;
      },
    };
    return { api, calls };
  }

  it('uploads a new file once, after the save, then keeps it by its part', async () => {
    const { api, calls } = fakeApi();
    const name = 'Rapor şubat.pdf';
    const d = input({ attachments: [att('a', pdf, { name })] });
    const first = await autosaveProviderDraft(api, d, null, { online: true, newKey: () => 'k1' });
    expect(first.outcome).toBe('saved');
    expect(first.revision).toBe(2);
    expect(calls[0]).toEqual({ op: 'create', body: expect.objectContaining({ attachments: [] }) });
    expect(calls[1]?.op).toBe('upload');
    expect(calls[1]?.upload).toMatchObject({ draftId: D1, baseRevision: 1, attachmentName: 'Rapor%20%C5%9Fubat.pdf', attachmentType: 'application/pdf' });
    expect(calls[1]?.upload?.bytes).toEqual(pdf);
    expect(first.attachments?.[0]?.part).toEqual({ id: '2', revision: 2 });

    // The next save keeps it by its part ID: no second upload.
    const second = await autosaveProviderDraft(api, { ...d, body: 'Ekte, güncel.', attachments: first.attachments ?? [] }, 2,
      { online: true, newKey: () => 'k2' });
    expect(second.revision).toBe(3);
    expect(calls.slice(2)).toEqual([{ op: 'update', body: expect.objectContaining({ base_revision: 2, attachments: [{ source: 'draft', part_id: '2' }] }) }]);

    // Removed: the save names no part.
    await autosaveProviderDraft(api, { ...d, attachments: [] }, 3, { online: true, newKey: () => 'k3' });
    expect(calls.slice(3)).toEqual([{ op: 'update', body: expect.objectContaining({ base_revision: 3, attachments: [] }) }]);
    expect(calls.filter((c) => c.op === 'upload')).toHaveLength(1);
  });

  it('a part held at another revision is uploaded again from the sealed bytes', async () => {
    const { api, calls } = fakeApi();
    await api.createDraft({ idempotencyKey: 'x', body: { draft_id: D1, account_id: 'acc-1', content: { to: [], cc: [], subject: '', body_text: '' } } });
    calls.length = 0;
    const d = input({ attachments: [att('a', pdf, { part: { id: '2', revision: 7 } })] });
    const r = await autosaveProviderDraft(api, d, 1, { online: true, newKey: () => 'k' });
    expect(r.outcome).toBe('saved');
    expect(calls.map((c) => c.op)).toEqual(['update', 'upload']);
    expect(calls[0]?.body).toMatchObject({ attachments: [] });
    expect(calls[1]?.upload?.bytes).toEqual(pdf);
  });

  it('a forward keeps the chosen original parts by reference, never uploading them', async () => {
    const { api, calls } = fakeApi();
    const d = input({ originalMessageId: ORIGINAL, attachments: [{ key: 'o', name: 'fatura.pdf', type: 'application/pdf', size: 9, original: '3' }] });
    await autosaveProviderDraft(api, d, null, { online: true, newKey: () => 'k' });
    expect(calls).toEqual([{
      op: 'create',
      body: expect.objectContaining({ original_message_id: ORIGINAL, attachments: [{ source: 'original', part_id: '3' }] }),
    }]);
  });

  it('a draft that never had attachments names none (the backend keeps the copy as it is)', async () => {
    const { api, calls } = fakeApi();
    await autosaveProviderDraft(api, input(), null, { online: true, newKey: () => 'k' });
    expect('attachments' in (calls[0]?.body as object)).toBe(false);
  });

  it('a queued send uploads its files before it pins the revision', async () => {
    const { api, calls } = fakeApi();
    const queued: LocalDraft = {
      ...input({ attachments: [att('a', pdf)] }), status: 'pending_send', sendKey: 'send-1',
      queuedAt: '2026-12-17T08:00:00Z', updatedAt: '2026-12-17T08:00:00Z',
    };
    const pins: number[] = [];
    const queue: DraftQueue = {
      listDrafts: async () => [queued],
      claimSend: async () => queued,
      pinSendRevision: async (_id, _key, revision) => {
        pins.push(revision);
        return revision;
      },
      moveSend: async () => null,
      recordDraftProvider: async () => undefined,
      releaseSend: async () => undefined,
      finishSend: async () => undefined,
      failSend: async () => undefined,
    };
    const results = await dispatchPendingSends(queue, api);
    expect(results[0]?.outcome).toBe('sent');
    expect(calls.map((c) => c.op)).toEqual(['create', 'upload', 'send']);
    expect(calls[1]?.upload?.idempotencyKey).toBe(`autosave-${D1}-upload-a-1`);
    expect(pins).toEqual([2]);
    expect(calls[2]?.body).toEqual({ draft_revision: 2, undo_window_seconds: 0 });
  });
});

describe('the composer attaches, removes and keeps files in the sealed local draft', () => {
  const original: ReplyContext['original'] = {
    from: ['can@partner.com'], replyTo: [], to: [ME], cc: [], subject: 'Teklif', sender: 'Can Yılmaz',
    receivedAt: '2026-12-12T09:30:00Z', text: 'Fiyat ekte.', messageId: ORIGINAL,
    attachments: [
      { partId: '2', filename: 'fatura.pdf', mimeType: 'application/pdf', size: 1200 },
      { partId: '3', filename: 'logo.png', mimeType: 'image/png', size: 300 },
    ],
  };

  it('attaches files, lists them, removes one and saves the rest with their bytes', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '' });
    await ui.type('#composer-to', 'can@partner.com');
    const pdf = bytes('%PDF Canary-Ek-3b9d');
    await ui.attach(fileOf('Rapor şubat.pdf', pdf), fileOf('not.txt', bytes('metin'), 'text/plain'));
    expect(ui.el.querySelector('[data-part="attachments"]')?.textContent).toContain('Rapor şubat.pdf');
    expect(ui.el.querySelectorAll('[data-attachment]')).toHaveLength(2);
    await ui.click('[data-attachment]:nth-child(2) [data-action="remove-attachment"]');
    expect(ui.el.querySelectorAll('[data-attachment]')).toHaveLength(1);
    await ui.click('.composer-actions button[type="button"]');
    const saved = await store.getDraft(D1);
    expect(saved?.attachments?.map((a) => [a.name, a.type, a.size])).toEqual([['Rapor şubat.pdf', 'application/pdf', pdf.length]]);
    expect(fromBase64(saved?.attachments?.[0]?.data ?? '')).toEqual(pdf);
    await ui.unmount();

    // Reopened (e.g. after going offline and restarting), the draft still has the file.
    const again = await render({ store: caller(store), accountId: 'acc-1', own: [ME], draft: saved as LocalDraft });
    expect(again.el.querySelector('[data-part="attachments"]')?.textContent).toContain('Rapor şubat.pdf');
    await again.unmount();
  });

  it('removing a file whose upload answer was lost does not stop the provider autosave (P12.36)', async () => {
    const store = await openStore();
    const ops: string[] = [];
    let revision = 0;
    let mark = '';
    let lost = 2; // The upload commits, but its answer and the retry's never arrive.
    const stale = () => new ApiError({ status: 409, code: 'conflict', message: 'stale', retryable: false } as never);
    const api: AutosaveApi = {
      createDraft: async () => {
        ops.push('create');
        revision = 1;
        return draftAt(1);
      },
      getDraft: async () => draftAt(revision),
      updateDraft: async (a) => {
        ops.push(`update@${a.body.base_revision}:${a.body.attachments?.length}`);
        if (a.body.base_revision !== revision) throw stale();
        revision += 1;
        return draftAt(revision);
      },
      addDraftAttachment: async (a) => {
        ops.push(`upload@${a.baseRevision}`);
        if (a.baseRevision === revision) {
          revision += 1;
          mark = a.idempotencyKey;
        } else if (a.idempotencyKey !== mark) throw stale();
        if (lost > 0) {
          lost -= 1;
          throw new TypeError('network');
        }
        return draftAt(revision, ['a']);
      },
    };
    const note = async (outcome: string) => {
      for (let i = 0; i < 100 && !host?.querySelector(`[data-autosave="${outcome}"]`); i++) await settle();
      expect(host?.querySelector('[data-autosave]')?.getAttribute('data-autosave')).toBe(outcome);
    };
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', autosave: { api, online: () => true }, autosaveDelayMs: 50 });
    await ui.type('#composer-to', 'can@partner.com');
    await ui.attach(fileOf('rapor.pdf', bytes('%PDF')));
    await note('failed');
    expect(ops).toEqual(['create', 'upload@1', 'upload@1']);
    await ui.click('[data-attachment] [data-action="remove-attachment"]');
    await note('saved');
    expect(ops.slice(3)).toEqual(['upload@1', 'update@2:0']);
    await ui.unmount();
  });

  // P12 review r1: a provider save still waiting for an answer is not overtaken by the next one, which would start from
  // the revision before it and be refused as another editor's.
  it.each([
    ['the recovery read of a lost upload', true, ['update@1:0', 'upload@2', 'upload@2', 'get', 'get', 'upload@2', 'update@3:1']],
    ['the upload', false, ['update@1:0', 'upload@2', 'update@3:1']],
  ])('edits made while the autosave waits for %s are saved after it, never refused as stale', async (_name, lose, expected) => {
    const store = await openStore();
    const ops: string[] = [];
    let revision = 0;
    let mark = '';
    let uploads = 0;
    let body = '';
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const stale = () => new ApiError({ status: 409, code: 'conflict', message: 'stale', retryable: false } as never);
    const api: AutosaveApi = {
      createDraft: async () => {
        revision = 1;
        return draftAt(1);
      },
      getDraft: async () => {
        ops.push('get');
        await gate;
        return draftAt(revision);
      },
      updateDraft: async (a) => {
        ops.push(`update@${a.body.base_revision}:${a.body.attachments?.length}`);
        if (a.body.base_revision !== revision) throw stale();
        revision += 1;
        body = a.body.content.body_text;
        return draftAt(revision, a.body.attachments?.length ? ['rapor.pdf'] : []);
      },
      addDraftAttachment: async (a) => {
        ops.push(`upload@${a.baseRevision}`);
        uploads += 1;
        if (lose && uploads === 2) throw new ApiError({ status: 503, code: 'unavailable', message: 'busy', retryable: true } as never);
        if (a.baseRevision === revision) {
          revision += 1;
          mark = a.idempotencyKey;
        } else if (a.idempotencyKey !== mark) throw stale();
        if (lose && uploads === 1) throw new TypeError('network');
        if (!lose) await gate;
        return draftAt(revision, ['rapor.pdf']);
      },
    };
    const waitFor = async (check: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 100 && !(await check()); i++) await settle();
      expect(await check()).toBe(true);
    };
    const note = () => host?.querySelector('[data-autosave]')?.getAttribute('data-autosave');
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', autosave: { api, online: () => true }, autosaveDelayMs: 50 });
    await ui.type('#composer-to', 'can@partner.com');
    await waitFor(() => note() === 'saved');
    await ui.attach(fileOf('rapor.pdf', bytes('%PDF')));
    await waitFor(() => ops.at(-1) === (lose ? 'get' : 'upload@2'));
    // Two more autosaves come due while that answer is outstanding: both reach the local draft at once.
    for (const text of ['ilk', 'son']) {
      await ui.type('#composer-body', text);
      await waitFor(async () => (await store.getDraft(D1))?.body === text);
      await settle();
    }
    release();
    for (let i = 0; i < 50 && revision < 4; i++) await settle();
    await settle();
    expect(ops).toEqual(expected);
    expect(note()).toBe('saved');
    expect(body).toBe('son');
    await ui.unmount();
  });

  // P12 review r2: a save waiting for its turn is not dropped because Save (or the send review) took the composer out of
  // editing meanwhile; the first answer here is a 503 that wrote nothing, so the waiting save goes from revision 1.
  it.each([
    ['Save', 'saved'],
    ['Send, then Back to editing', 'review'],
    ['Send, then Undo', 'undo'],
  ])('an autosave waiting for its turn still reaches the provider after %s', async (_name, way) => {
    const store = await openStore();
    const ops: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const api: AutosaveApi = {
      createDraft: async () => draftAt(1),
      getDraft: async () => draftAt(1),
      updateDraft: async (a) => {
        ops.push(`update@${a.body.base_revision}:${a.body.content.body_text}`);
        if (ops.length > 1) return draftAt(2);
        await gate;
        throw new ApiError({ status: 503, code: 'unavailable', message: 'busy', retryable: true } as never);
      },
    };
    const note = () => host?.querySelector('[data-autosave]')?.getAttribute('data-autosave');
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', undoSendSeconds: 30, autosave: { api, online: () => true }, autosaveDelayMs: 50 });
    await ui.type('#composer-to', way === 'undo' ? 'can@acme.com.tr' : 'can@partner.com' /* an outside address: Send asks for a review */);
    for (let i = 0; i < 100 && note() !== 'saved'; i++) await settle();
    for (const text of ['ilk', 'son']) {
      await ui.type('#composer-body', text);
      for (let i = 0; i < 100 && (await store.getDraft(D1))?.body !== text; i++) await settle();
      await settle();
    }
    expect(ops).toEqual(['update@1:ilk']);
    if (way === 'saved') {
      await ui.click('.composer-actions button[type="button"]');
    } else {
      await act(async () => {
        ui.el.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      await settle();
      expect(ui.el.querySelector(way === 'review' ? '[data-action="confirm-send"]' : '[data-action="undo-send"]')).not.toBeNull();
    }
    release();
    for (let i = 0; i < 10; i++) await settle();
    if (way !== 'saved') {
      expect(ops).toEqual(['update@1:ilk']); // nothing is written while the message is on its way out
      await ui.click(way === 'review' ? '[data-action="review-back"]' : '[data-action="undo-send"]');
    }
    for (let i = 0; i < 50 && ops.length < 2; i++) await settle();
    await settle();
    expect(ops).toEqual(['update@1:ilk', 'update@1:son']);
    await ui.unmount();
  });

  // P21.15: the composer hands the lost update to its next autosave, which goes on from the revision it made.
  it('an autosave whose answer was lost is no conflict for the next one', async () => {
    const store = await openStore();
    const ops: string[] = [];
    let revision = 1;
    let mark = '';
    let reads = 0;
    const api: AutosaveApi = {
      createDraft: async () => draftAt(1),
      getDraft: async (a) => {
        reads += 1;
        if (reads === 1) throw new TypeError('network');
        return a.saveKey === mark ? draftAt(revision) : { draft_id: D1, account_id: 'acc-1', revision, held: false };
      },
      updateDraft: async (a) => {
        ops.push(`update@${a.body.base_revision}:${a.body.content.body_text}`);
        if (a.body.base_revision !== revision) throw new ApiError({ status: 409, code: 'conflict', message: 'stale', retryable: false } as never);
        revision += 1;
        mark = a.idempotencyKey;
        if (ops.length === 1) throw new TypeError('network');
        return draftAt(revision);
      },
    };
    const note = () => host?.querySelector('[data-autosave]')?.getAttribute('data-autosave');
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', autosave: { api, online: () => true }, autosaveDelayMs: 50 });
    await ui.type('#composer-to', 'can@partner.com');
    for (let i = 0; i < 100 && note() !== 'saved'; i++) await settle();
    await ui.type('#composer-body', 'ilk');
    for (let i = 0; i < 100 && note() !== 'failed'; i++) await settle();
    expect((await store.getDraft(D1))?.provider).toMatchObject({ revision: 1, lostSaves: [{ key: mark }] });
    await ui.type('#composer-body', 'son');
    for (let i = 0; i < 100 && note() !== 'saved'; i++) await settle();
    expect(note()).toBe('saved');
    expect(ops).toEqual(['update@1:ilk', 'update@2:son']);
    expect((await store.getDraft(D1))?.provider).toMatchObject({ revision: 3 });
    await ui.unmount();
  });

  it('a conflict reported while a later save waits stays shown, and that save writes nothing (P12 review r1)', async () => {
    const store = await openStore();
    const ops: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const api: AutosaveApi = {
      createDraft: async () => draftAt(1),
      getDraft: async () => draftAt(2),
      updateDraft: async (a) => {
        ops.push(`update@${a.body.base_revision}`);
        await gate;
        throw new ApiError({ status: 409, code: 'conflict', message: 'stale', retryable: false } as never);
      },
    };
    const note = () => host?.querySelector('[data-autosave]')?.getAttribute('data-autosave');
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', autosave: { api, online: () => true }, autosaveDelayMs: 50 });
    await ui.type('#composer-to', 'can@partner.com');
    for (let i = 0; i < 100 && note() !== 'saved'; i++) await settle();
    for (const text of ['ilk', 'son']) {
      await ui.type('#composer-body', text);
      for (let i = 0; i < 100 && (await store.getDraft(D1))?.body !== text; i++) await settle();
      await settle();
    }
    release();
    for (let i = 0; i < 20 && note() !== 'conflict'; i++) await settle();
    await settle();
    expect(note()).toBe('conflict');
    expect(ops).toEqual(['update@1']);
    await ui.unmount();
  });

  // P17.23: the provider order is not the list's order, so the replayed answer's parts are matched by file, not place.
  it.each([
    ['nothing else changes', null, ['yerel-a.pdf', 'fatura.pdf', 'yerel-c.pdf']],
    ['the original is deselected again', 'input[data-original-part="2"]', ['yerel-a.pdf', 'yerel-c.pdf']],
    ['the first local file is removed', '[data-attachment]:nth-child(1) [data-action="remove-attachment"]', ['fatura.pdf', 'yerel-c.pdf']],
  ])('a replayed upload never swaps an uploaded file for a forwarded one: %s (P17.23)', async (_name, change, expected) => {
    const store = await openStore();
    const files: Record<string, string> = { 'fatura.pdf': 'B-original', 'yerel-a.pdf': 'A-local', 'yerel-c.pdf': 'C-local' };
    const uploads: string[] = [];
    const orders: string[][] = [];
    let held: { name: string; text: string }[] = [];
    let revision = 0;
    let mark = '';
    let lose = 2; // C's upload commits, but its answer and the retry's never arrive.
    const stale = () => new ApiError({ status: 409, code: 'conflict', message: 'stale', retryable: false } as never);
    const write = (next: typeof held) => {
      held = next;
      revision += 1;
      orders.push(held.map((h) => h.name));
    };
    const compose = (refs: readonly { source: string; part_id: string }[] = []) => write(refs.map((r) => {
      const kept = r.source === 'original' ? { name: 'fatura.pdf', text: 'B-original' } : held[Number(r.part_id) - 2];
      if (!kept || (r.source === 'original' && r.part_id !== '2')) throw new Error(`unknown part ${r.source}:${r.part_id}`);
      return kept;
    }));
    const answer = () => draftAt(revision, held.map((h) => h.name));
    const api: AutosaveApi = {
      createDraft: async (a) => {
        compose(a.body.attachments);
        return answer();
      },
      getDraft: async () => ({ draft_id: D1, account_id: 'acc-1', revision, held: false }),
      updateDraft: async (a) => {
        if (a.body.base_revision !== revision) throw stale();
        compose(a.body.attachments);
        return answer();
      },
      addDraftAttachment: async (a) => {
        const name = decodeURIComponent(a.attachmentName);
        uploads.push(name);
        if (a.baseRevision === revision) {
          write([...held, { name, text: new TextDecoder().decode(a.body as Uint8Array) }]);
          mark = a.idempotencyKey;
        } else if (a.idempotencyKey !== mark) throw stale();
        if (name === 'yerel-c.pdf' && lose > 0) {
          lose -= 1;
          throw new TypeError('network');
        }
        return answer();
      },
    };
    const note = async (outcome: string) => {
      for (let i = 0; i < 100 && !host?.querySelector(`[data-autosave="${outcome}"]`); i++) await settle();
      expect(host?.querySelector('[data-autosave]')?.getAttribute('data-autosave')).toBe(outcome);
    };
    const listed = async (name: string) => {
      for (let i = 0; i < 100 && !host?.textContent?.includes(name); i++) await settle();
      expect(host?.textContent).toContain(name);
    };
    const forwarded = { ...original, attachments: original.attachments?.slice(0, 1) ?? [] };
    const autosaveNow = holdAutosave();
    const ui = await render({
      store: caller(store), accountId: 'acc-1', own: [ME], signature: '', reply: { mode: 'forward', original: forwarded },
      autosave: { api, online: () => true }, autosaveDelayMs: HELD_DELAY_MS,
    });
    await ui.click('input[data-original-part="2"]');
    await ui.attach(fileOf('yerel-a.pdf', bytes('A-local', [])));
    await listed('yerel-a.pdf');
    await ui.click('input[data-original-part="2"]');
    await ui.attach(fileOf('yerel-c.pdf', bytes('C-local', [])));
    await listed('yerel-c.pdf');
    expect(orders).toEqual([]); // nothing is saved before the edits are complete, however long they took (P17.27)
    await autosaveNow();
    await note('failed');
    // One save, whose provider order (B, A, C) is not the list's (A, B, C).
    expect(orders).toEqual([['fatura.pdf'], ['fatura.pdf', 'yerel-a.pdf'], ['fatura.pdf', 'yerel-a.pdf', 'yerel-c.pdf']]);

    if (change) await ui.click(change);
    else await ui.type('#composer-to', 'can@partner.com');
    await autosaveNow();
    await note('saved');
    const want = expected.map((name) => ({ name, text: files[name] }));
    expect(held).toEqual(want);
    // Only the lost upload was replayed.
    expect(uploads).toEqual(['yerel-a.pdf', 'yerel-c.pdf', 'yerel-c.pdf', 'yerel-c.pdf']);

    // The save after it names the parts at their new places.
    await ui.type('#composer-to', 'ali@example.com');
    await autosaveNow();
    for (let i = 0; i < 100 && orders.length < 5; i++) await settle();
    expect(orders).toHaveLength(5);
    expect(held).toEqual(want);
    expect(uploads).toHaveLength(4);
    await ui.unmount();
  });

  it('a file over the limit is refused and says so', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '' });
    const huge = fileOf('video.mp4', new Uint8Array(1), 'video/mp4');
    Object.defineProperty(huge, 'size', { value: MAX_ATTACHMENT_BYTES + 1 });
    await ui.attach(huge);
    expect(ui.el.querySelectorAll('[data-attachment]')).toHaveLength(0);
    expect(ui.el.querySelector('[role="alert"]')?.textContent).toBe('Bu ileti çok büyük.');
    await ui.unmount();
  });

  it('counts attachments against the mailbox limit: over it, Send is blocked', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', messageLimitBytes: 20_000 });
    await ui.type('#composer-to', 'can@partner.com');
    expect(ui.el.querySelector<HTMLButtonElement>('button[data-action="send"]')?.disabled).toBe(false);
    await ui.attach(fileOf('buyuk.bin', new Uint8Array(30_000), 'application/octet-stream'));
    expect(ui.el.querySelector('[data-size="over"]')).not.toBeNull();
    expect(ui.el.querySelector<HTMLButtonElement>('button[data-action="send"]')?.disabled).toBe(true);
    await ui.unmount();
  });

  it("a forward keeps the original's attachments the user chooses", async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', reply: { mode: 'forward', original } });
    const boxes = [...ui.el.querySelectorAll<HTMLInputElement>('input[data-original-part]')];
    expect(boxes.map((b) => [b.dataset.originalPart, b.checked])).toEqual([['2', true], ['3', true]]);
    await ui.type('#composer-to', 'ali@example.com');
    await ui.click('input[data-original-part="3"]');
    await ui.click('.composer-actions button[type="button"]');
    const saved = await store.getDraft(D1);
    expect(saved?.originalMessageId).toBe(ORIGINAL);
    expect(saved?.attachments).toEqual([{ key: 'original-2', name: 'fatura.pdf', type: 'application/pdf', size: 1200, original: '2' }]);
    await ui.unmount();
  });

  it('a reply does not carry the original attachments', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), accountId: 'acc-1', own: [ME], signature: '', reply: { mode: 'reply', original } });
    expect(ui.el.querySelectorAll('input[data-original-part]')).toHaveLength(0);
    await ui.click('.composer-actions button[type="button"]');
    expect((await store.getDraft(D1))?.attachments).toBeUndefined();
    await ui.unmount();
  });
});
