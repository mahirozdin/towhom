// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.12b — recipient suggestions in the shipped app (docs/development/live-mvp/p21-wiring.md, docs/product/ux.md UX-04).
// The real <App/> over mail of the past; expected values from the spec:
//   * the part after the last comma or semicolon is looked up among the people of this device's mail, by the start of a
//     name or address, Turkish letters folded; at most 8 rows, people the user has written to first, then the latest;
//   * ArrowDown + Enter (or Tab, or a click) inserts "address, " and the focus stays; Escape closes; nothing is inserted
//     by itself; To, Cc and Bcc alike;
//   * no request leaves the client for it.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailStoreCaller } from '../src/store/mailbox';
import { ACC, cleanUpApps, mailbox, openApp, type Mail, type Net, type SignInOptions } from './app-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => vi.restoreAllMocks());

const TIMEOUT = 30_000;
const at = (day: number) => `2026-12-${String(day).padStart(2, '0')}T09:00:00Z`;
const from = (id: string, day: number, name: string, address: string): Mail => ({ id, receivedAt: at(day), folders: ['in'], seen: true, from: { name, address }, subject: id });
const MAILS = [
  from('m-1', 20, 'Ayşe Yılmaz', 'ayse@example.com'),
  from('m-2', 21, 'Aydın Bülten', 'haber@bulten.example'),
  from('m-3', 22, 'Işık Demir', 'isik@acme.com.tr'),
  ...Array.from({ length: 12 }, (_, i) => from(`n-${i}`, 1 + i, `Zeynep ${i}`, `z${i}@example.net`)),
];

async function composer(o: SignInOptions = {}) {
  const net: Net = { online: true };
  mailbox(net, ACC, { folders: [folder('in', 'INBOX', 'inbox'), folder('sent', 'Sent', 'sent')], mails: MAILS });
  const app = await openApp(net, o);
  await app.until(() => app.el.querySelectorAll('.inbox-row').length > 0);
  // the user wrote to Ayşe once, long before the newsletter came
  const call = (app.store as unknown as MailStoreCaller).call.bind(app.store) as (m: string, ...a: unknown[]) => Promise<unknown>;
  await call('upsertMessages', ACC, [{
    message_id: 's-1', thread_id: 't-s', received_at: at(2), flags: { seen: true, flagged: false, answered: false, draft: false }, size: 1, revision: 1, folder_ids: ['sent'],
  }]);
  await call('putEnvelope', 's-1', { sender: 'me@example.org', subject: 'Yanıt', snippet: '' }, [
    { role: 'from', address: 'me@example.org' }, { role: 'to', address: 'Ayşe Yılmaz <ayse@example.com>' },
  ]);
  await app.settle();
  await app.press('[data-action="compose"]');
  const field = (id: string) => app.el.querySelector<HTMLInputElement>(`#composer-${id}`) as HTMLInputElement;
  const options = (id = 'to') => {
    const list = app.el.querySelector(`#${field(id).getAttribute('aria-controls')}`);
    return [...(list?.querySelectorAll('[role="option"]') ?? [])];
  };
  const type = async (value: string, id = 'to') => {
    await act(async () => field(id).focus());
    await app.type(`#composer-${id}`, value);
    await app.settle();
  };
  const key = async (k: string, id = 'to') => {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    await act(async () => void field(id).dispatchEvent(e));
    return e;
  };
  /** The chips of a row. */
  const recipients = (id = 'to') => [...app.el.querySelectorAll(`[data-field="${id}"] .chip-name`)].map((x) => x.getAttribute('title')?.replace(/^.*<(.+)>$/, '$1'));
  const addresses = (id = 'to') => options(id).map((o) => o.getAttribute('data-address'));
  return { ...app, field, options, addresses, recipients, type, key };
}

describe('recipient suggestions (P21.12b)', () => {
  it('two letters and the keyboard reach a past correspondent; the next recipient is looked up alone', async () => {
    const c = await composer();
    const before = c.seen.length;
    await c.type('ay');
    // written to first, although the other one is more recent
    expect(c.addresses()).toEqual(['ayse@example.com', 'haber@bulten.example']);
    expect(c.options()[0]?.textContent).toContain('Ayşe Yılmaz');
    expect(c.field('to').getAttribute('role')).toBe('combobox');
    expect(c.field('to').getAttribute('aria-expanded')).toBe('true');
    expect(c.field('to').value).toBe('ay');
    expect((await c.key('ArrowDown')).defaultPrevented).toBe(true);
    expect(c.field('to').getAttribute('aria-activedescendant')).toBe(c.options()[0]?.id);
    expect(c.options().map((o) => o.getAttribute('aria-selected'))).toEqual(['true', 'false']);
    expect((await c.key('Enter')).defaultPrevented).toBe(true);
    await c.settle();
    expect(c.recipients()).toEqual(['ayse@example.com']);
    expect(document.activeElement).toBe(c.field('to'));
    expect(c.options()).toEqual([]);
    await c.type('isi'); // the one before is a chip (P22.05)
    expect(c.addresses()).toEqual(['isik@acme.com.tr']);
    await c.key('ArrowDown');
    expect((await c.key('Tab')).defaultPrevented).toBe(true);
    await c.settle();
    expect(c.recipients()).toEqual(['ayse@example.com', 'isik@acme.com.tr']);
    // only the draft that is saved carries an address out
    const others = c.seen.slice(before).filter((r) => !r.path.startsWith('/v1/drafts'));
    expect(others.filter((r) => /ayse@|isik@|contact|recipient/.test(`${r.path} ${JSON.stringify(r.body)}`))).toEqual([]);
  }, TIMEOUT);

  it.each(['AYŞE', 'ayşe', 'Ayse y', 'ayse@ex', 'AYŞE YIL'])('%s finds Ayşe', async (typed) => {
    const c = await composer();
    await c.type(typed);
    expect(c.addresses()).toEqual(['ayse@example.com']);
  }, TIMEOUT);

  it('finds by domain and with the Turkish dotted and dotless i; not by a common ending or the middle of a word', async () => {
    const c = await composer();
    for (const [typed, found] of [
      ['acme', ['isik@acme.com.tr']], ['IŞIK', ['isik@acme.com.tr']], ['işık', ['isik@acme.com.tr']], ['com', []], ['yse', []], ['%', []], ['', []], ['   ', []], ['ayse@example.com;', []],
    ] as const) {
      await c.type(typed);
      expect(c.addresses(), typed).toEqual(found);
      expect(c.field('to').getAttribute('aria-expanded'), typed).toBe(String(found.length > 0));
    }
  }, TIMEOUT);

  it('shows at most eight, the latest first, and none that is already in the field', async () => {
    const c = await composer();
    await c.type('z11@example.net; zey');
    expect(c.addresses()).toEqual([10, 9, 8, 7, 6, 5, 4, 3].map((i) => `z${i}@example.net`));
    await c.key('ArrowUp');
    expect(c.options().at(-1)?.getAttribute('aria-selected')).toBe('true');
    await c.key('Enter');
    await c.settle();
    expect(c.recipients()).toEqual(['z11@example.net', 'z3@example.net']);
  }, TIMEOUT);

  it('inserts nothing without a key or a click: Tab goes on, Escape and leaving the field close', async () => {
    const c = await composer();
    await c.type('ay');
    expect((await c.key('Tab')).defaultPrevented).toBe(false);
    expect(c.field('to').value).toBe('ay');
    await c.key('Escape');
    expect(c.options()).toEqual([]);
    expect(c.field('to').value).toBe('ay');
    await c.type('ayş');
    expect(c.options()).toHaveLength(1);
    await act(async () => c.el.querySelector<HTMLElement>('#composer-subject')?.focus());
    expect(c.options()).toEqual([]);
  }, TIMEOUT);

  it('Cc and Bcc have it too, and a click inserts', async () => {
    const c = await composer();
    await c.press('[data-action="show-cc"]');
    await c.press('[data-action="show-bcc"]');
    for (const id of ['cc', 'bcc']) {
      await c.type('ayş', id);
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      await act(async () => {
        c.options(id)[0]?.dispatchEvent(down);
        c.options(id)[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await c.settle();
      expect(down.defaultPrevented).toBe(true); // the focus does not leave the field
      expect(c.recipients(id)).toEqual(['ayse@example.com']);
      expect(document.activeElement).toBe(c.field(id));
    }
    expect(c.field('to').value).toBe('');
  }, TIMEOUT);

  it('without an answer from the store the field is an ordinary field', async () => {
    const c = await composer({ store: (s) => {
      const call = s.call.bind(s) as (...a: unknown[]) => Promise<unknown>;
      return Object.assign(s, { call: (m: string, ...a: unknown[]) => (m === 'recipientBook' ? Promise.reject(new Error('gone')) : call(m, ...a)) }) as typeof s;
    } });
    await c.type('ay');
    expect(c.options()).toEqual([]);
    expect(c.field('to').value).toBe('ay');
  }, TIMEOUT);

  it('says in Turkish how many there are', async () => {
    const c = await composer({ language: 'tr' });
    await c.type('ay');
    expect(c.el.querySelector('.composer [data-suggestions]')?.textContent).toBe('2 öneri. Seçmek için ok tuşlarını kullanın.');
  }, TIMEOUT);
});
