// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.07 — the default sender in the shipped app (docs/development/live-mvp/p22-design.md, D22). Expected order for a new
// message: the folder's account, the account filter, the default from Settings, the open message's account, the account used
// last, the first account. A default whose account is gone counts as none. An answer always goes from its message's account.
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { newMessageSender } from '../src/composer/sendFrom';
import { ACC, ACC2, cleanUpApps, mailbox, openApp, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();
const TIMEOUT = 30_000;

async function start() {
  const net: Net = { online: true, accounts: [ACC, ACC2] };
  for (const [id, n] of [[ACC, 1], [ACC2, 2]] as const) {
    mailbox(net, id, {
      folders: [folder(`f-${n}`, 'INBOX', 'inbox')],
      mails: [{ id: `m-${n}`, receivedAt: `2026-12-2${n}T09:00:00Z`, folders: [`f-${n}`], from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, subject: `Konu ${n}`, snippet: 'Merhaba' }],
    });
  }
  net.routes?.push({ method: 'GET', path: /\/sender-addresses$/, answer: (r) => ({
    declarable: true, addresses: [{ address: r.path.includes(ACC2) ? 'ikinci@example.org' : 'birinci@example.org', source: 'account', status: 'verified', usable: true }],
  }) });
  const app = await openApp(net);
  const shown = async (sel: string) => {
    await app.until(() => app.el.querySelector(sel) !== null);
    if (!app.el.querySelector(sel)) throw new Error(`no ${sel}`);
  };
  await shown('.inbox-row[data-message-id="m-1"]');
  await shown('.inbox-row[data-message-id="m-2"]');
  const pick = (sel: string, value: string) => act(async () => {
    const x = app.el.querySelector<HTMLSelectElement>(sel) as HTMLSelectElement;
    x.value = value;
    x.dispatchEvent(new Event('change', { bubbles: true }));
  });
  return Object.assign(app, {
    shown, pick,
    async choose(value: string) {
      await app.openSettings('accounts');
      await shown('#settings-default-sender:not(:disabled)');
      await pick('#settings-default-sender', value);
      await app.settle();
      await app.backToMail();
      await app.settle();
    },
    /** The account a new message starts from; the composer is closed again. */
    async sender(action = '[data-action="compose"]') {
      await app.press(action);
      await shown('form.composer');
      const chosen = () => app.el.querySelector<HTMLSelectElement>('#composer-from')?.selectedOptions[0]?.textContent ?? '';
      await app.until(() => chosen().includes('@'));
      const id = chosen().includes('ikinci') ? ACC2 : ACC;
      await app.press('.composer [data-action="composer-close"]');
      await app.settle();
      return id;
    },
  });
}

describe('the default sender (P22.07)', () => {
  it('stands between the filter and the open message; an answer keeps the account of its message', async () => {
    const app = await start();
    expect(await app.sender()).toBe(ACC);
    await app.choose(ACC2);
    expect(await app.sender()).toBe(ACC2);
    await app.press('.inbox-row[data-message-id="m-1"]');
    await app.shown('.reader-message[data-message-id="m-1"]');
    expect(await app.sender()).toBe(ACC2);
    await app.press('.inbox-row[data-message-id="m-1"]');
    await app.shown('.workspace-reader [data-action="reply"]');
    expect(await app.sender('.workspace-reader [data-action="reply"]')).toBe(ACC);
    await app.pick('#workspace-account-filter', ACC);
    expect(await app.sender()).toBe(ACC);
    await app.pick('#workspace-account-filter', '');
    expect(await app.sender()).toBe(ACC2);
    await app.choose('');
    await app.press('.inbox-row[data-message-id="m-1"]');
    expect(await app.sender()).toBe(ACC);
  }, TIMEOUT);

  it('a default whose account is gone counts as none', () => {
    const of = { place: null, chosen: 'gone', open: undefined, last: 'b', accounts: ['a', 'b'] };
    expect(newMessageSender(of)).toBe('b');
    expect(newMessageSender({ ...of, last: null })).toBe('a');
    expect(newMessageSender({ ...of, chosen: 'b', last: 'a' })).toBe('b');
    expect(newMessageSender({ ...of, place: 'a', chosen: 'b' })).toBe('a');
    expect(newMessageSender({ ...of, chosen: 42, last: '' })).toBe('a');
    expect(newMessageSender({ ...of, accounts: [] })).toBeNull();
  });
});
