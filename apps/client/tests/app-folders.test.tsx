// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P25.06 through the real <App/> (docs/development/folders/p25-folders-and-filters.md, rows 2, 10 and 14): the envelopes the app
// fetches and the scan it starts put mail into the user's folders by themselves, the numbers of the sidebar are read in turns
// meanwhile, and the browser is asked once per profile to keep the store. Where the test itself has to act on the source of the
// folders, it is read on its way to the mail screen. The sidebar and the list of a folder (P25.07): app-folder-sidebar.test.tsx.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UserFolder } from '../src/generated/api';
import type { SignedInMailProps } from '../src/features/mail/SignedInMail';
import type { MailStoreCaller } from '../src/store/mailbox';
import type { UserFolderSource } from '../src/sync/userFolders';
import { ACC, type Mail, type Net, type SignInOptions, cleanUpApps, connectivity, mailbox, openApp, signedIn, unmount } from './app-support';
import { filterOf } from './folder-support';
import { folder } from './store-support';

const handed = vi.hoisted(() => ({ folders: undefined as unknown }));
vi.mock('../src/features/mail/SignedInMail', async (original) => {
  const real = await original<typeof import('../src/features/mail/SignedInMail')>();
  return { ...real, SignedInMail: (props: SignedInMailProps) => {
    handed.folders = props.userFolders;
    return <real.SignedInMail {...props} />;
  } };
});
const source = () => handed.folders as UserFolderSource;

cleanUpApps();
afterEach(() => {
  handed.folders = undefined;
});

const S = 'ayse@firma.example';
const mail = (id: string, address: string, minute: number): Mail =>
  ({ id, receivedAt: `2026-12-20T09:${String(minute).padStart(2, '0')}:00Z`, folders: ['in'], from: { name: '', address }, subject: `Konu ${id}` });

/** A server that keeps folders: what is created there is in its next list. */
function folderServer(net: Net, start: UserFolder[] = []) {
  const all = [...start];
  (net.routes ??= []).push(
    { method: 'GET', path: '/v1/user-folders', answer: () => ({ folders: all, limits: {}, history_days: 90, fields: [], changes: [] }) },
    { method: 'POST', path: '/v1/user-folders', answer: (s) => {
      const made = { icon: 'folder', color: 0, definition: filterOf(), notify: false, revision: 1, position: all.length + 1, ...(s.body as { folder_id: string; name: string }) };
      all.push(made);
      return made;
    } },
  );
}
async function app(o: SignInOptions & { folders?: UserFolder[]; mails?: Mail[] } = {}) {
  const net: Net = { online: true, accounts: [ACC], features: ['user_folders'] };
  folderServer(net, o.folders);
  const box = mailbox(net, ACC, { folders: [folder('in', 'INBOX', 'inbox')], mails: o.mails ?? [] });
  const b = await openApp(net, o);
  await b.until(() => handed.folders !== undefined);
  return { ...b, box, call: (b.store as unknown as MailStoreCaller).call.bind(b.store) as MailStoreCaller['call'] };
}

describe('mail comes into a folder by itself', () => {
  it('2: with the envelope of new mail, and after a new filter by the scan', async () => {
    const a = await app({ mails: [mail('m1', S, 1), mail('m2', 'can@baska.example', 2)] });
    await act(async () => { await source().change({ kind: 'create', folder: 'F', name: 'Firma', definition: filterOf(S) }); });
    const inside = async () => (await a.call('listUserFolder', { folderId: 'F' })).map((m) => m.messageId);
    await vi.waitFor(async () => {
      await a.settle();
      expect(await inside()).toEqual(['m1']);
      expect(await a.call('folderScanProgress')).toEqual([{ folderId: 'F', done: 2, total: 2, complete: true }]);
    }, 5000);
    a.box.deliver(mail('m3', S, 3));
    await act(async () => a.c.online());
    await vi.waitFor(async () => {
      await a.settle();
      expect(await inside()).toEqual(['m3', 'm1']);
    }, 5000);
    expect(await a.call('userFolderCounts')).toEqual({ F: 2 });
    expect(a.seen.some((s) => s.path === '/v1/actions')).toBe(false); // I-07
  });
});

describe('10: the numbers of the sidebar', () => {
  it('are read in turns while a long fill runs, and the last ones are right', async () => {
    const reads: number[] = [];
    const mails = Array.from({ length: 200 }, (_, i) => mail(`m${i}`, i % 2 ? S : 'can@baska.example', i % 60));
    const a = await app({ store: (s) => {
      const call = s.call.bind(s) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(Object.create(s) as typeof s, { call: (...args: unknown[]) => {
        if (args[0] === 'boxCounts') reads.push(Date.now());
        return call(...args);
      } });
    } });
    // 24 answers, one every quarter of a second: each of them refreshes the list
    a.net.routes?.unshift({ method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, async answer(s) {
      await new Promise((r) => { setTimeout(r, 250); });
      return a.box.envelopes(s);
    } });
    await act(async () => { await source().change({ kind: 'create', folder: 'F', name: 'Firma', definition: filterOf(S) }); });
    a.box.deliver(...mails);
    await act(async () => a.c.online());
    await a.until(() => reads.length > 0 && a.seen.some((s) => s.path.endsWith('/envelopes')));
    const from = Date.now();
    // "at least": what the store says of the folder's number until the fill and the scan are over (on the screen: P25.07)
    expect(await a.call('folderScanProgress')).toEqual([{ folderId: 'F', done: expect.any(Number) as number, total: 200, complete: false }]);
    await vi.waitFor(async () => {
      await a.settle();
      expect(await a.call('listMissingEnvelopes', ACC, 1, [], 'headers')).toEqual([]);
      expect(await a.call('listMissingEnvelopes', ACC, 1, [], 'preview')).toEqual([]);
    }, 20_000);
    const took = Date.now() - from;
    expect(took).toBeGreaterThan(4000);
    expect(reads.filter((t) => t > from).length).toBeLessThanOrEqual(Math.ceil(took / 2000) + 2);
    await a.until(() => a.el.querySelector('[data-view="all"]')?.textContent?.includes('99+') === true);
    expect(a.el.querySelector('[data-view="all"]')?.textContent).toContain('99+');
    await vi.waitFor(async () => {
      await a.settle();
      expect(await a.call('folderScanProgress')).toEqual([{ folderId: 'F', done: 200, total: 200, complete: true }]);
    }, 5000);
    expect(await a.call('userFolderCounts')).toEqual({ F: 100 });
  }, 40_000);
});

describe('14: the browser is asked to keep the store', () => {
  const asks = () => {
    const requestPersistentStorage = vi.fn(async () => ({ persisted: false }));
    return { requestPersistentStorage, o: { adapter: { requestPersistentStorage } } };
  };
  const create = (id: string) => act(async () => { expect(await source().change({ kind: 'create', folder: id, name: id })).toMatchObject({ id: expect.any(String) as string }); });

  it('once, with the first folder; not for the second one, nor in the next session of the profile, whatever it answered', async () => {
    const { requestPersistentStorage, o } = asks();
    const a = await app(o);
    await a.settle();
    expect(requestPersistentStorage).not.toHaveBeenCalled();
    await create('F');
    await a.settle();
    expect(requestPersistentStorage).toHaveBeenCalledTimes(1);
    await create('G');
    source().opened();
    await a.settle();
    expect(requestPersistentStorage).toHaveBeenCalledTimes(1);
    await unmount();
    handed.folders = undefined;
    const again = await signedIn(a.store, [], a.net, connectivity(), o);
    await again.until(() => handed.folders !== undefined);
    await create('H');
    source().opened();
    await again.settle();
    expect(requestPersistentStorage).toHaveBeenCalledTimes(1);
  });

  it('when a folder made on another device is opened first; a refused folder asks for nothing', async () => {
    const { requestPersistentStorage, o } = asks();
    const a = await app({ ...o, folders: [{ folder_id: 'F', name: 'Firma', icon: 'folder', color: 0, definition: filterOf(S), position: 1, notify: false, revision: 1 }] });
    await a.settle();
    expect(await source().change({ kind: 'create', folder: 'X', name: '' })).toEqual({ refused: 'invalid_name' });
    await a.settle();
    expect(requestPersistentStorage).not.toHaveBeenCalled();
    source().opened();
    source().opened();
    await a.settle();
    expect(requestPersistentStorage).toHaveBeenCalledTimes(1);
  });

  it('never on a public computer', async () => {
    const { requestPersistentStorage, o } = asks();
    const a = await app({ ...o, publicComputer: true });
    await create('F');
    source().opened();
    await a.settle();
    expect(requestPersistentStorage).not.toHaveBeenCalled();
  });
});
