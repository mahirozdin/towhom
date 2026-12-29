// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.06 — the user always knows what became of a send, and never loses the text of one that was not sent
// (docs/development/live-mvp/p21-wiring.md, docs/product/ux.md "What becomes of a send", docs/architecture/sync.md "Send
// state chain"). The real <App/> against a fake server whose send states the test sets; expected values from the spec.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailRuntimeStore } from '../src/app/mailRuntimes';
import type { CreateDraftRequest, SendDraftRequest, SendState } from '../src/generated/api';
import type { LocalDraft } from '../src/store/drafts';
import en from '../src/i18n/locales/en.json';
import tr from '../src/i18n/locales/tr.json';
import { ACC, ACC2, cleanUpApps, connectivity, mailbox, openApp, signedIn, unmount, type Mail, type MountedApp, type Net, type Seen } from './app-support';
import { folder } from './store-support';

cleanUpApps();

const TIMEOUT = 60_000;
const mail = (id: string, minute: number): Mail => ({
  id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['f-inbox'], seen: true,
  from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${id}`, snippet: 'Merhaba',
});
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const refused = (status: number, code: string, retryable = false) =>
  new Response(JSON.stringify({ error: { code, message: code, retryable, request_id: 'req_1' } }), { status });

/** The backend's drafts and sends: one operation per Idempotency-Key, whose state the test sets. */
class SendServer {
  readonly drafts = new Map<string, { revision: number; held: boolean; body: CreateDraftRequest }>();
  readonly ops = new Map<string, { key: string; draftId: string; sendAt?: string; state: SendState; code?: string }>();
  /** Answers the next send request instead (nothing is recorded). */
  refuse: (() => Response) | null = null;

  constructor(net: Net) {
    const id = (s: Seen) => s.path.split('?')[0]?.split('/')[3] ?? '';
    const view = (draftId: string) => ({
      draft_id: draftId, account_id: ACC, revision: this.drafts.get(draftId)?.revision, held: this.drafts.get(draftId)?.held,
    });
    const operation = (opId: string) => {
      const o = this.ops.get(opId);
      if (!o) return refused(404, 'not_found');
      return {
        operation_id: opId, status: 'accepted', provider_confirmed: false, revision: 1, request_id: 'r', send_state: o.state,
        ...(o.code ? { result_code: o.code } : {}), ...(o.sendAt ? { send_at: o.sendAt } : {}),
      };
    };
    (net.routes ??= []).push(
      { method: 'POST', path: '/v1/drafts', answer: (s) => {
        const body = s.body as CreateDraftRequest;
        if (this.drafts.has(body.draft_id)) return refused(409, 'conflict');
        this.drafts.set(body.draft_id, { revision: 1, held: false, body });
        return view(body.draft_id);
      } },
      { method: 'GET', path: /^\/v1\/drafts\/[^/]+$/, answer: (s) => (this.drafts.has(id(s)) ? view(id(s)) : refused(404, 'not_found')) },
      { method: 'PATCH', path: /^\/v1\/drafts\/[^/]+$/, answer: (s) => {
        const d = this.drafts.get(id(s));
        if (!d || d.held || (s.body as { base_revision: number }).base_revision !== d.revision) return refused(409, 'conflict');
        d.revision += 1;
        return view(id(s));
      } },
      { method: 'POST', path: /^\/v1\/drafts\/[^/]+\/attachments/, answer: (s) => {
        const d = this.drafts.get(id(s));
        if (!d) return refused(404, 'not_found');
        d.revision += 1;
        return { ...view(id(s)), attachments: [{ part_id: '2', filename: 'rapor.pdf', content_type: 'application/pdf', size: 3, inline: false }] };
      } },
      { method: 'POST', path: /^\/v1\/drafts\/[^/]+\/send$/, answer: (s) => {
        if (this.refuse) return this.refuse();
        const key = s.headers.get('Idempotency-Key') ?? '';
        const known = [...this.ops].find(([, o]) => o.key === key);
        if (known) return operation(known[0]);
        const sendAt = (s.body as SendDraftRequest).send_at;
        const opId = `op-${this.ops.size + 1}`;
        this.ops.set(opId, { key, draftId: id(s), state: sendAt ? 'scheduled' : 'pending_undo', ...(sendAt ? { sendAt } : {}) });
        const d = this.drafts.get(id(s));
        if (d) d.held = true;
        return operation(opId);
      } },
      { method: 'GET', path: /^\/v1\/operations\/op-\d+$/, answer: (s) => operation(id(s)) },
      { method: 'POST', path: /^\/v1\/operations\/op-\d+\/cancel$/, answer: (s) => {
        this.becomes('cancelled', undefined, id(s));
        return operation(id(s));
      } },
      { method: 'GET', path: '/v1/sends/scheduled', answer: () => ({
        sends: [...this.ops].filter(([, o]) => o.sendAt).map(([opId, o]) => ({
          operation_id: opId, account_id: ACC, draft_id: o.draftId, send_at: o.sendAt, send_state: o.state,
          ...(o.code ? { result_code: o.code } : {}), can_cancel: o.state === 'scheduled',
        })),
      }) },
    );
  }

  becomes(state: SendState, code?: string, opId = [...this.ops.keys()].at(-1) ?? '') {
    const o = this.ops.get(opId);
    if (!o) throw new Error(`no operation ${opId}`);
    this.ops.set(opId, { key: o.key, draftId: o.draftId, ...(o.sendAt ? { sendAt: o.sendAt } : {}), state, ...(code ? { code } : {}) });
    const d = this.drafts.get(o.draftId);
    if (d && (state === 'permanent' || state === 'cancelled')) d.held = false;
  }
}

function hands(app: MountedApp, server: SendServer) {
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    for (let i = 0; i < 4 && has(selector) !== there; i++) await app.until(() => has(selector) === there);
    // What there was instead: this test failed once in a full run and in none of 80 repeats (P23.22).
    const states = [...app.el.querySelectorAll('.outgoing [data-send]')].map((x) => x.getAttribute('data-send'));
    const stored = has(selector) === there ? [] : (await drafts()).map((d) => `${d.status}${d.waiting ? ', waiting' : ''}`);
    expect(has(selector), `${selector}; shown: ${states.join(', ') || 'nothing'}; stored: ${stored.join('; ') || 'nothing'}`).toBe(there);
  };
  const tap = async (selector: string) => {
    await shown(selector);
    await app.press(selector);
  };
  const text = (selector: string) => app.el.querySelector(selector)?.textContent ?? '';
  const value = (selector: string) => app.el.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)?.value;
  const sends = () => app.seen.filter((s) => s.method === 'POST' && s.path.endsWith('/send'));
  const drafts = () => app.store.call('listDrafts') as Promise<LocalDraft[]>;
  const run = async () => {
    await act(async () => app.c.online());
    await app.settle();
  };
  const wait = (ms: number) => act(() => new Promise((res) => setTimeout(res, ms)));
  const attach = () => act(async () => {
    const input = app.el.querySelector<HTMLInputElement>('#composer-attach');
    Object.defineProperty(input, 'files', { value: [new File(['abc'], 'rapor.pdf', { type: 'application/pdf' })], configurable: true });
    input?.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const write = async (body: string, subject = 'Çğış 東京') => {
    await tap('[data-action="compose"]');
    await app.type('#composer-to', 'can@acme.com.tr');
    await app.type('#composer-subject', subject);
    await app.type('#composer-body', body);
    await app.settle();
  };
  const press = async () => {
    await tap('.composer button[type="submit"]');
    await app.until(() => has('[data-action="confirm-send"]') || !has('.composer'));
    if (has('[data-action="confirm-send"]')) await app.press('[data-action="confirm-send"]');
  };
  /** Writes a message, sends it, and waits until its undo delay is over and the backend has it. */
  const send = async (body: string) => {
    await write(body);
    await press();
    await shown('.outgoing [data-send="held"]');
    const before = sends().length;
    await app.until(() => sends().length > before);
    for (let i = 0; i < 4 && sends().length === before; i++) await app.until(() => sends().length > before);
    await app.settle();
  };
  /** From the line in the outgoing card to the list "Not sent". */
  const notSent = async (selector: string) => {
    await tap('.outgoing [data-action="show-unsent"]');
    await shown('.workspace[data-selection="library:unsent"]');
    await shown(selector);
  };
  return Object.assign(app, { server, has, shown, notSent, tap, text, value, sends, drafts, run, wait, attach, write, pressSend: press, send });
}

async function start(more: Partial<Net> = {}) {
  const net: Net = { online: true, ...more };
  mailbox(net, ACC, {
    folders: [folder('f-inbox', 'INBOX', 'inbox'), folder('f-drafts', 'Taslaklar', 'drafts')], mails: [mail('m-a', 30), mail('m-b', 20)],
  });
  const server = new SendServer(net);
  const app = hands(await openApp(net), server);
  await app.tap('.tree-item[data-view="all"]');
  await app.shown(row('m-a'));
  await app.store.call('setSetting' as never, 'compose.undoSendSeconds' as never, 5 as never);
  return app;
}
type Started = Awaited<ReturnType<typeof start>>;

/** Mounts the app again on the same device (a reload). */
async function again(app: Started & { store: MailRuntimeStore }): Promise<Started> {
  await unmount();
  const c = connectivity();
  const b = await signedIn(app.store, app.seen, app.net, c);
  await b.until(() => b.el.querySelector('[data-screen="mail"] .workspace') !== null);
  return hands(Object.assign(b, { store: app.store, seen: app.seen, net: app.net, c, tree: () => [] }) as MountedApp, app.server);
}

/** In the list "Not sent"; the outgoing card has one line that leads there (P22.03). */
const FAILED = '.entry-list [data-send="failed"]';
const UNKNOWN = '.entry-list [data-send="unknown"]';

beforeEach(() => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => vi.restoreAllMocks());

describe('after Send (P21.06)', () => {
  it('the composer closes, the countdown stays in every section, and Undo brings the text back with nothing sent', async () => {
    const app = await start();
    await app.write('Yanlış kişiye');
    await app.pressSend();
    await app.shown('.composer', false);
    await app.shown('.outgoing [data-send="held"]');
    expect(app.text('.outgoing [data-part="countdown"]')).toMatch(/^[1-5] s left to undo\.$/);
    expect(app.text('.outgoing')).toContain('Keep this tab open');
    await app.openSettings();
    await app.shown('.outgoing [data-send="held"]');
    await app.tap('.outgoing [data-action="undo-send"]');
    await app.shown('.composer');
    expect([app.el.querySelector('[data-field="to"]')?.getAttribute('data-value'), app.value('#composer-subject'), app.value('#composer-body')])
      .toEqual(['can@acme.com.tr', 'Çğış 東京', 'Yanlış kişiye']);
    expect(document.activeElement?.id).toBe('composer-to');
    await app.wait(6000);
    expect(app.sends()).toHaveLength(0);
    expect(app.has('.outgoing')).toBe(false);
  }, TIMEOUT);

  it('leaves once when the delay is over, long before the next run, and says Sent once the provider accepted it', async () => {
    const app = await start();
    const at = Date.now();
    await app.send('Gidiyor');
    expect(Date.now() - at).toBeLessThan(20_000);
    expect(app.sends()).toHaveLength(1);
    await app.shown('.outgoing [data-send="sending"]');
    expect(app.has('.outgoing [data-part="keep-open"]')).toBe(false);
    expect(await app.drafts()).toMatchObject([{ status: 'sending', operationId: 'op-1', body: 'Gidiyor' }]);
    app.server.becomes('accepted');
    await app.run();
    await app.shown('.outgoing [data-send="sent"]');
    expect(app.text('.outgoing [data-send="sent"]')).toContain('Sent. Your provider accepted the message.');
    expect(await app.drafts()).toEqual([]);
    expect(app.sends()).toHaveLength(1);
  }, TIMEOUT);

  it('a refusal by the provider is told with its reason; Edit is a new message with the same text and files', async () => {
    const app = await start();
    await app.write('Rapor ekte');
    await app.attach();
    await app.shown('.composer-attachments-files');
    await app.pressSend();
    for (let i = 0; i < 4 && app.sends().length === 0; i++) await app.until(() => app.sends().length > 0);
    app.server.becomes('permanent', 'permission_denied');
    await app.run();
    await app.notSent(FAILED);
    expect(app.text(`${FAILED} .outgoing-state`)).toBe('Not sent. You may not send from this mailbox.');
    const [old] = await app.drafts();
    await app.tap(`${FAILED} [data-action="edit-send"]`);
    await app.shown('.composer');
    expect([app.el.querySelector('[data-field="to"]')?.getAttribute('data-value'), app.value('#composer-subject'), app.value('#composer-body')])
      .toEqual(['can@acme.com.tr', 'Çğış 東京', 'Rapor ekte']);
    expect(app.text('.composer-attachments-files')).toContain('rapor.pdf');
    // the composer says why the message is back (P22.05)
    expect(app.text('.composer [data-part="failure"] [role="alert"]')).toBe('Not sent. You may not send from this mailbox.');
    await app.pressSend();
    for (let i = 0; i < 4 && app.sends().length < 2; i++) await app.until(() => app.sends().length > 1);
    const [first, second] = app.sends();
    expect(second?.headers.get('Idempotency-Key')).not.toBe(first?.headers.get('Idempotency-Key'));
    expect(second?.path).not.toBe(first?.path);
    expect(second?.path).not.toContain(old?.draftId);
    // the file went up again, for the new draft
    expect(app.seen.filter((s) => s.path.includes('/attachments')).map((s) => s.path.split('/')[3])).toEqual([old?.draftId, second?.path.split('/')[3]]);
  }, TIMEOUT);

  it('an uncertain send says so and is never sent again by itself; its Sent copy settles it', async () => {
    const app = await start();
    await app.send('Belki gitti');
    app.server.becomes('unknown_outcome', 'ambiguous_submission');
    await app.run();
    await app.notSent(UNKNOWN);
    expect(app.text(`${UNKNOWN} .outgoing-state`)).toBe('This message may have been sent. Check Sent before sending it again.');
    for (let i = 0; i < 3; i++) await app.run();
    expect(app.sends()).toHaveLength(1);
    app.server.becomes('sent_reconciled');
    await app.run();
    await app.shown(UNKNOWN, false);
    expect(await app.drafts()).toEqual([]);
  }, TIMEOUT);

  it('a refused request is a failed send and is not repeated', async () => {
    const app = await start();
    app.server.refuse = () => refused(400, 'bad_request');
    await app.send('Reddedilecek');
    await app.notSent(FAILED);
    await app.run();
    await app.run();
    expect(app.sends()).toHaveLength(1);
    expect(app.text(`${FAILED} .outgoing-state`)).toBe('Not sent. The server or your provider refused the message.');
  }, TIMEOUT);

  it('a refusal after a lost answer does not claim that nothing was sent', async () => {
    const app = await start();
    app.server.refuse = () => refused(503, 'provider_unavailable', true);
    await app.send('Cevabı kayıp');
    await app.shown('.outgoing [data-send="provider"]');
    app.server.refuse = () => refused(403, 'scope_required');
    await app.run();
    await app.notSent(UNKNOWN);
    const asked = app.sends().length;
    await app.run();
    await app.run();
    expect(app.sends()).toHaveLength(asked);
    await app.tap(`${UNKNOWN} [data-action="edit-send"]`);
    await app.shown('.composer [data-part="failure"][data-send="unknown"]');
    expect(app.text('.composer [data-part="failure"]')).toBe('This message may have been sent. Check Sent before sending it again.');
  }, TIMEOUT);

  it('offline it waits, and Undo still works; back online it leaves exactly once', async () => {
    const app = await start();
    app.net.online = false;
    await app.write('Çevrimdışı');
    await app.pressSend();
    await app.shown('.outgoing [data-send="waiting"]');
    expect(app.text('.outgoing [data-send="waiting"]')).toContain('Waiting for the connection');
    expect(app.has('.outgoing [data-part="keep-open"]')).toBe(true);
    expect(app.has('.outgoing [data-action="undo-send"]')).toBe(true);
    app.net.online = true;
    await app.run();
    await app.run();
    expect(app.sends()).toHaveLength(1);
    await app.shown('.outgoing [data-send="sending"]');
  }, TIMEOUT);

  it('while the provider is away the outgoing message and the foot name it, before the server knows it too (P23.06)', async () => {
    const app = await start();
    app.server.refuse = () => refused(503, 'provider_unavailable', true);
    await app.send('Kesintide');
    await app.shown('.outgoing [data-send="provider"]');
    expect(app.text('.outgoing .outgoing-state')).toBe('Your mail provider cannot be reached. The message is sent once when it answers again.');
    await app.shown('[data-sync-foot][data-level="provider_outage"]');
    expect(app.text('[data-sync-foot]')).toBe('A mail provider is having problems');
    app.server.refuse = null;
    await app.run();
    await app.shown('.outgoing [data-send="sending"]');
    await app.shown('[data-sync-foot][data-level="ok"]');
  }, TIMEOUT);

  it('a message that the server took waits for the provider while its mailbox is degraded (P23.06)', async () => {
    const app = await start();
    const feed = app.net.feeds?.get(ACC);
    if (!feed) throw new Error('no feed');
    await app.send('Sunucuda bekler');
    await app.shown('.outgoing [data-send="sending"]');
    feed.account = { ...feed.account, connection_state: 'degraded', revision: feed.account.revision + 1 };
    feed.emit('account.updated', ACC, feed.account.revision, [{ key: 'connection_state', type: 'code', value: 'degraded' }]);
    await app.run();
    await app.shown('.outgoing [data-send="provider"]');
    expect(app.has('.outgoing [data-action="undo-send"]')).toBe(false); // the server has it
    // without a connection of this device that is what it waits for
    app.net.online = false;
    await app.write('Çevrimdışı');
    await app.pressSend();
    await app.shown('.outgoing [data-send="waiting"]');
  }, TIMEOUT);

  it('a message that the server keeps because the mailbox needs a new sign-in says so, until it has one (P22.34)', async () => {
    const app = await start();
    const feed = app.net.feeds?.get(ACC);
    const state = (connection_state: 'auth_required' | 'connected') => {
      if (!feed) throw new Error('no feed');
      feed.account = { ...feed.account, connection_state, revision: feed.account.revision + 1 };
      feed.emit('account.updated', ACC, feed.account.revision, [{ key: 'connection_state', type: 'code', value: connection_state }]);
    };
    await app.send('Oturum bekler');
    await app.shown('.outgoing [data-send="sending"]');
    state('auth_required');
    await app.run();
    await app.shown('.outgoing [data-send="signIn"]');
    expect(app.text('.outgoing .outgoing-state')).toBe('Waits until you sign in to this mailbox again.');
    expect(app.has('.outgoing [data-action="undo-send"]')).toBe(false); // the server has it
    state('connected');
    await app.run();
    await app.shown('.outgoing [data-send="sending"]');
  }, TIMEOUT);

  it('a failed send is still there with its text after a reload; Dismiss asks before it goes', async () => {
    const app = await start();
    app.server.refuse = () => refused(400, 'bad_request');
    await app.send('Kaybolmasın');
    await app.notSent(FAILED);
    const next = await again(app);
    await next.notSent(FAILED);
    expect(await next.drafts()).toMatchObject([{ status: 'failed', body: 'Kaybolmasın' }]);
    await next.tap(`${FAILED} [data-action="dismiss-send"]`);
    await next.shown('.entry-list [role="alertdialog"]');
    expect((document.activeElement as HTMLElement).dataset.action).toBe('dismiss-send-cancel');
    await next.press('[data-action="dismiss-send-cancel"]');
    expect(await next.drafts()).toHaveLength(1);
    await next.tap(`${FAILED} [data-action="dismiss-send"]`);
    await next.tap('[data-action="dismiss-send-confirm"]');
    await next.shown(FAILED, false);
    expect(await next.drafts()).toEqual([]);
    expect(document.activeElement).not.toBe(document.body);
  }, TIMEOUT);

  it('no text about a send claims delivery', () => {
    const said = (l: Record<string, string>) => Object.entries(l).filter(([k]) => k.startsWith('mail.outgoing.')).map(([, v]) => v).join('\n');
    expect(said(en)).not.toMatch(/deliver/i);
    expect(said(tr)).not.toMatch(/teslim/i);
    expect(said(en)).toContain('Sent.');
  });

  it('signing out with a failed send asks first; Cancel keeps it', async () => {
    const app = await start();
    app.server.refuse = () => refused(400, 'bad_request');
    await app.send('Çıkmadan önce');
    await app.notSent(FAILED);
    await app.signOut();
    await app.shown('[data-question="sign-out"] [data-unsent="sends"]');
    await app.press('[data-action="sign-out-cancel"]');
    expect(await app.drafts()).toMatchObject([{ status: 'failed' }]);
    await app.manageAccount(ACC);
    await app.tap(`[data-account-id="${ACC}"] [data-action="mailbox-disconnect"]`);
    await app.shown('[role="alertdialog"] [data-unsent="sends"]');
  }, TIMEOUT);

  it('by keyboard: Undo can be reached, no second is announced, and the focus goes to the list', async () => {
    const app = await start();
    await app.write('Klavye');
    app.el.querySelector<HTMLElement>('.composer button[type="submit"]')?.focus();
    await act(async () => (document.activeElement as HTMLElement).click());
    await app.until(() => app.has('[data-action="confirm-send"]') || !app.has('.composer'));
    if (app.has('[data-action="confirm-send"]')) {
      app.el.querySelector<HTMLElement>('[data-action="confirm-send"]')?.focus();
      await act(async () => (document.activeElement as HTMLElement).click());
    }
    await app.shown('.composer', false);
    expect(app.el.querySelector('.mail-list')?.contains(document.activeElement)).toBe(true);
    await app.shown('.outgoing [data-part="countdown"]');
    const undo = app.el.querySelector<HTMLButtonElement>('.outgoing [data-action="undo-send"]');
    expect([undo?.tagName, undo?.textContent, undo?.tabIndex]).toEqual(['BUTTON', 'Undo', 0]);
    expect(app.el.querySelector('[data-part="countdown"]')?.closest('[role="status"], [role="alert"], [aria-live]')).toBeNull();
    undo?.focus();
    await app.shown('.outgoing [data-action="undo-send"]', false);
    expect(document.activeElement).not.toBe(document.body);
  }, TIMEOUT);
});

describe('a send scheduled for later (P21.06)', () => {
  const schedule = async (body: string) => {
    const app = await start();
    await app.write(body);
    await app.tap('[data-action="schedule-open"]');
    await app.tap('[data-send-time="tomorrow"]');
    await app.pressSend();
    for (let i = 0; i < 4 && app.sends().length === 0; i++) await app.until(() => app.sends().length > 0);
    await app.settle();
    await app.tap('[data-library="scheduled"]');
    await app.shown('.reminder-item[data-operation-id="op-1"]');
    return app;
  };

  it('closes the composer; the notice says when it goes and leads to the list Scheduled, also from Settings (P22.15)', async () => {
    const app = await start();
    await app.write('Yarın gitsin');
    await app.tap('[data-action="schedule-open"]');
    await app.tap('[data-send-time="tomorrow"]');
    const at = new Date(app.el.querySelector('[data-send-at]')?.getAttribute('data-send-at') ?? '');
    await app.pressSend();
    await app.shown('.composer', false);
    expect(app.text('.mail-notice[data-notice="scheduled"] [role="status"]'))
      .toBe(`Scheduled for ${new Intl.DateTimeFormat('en', { dateStyle: 'full', timeStyle: 'short' }).format(at)}.`);
    await app.openSettings();
    await app.tap('.mail-notice [data-action="show-scheduled"]');
    await app.shown('.workspace[data-selection="library:scheduled"]');
    await app.shown('.reminder-item');
    expect(app.has('.mail-notice')).toBe(false);
    await app.until(() => document.activeElement?.id === 'workspace-list-title');
    expect(document.activeElement?.id).toBe('workspace-list-title');
  }, TIMEOUT);

  it('is only in the list Scheduled; cancelled there it is an editable draft', async () => {
    const app = await schedule('Yarın gitsin');
    expect(app.has('.outgoing')).toBe(false);
    expect(app.seen.some((s) => s.path === '/v1/operations/op-1')).toBe(false);
    await app.tap('.reminder-item[data-operation-id="op-1"] [data-action="cancel-send"]');
    await app.tap('[data-section="views"] [data-library="drafts"]');
    await app.shown('.draft-row');
    expect(app.has('.outgoing')).toBe(false);
    await app.tap('.draft-row');
    await app.shown('.composer[data-composer="editing"]');
    expect(app.value('#composer-body')).toBe('Yarın gitsin');
  }, TIMEOUT);

  it('cancelled by the server it is a failed send with the reason', async () => {
    const app = await schedule('Parola değişti');
    app.server.becomes('cancelled', 'credentials_revoked');
    // the list is read again whenever the mail area is shown
    await app.openSettings();
    await app.backToMail();
    await app.notSent(FAILED);
    expect(app.text(`${FAILED} .outgoing-state`)).toContain('refused the sign-in');
  }, TIMEOUT);
});

describe('the message limit of the mailbox (P21.06c)', () => {
  const pick = (app: Started, bytes: number) => act(async () => {
    const input = app.el.querySelector<HTMLInputElement>('#composer-attach');
    Object.defineProperty(input, 'files', { value: [new File([new Uint8Array(bytes)], 'büyük.bin')], configurable: true });
    input?.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const send = '.composer button[type="submit"]';

  it('is known before Send: over it the size and the limit are shown and nothing can be sent', async () => {
    // 60 000 bytes are about 82 000 encoded
    const app = await start({ limits: { [ACC]: 80_000 } });
    await app.write('Büyük ek');
    expect(app.has(`${send}:disabled`)).toBe(false);
    await pick(app, 60_000);
    await app.shown('[data-size="over"]');
    expect(app.text('[data-size="over"]')).toBe('This message is 0.1 MB, over the 0.1 MB limit for this mailbox. Remove something to send it.');
    expect(app.has(`${send}:disabled`)).toBe(true);
    await app.press(send);
    await app.settle();
    expect(app.sends()).toHaveLength(0);
    expect((await app.drafts()).every((d) => d.status === 'draft')).toBe(true);
    await app.tap('[data-action="remove-attachment"]');
    await app.shown(`${send}:not(:disabled)`);
  }, TIMEOUT);

  it('is the one of the mailbox the message leaves from', async () => {
    const app = await start({ accounts: [ACC, ACC2], limits: { [ACC]: 80_000 } });
    const from = async (id: string) => {
      await act(async () => {
        const select = app.el.querySelector<HTMLSelectElement>('#workspace-account-filter');
        if (!select) throw new Error('no account filter');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, id);
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await app.write('Hangi kutudan');
      await pick(app, 60_000);
      await app.shown('.composer-attachments-files');
      await app.settle();
    };
    await app.shown('#workspace-account-filter');
    await from(ACC2);
    expect(app.has('[data-size]')).toBe(false);
    expect(app.has(`${send}:disabled`)).toBe(false);
    await from(ACC);
    await app.shown('[data-size="over"]');
  }, TIMEOUT);

  it('a message the server refuses for its size is a failed send with that reason', async () => {
    const app = await start();
    app.server.refuse = () => refused(413, 'too_large');
    await app.send('Sınır bilinmiyordu');
    await app.notSent(FAILED);
    expect(app.text(`${FAILED} .outgoing-state`)).toBe('Not sent. The message is too large for this mailbox.');
    await app.run();
    expect(app.sends()).toHaveLength(1);
  }, TIMEOUT);
});

describe('a draft that was changed elsewhere (P21.06)', () => {
  it('is sent as this device shows it, and the other version is not written over', async () => {
    const app = await start();
    await app.write('Benim metnim');
    await app.shown('[data-autosave="saved"]');
    const [id, copy] = [...app.server.drafts][0] ?? [];
    if (!copy) throw new Error('no provider draft');
    copy.revision = 7;
    await app.type('#composer-body', 'Benim yeni metnim');
    await app.shown('[data-autosave="conflict"]');
    await app.pressSend();
    for (let i = 0; i < 4 && app.sends().length === 0; i++) await app.until(() => app.sends().length > 0);
    expect(app.sends()[0]?.path).not.toContain(id);
    expect(copy.revision).toBe(7);
    expect([...app.server.drafts.values()].at(-1)?.body.content.body_text).toBe('Benim yeni metnim');
  }, TIMEOUT);
});
