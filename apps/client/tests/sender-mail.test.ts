// SPDX-License-Identifier: AGPL-3.0-only
// P26.07: what the store says of a sender's mail for the question after a move (docs/development/folders/p26-primary-strip-drag.md, rows 1, 9,
// 12, 13, 14, 18, 25). Expected numbers come from docs/product/folders.md ("Counts", "Moving a message", "What a folder can contain"). B is the
// target, A the source, C a third folder; x is the moved message.
import { describe, expect, it } from 'vitest';
import type { UserFolder } from '../src/generated/api';
import type { Sender } from '../src/store/folderFilter';
import { edit } from '../src/store/folderOperations';
import { type SenderMail, type SenderMailAsk, type SenderRow, countSender, releasable } from '../src/store/senderMail';
import { readFilter } from '../src/store/userFolders';
import { EMPTY, FakeFolderServer, device, filterOf, operation, place } from './folder-support';
import { account, folder, message } from './store-support';

const S = 'ayse@firma.example';
const one = (value: string): Sender => ({ kind: value.includes('@') ? 'address' : 'domain', value });
const own = (id: string, position: number, definition = EMPTY): UserFolder => ({ folder_id: id, name: id, icon: 'folder', color: 0, definition, position, notify: false, revision: 1, pin_position: position });
const iso = (i: number) => new Date(Date.parse('2026-12-01T10:00:00Z') + i * 60_000).toISOString().replace('.000Z', 'Z');

/** `[from, folder at the provider, subject]`, a minute apart, the last one the newest; without a sender its headers are not there yet, and "a, b" is from both. */
async function mail(all: Record<string, [string | null, string?, string?]>, definitions: { A?: string; B?: string; C?: string } = {}, unpinned = false) {
  const d = await device(new FakeFolderServer());
  await d.store.upsertAccount(account('a'));
  await d.store.upsertFolders('a', [folder('in', 'INBOX', 'inbox'), folder('ar', 'Arşiv', 'archive'), folder('ju', 'Spam', 'junk'), folder('tr', 'Çöp', 'trash')]);
  await d.store.setCursor('a', 'c0', '2026-12-29T09:00:00Z');
  await d.store.applyUserFolders([own('A', 1, definitions.A), unpinned ? { ...own('B', 2, definitions.B), pin_position: undefined } as unknown as UserFolder : own('B', 2, definitions.B), own('C', 3, definitions.C)]);
  await d.store.upsertMessages('a', Object.entries(all).map(([id, [, at = 'in']], i) => message(id, iso(i), [at])));
  await d.store.putEnvelopes(Object.entries(all).flatMap(([id, [from, , subject = `Konu ${id}`]]) =>
    (from === null ? [] : [{ messageId: id, envelope: { sender: from, subject, snippet: '' }, participants: from.split(', ').map((address) => ({ role: 'from' as const, address })) }])));
  while ((await d.store.scanFolderChunk(100)).more);
  const into = readFilter(definitions.B ?? EMPTY)?.definition;
  if (!into) throw new Error('no filter');
  return {
    ...d,
    put: (to: string, ...ids: string[]) => d.store.enqueueFolderOp(operation(place(to, ...ids))),
    ask: (senders: string[], over: Partial<Pick<SenderMailAsk, 'target' | 'source' | 'moved' | 'takenOut'>> = {}) => d.store.senderMail({
      target: 'B', source: null, moved: ['x'], ...over, questions: senders.map((s) => ({ sender: one(s), definition: over.target === 'primary' ? null : JSON.stringify(edit(into, [], [{ sender: one(s) }])) })),
    }),
  };
}
const numbers = (m: SenderMail | undefined) => m && [m.messages, m.elsewhere, m.latest.map((l) => l.messageId)];

describe('senderMail', () => {
  it('1, 13: all of S in all mail, the moved one too, which is no example; not Spam or Trash, nor anybody else', async () => {
    const d = await mail({ m1: [S], m2: [S, 'ar'], m3: [S], m4: [S], sp: [S, 'ju'], tr: [S, 'tr'], o: ['can@baska.example'], x: [`Ayşe <${S}>`] });
    await d.put('B', 'x');
    const { senders, partial } = await d.ask([S, 'can@baska.example', 'kimse@baska.example']);
    expect([senders.map(numbers), partial]).toEqual([[[5, 0, ['m4', 'm3', 'm2']], [1, 0, ['o']], [0, 0, []]], false]);
    expect(senders[0]?.latest[0]).toEqual({ messageId: 'm4', subject: 'Konu m4', receivedAt: iso(3) });
  });
  it('9: what lies by hand in C stays there and is counted apart; by hand in Primary it stays too; by hand in A it goes along', async () => {
    const d = await mail({ m1: [S], m2: [S], m3: [S], m4: [S], m5: [S], m6: [S], x: [S] });
    await d.put('C', 'm1', 'm2', 'm3');
    await d.put('primary', 'm4');
    await d.put('A', 'm5');
    await d.put('B', 'x');
    expect((await d.ask([S], { source: 'A' })).senders).toEqual([{ messages: 3, elsewhere: 3, placed: 4, latest: [{ messageId: 'm6', subject: 'Konu m6', receivedAt: iso(5) }, { messageId: 'm5', subject: 'Konu m5', receivedAt: iso(4) }], release: ['m5'] }]);
    // from a list that is no folder, A is another folder
    expect((await d.ask([S])).senders[0]).toMatchObject({ messages: 2, elsewhere: 4, release: [] });
  });
  it('12: headers are still on their way', async () => {
    const d = await mail({ m1: [S], m2: [null], x: [S] });
    expect(await d.ask([S])).toMatchObject({ partial: true, senders: [{ messages: 2 }] });
  });
  it('25: a domain with all its hosts, and not one that only ends like it', async () => {
    const d = await mail({ m1: ['b@firma.example'], m2: ['c@posta.firma.example'], m3: ['d@benimfirma.example'], x: ['a@mail.firma.example'] });
    expect(numbers((await d.ask(['firma.example'])).senders[0])).toEqual([3, 0, ['m2', 'm1']]);
  });
  it('18: in every spelling of the domain, and of the letters as the contract compares them', async () => {
    const d = await mail({ m1: ['AYSE@Firma.EXAMPLE'], m2: ['a@örnek.example'], m3: ['a@xn--rnek-4qa.example'], x: [S] });
    expect((await d.ask([S, 'a@xn--rnek-4qa.example'])).senders.map((s) => s.messages)).toEqual([2, 2]);
  });
  it('a row under "Except" in the target holds back what it names', async () => {
    const except = (row: object) => JSON.stringify({ ...JSON.parse(filterOf('can@baska.example')) as object, except: { senders: [], rows: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', ...row }] } });
    const d = await mail({ m1: [S, 'in', 'Güvenlik uyarısı'], m2: [S], x: [S, 'in', 'Güvenlik uyarısı'] }, { B: except({ field: 'subject', any: ['güvenlik'] }) });
    await d.put('B', 'x');
    expect(numbers((await d.ask([S])).senders[0])).toEqual([2, 0, ['m2']]); // x is there by hand
  });
  it('5b: to Primary: what the source gives up, by filter and by hand, and the moved one', async () => {
    const d = await mail({ m1: [S], m2: [S], m3: ['can@baska.example'], m4: [S], x: [S] }, { A: filterOf(S) });
    await d.put('C', 'm4');
    await d.put('A', 'm2');
    await d.put('primary', 'x');
    expect((await d.ask([S], { target: 'primary', source: 'A' })).senders[0]).toMatchObject({ messages: 3, elsewhere: 1, release: ['m2'] });
  });
  it('two senders with 601 each by hand in A, one of each moved: what is let go keeps to the 1,000 messages of one operation, the newest first', async () => {
    const T = 'can@baska.example';
    const d = await mail({ s0: [S], t0: [T], ...Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [`${i % 2 ? 't' : 's'}${i + 1}`, [i % 2 ? T : S] as [string]])) });
    await d.put('A', ...Array.from({ length: 600 }, (_, i) => (i % 2 ? `t${i + 1}` : `s${i + 1}`)), 's0', 't0');
    await d.put('A', ...Array.from({ length: 600 }, (_, i) => (i % 2 ? `t${i + 601}` : `s${i + 601}`)));
    await d.put('B', 's0', 't0');
    const { senders } = await d.ask([S, T], { source: 'A', moved: ['s0', 't0'] });
    expect(senders.map((x) => [x.release.length, x.release[0], x.release.at(-1)])).toEqual([[499, 's1199', 's203'], [499, 't1200', 't204']]);
  }, 30_000);
  it('a message of two chosen senders is let go once, and by the one who is chosen when the other is not (P26.10)', async () => {
    const T = 'can@baska.example';
    const d = await mail({ m1: [S], both: [`${S}, ${T}`], m2: [T], x: [S] });
    await d.put('A', 'm1', 'both', 'm2');
    await d.put('B', 'x');
    const release = async (...who: string[]) => (await d.ask(who, { source: 'A' })).senders.map((s) => s.release);
    expect((await release(S, T)).flat().sort()).toEqual(['both', 'm1', 'm2']);
    expect(await release(S)).toEqual([['both', 'm1']]);
    expect(await release(T)).toEqual([['m2', 'both']]);
  });
  // two were moved, so 998 more fit into the 1,000 of one operation; the server adds the lengths of the lists
  it.each([0, 500, 996, 997])('998 messages by hand in A, the one at place %i from both senders: all are let go, each once (P26.10)', (shared) => {
    const [a, b] = [one(S), one('can@baska.example')];
    const row = (i: number, writer: Sender): SenderRow => ({ writer, messageId: `m${i}`, receivedAt: iso(-i), placed: true, folder: 'A', inSource: false, inbox: true, pinned: [], takes: () => true });
    const rows = Array.from({ length: 998 }, (_, i) => (i === shared ? [row(i, a), row(i, b)] : [row(i, i % 2 ? a : b)])).flat();
    const ask: SenderMailAsk = { target: 'B', source: 'A', moved: ['x', 'y'], questions: [a, b].map((sender) => ({ sender, definition: null })) };
    const released = ask.questions.flatMap((q) => countSender(q, ask, rows, releasable(ask, rows)).release);
    expect([released.length, new Set(released).size]).toEqual([998, 998]);
  });

  describe('how much earlier mail also shows in Primary while B is not pinned (P26.15)', () => {
    const T = 'can@baska.example';
    const inPrimary = async (d: Awaited<ReturnType<typeof mail>>) => (await d.store.listInbox({ view: 'primary' })).map((m) => m.messageId).sort();
    it('3: two in the inbox, then one of them archived, then both; the moved one is none of them', async () => {
      for (const [at1, at2, want] of [['in', 'in', 2], ['ar', 'in', 1], ['ar', 'ar', 0]] as const) {
        const d = await mail({ m1: [S, at1], m2: [S, at2], o: [T], x: [S] }, {}, true);
        await d.put('B', 'x');
        expect(await d.ask([S])).toMatchObject({ inPrimary: want, partial: false, senders: [{ messages: 3 }] });
      }
    });
    it('8: one number over all senders, a message of two of them once; a domain; "at least" while headers arrive', async () => {
      const d = await mail({ m1: [S], both: [`${S}, ${T}`], m2: [T], m3: ['b@posta.firma.example'], w: [null], x: [S] }, {}, true);
      await d.put('B', 'x');
      expect(await d.ask([S, T])).toMatchObject({ inPrimary: 3, partial: true });
      expect(await d.ask(['firma.example'])).toMatchObject({ inPrimary: 3, partial: true });
    });
    it('12: what was put by hand into Primary or into C is counted there and not here', async () => {
      const d = await mail({ m1: [S], m2: [S], m3: [S], x: [S] }, {}, true);
      await d.put('primary', 'm1');
      await d.put('C', 'm2');
      await d.put('B', 'x');
      expect(await d.ask([S])).toMatchObject({ inPrimary: 1, senders: [{ messages: 2, elsewhere: 1, placed: 2 }] });
    });
    it('a pinned folder that matches keeps its own, unless it is the source or the sender is taken out of it', async () => {
      const card = JSON.stringify({ version: 1, senders: [], cards: [{ id: '0193d3c2-7a10-7000-8000-00000000c001', rows: [{ field: 'subject', any: ['fatura'] }] }], except: { senders: [], rows: [] } });
      const d = await mail({ m1: [S, 'in', 'Fatura 1'], m2: [S], x: [S] }, { A: filterOf(S), C: card }, true);
      await d.put('B', 'x');
      expect((await d.ask([S])).inPrimary).toBe(0); // A and C are pinned
      expect((await d.ask([S], { source: 'A' })).inPrimary).toBe(1);
      expect((await d.ask([S], { source: 'A', takenOut: [{ folder: 'C', sender: one(T) }] })).inPrimary).toBe(1);
      expect((await d.ask([S], { source: 'A', takenOut: [{ folder: 'C', sender: one('firma.example') }] })).inPrimary).toBe(2);
    });
    it('the forecast is what Primary shows after the operation and the scan', async () => {
      const d = await mail({ m1: [S], m2: [S], m3: [S, 'ar'], m4: [S], m5: [S], m6: [S], o: [T], x: [S] }, { A: filterOf(S) }, true);
      await d.put('A', 'm1', 'x');
      await d.put('primary', 'm4');
      await d.put('C', 'm5');
      const { inPrimary: forecast, senders } = await d.ask([S], { source: 'A' });
      expect([forecast, senders[0]?.release]).toEqual([3, ['x', 'm1']]);
      await d.store.enqueueFolderOp(operation(place('B', 'x'), { add: { folder: 'B', sender: one(S) } }, { close: { folder: 'A', sender: one(S), release: ['m1'] } }));
      while ((await d.store.scanFolderChunk(100)).more);
      expect(await inPrimary(d)).toEqual(['m1', 'm2', 'm4', 'm6', 'o']); // the three, m4 by hand, and another sender
    });
  });
});
