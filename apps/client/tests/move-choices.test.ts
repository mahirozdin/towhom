// SPDX-License-Identifier: AGPL-3.0-only
// P26.07, the pure rules of a lasting move (docs/development/folders/p26-primary-strip-drag.md, rows 3–18 and 25). Where mail goes afterwards
// comes from the table of scenarios in docs/product/folders.md, never from the code: the changes run through the operations of the contract
// (`apply`), and `evaluate` says which folders take a message. In the filters: S = ayse@, M = mehmet@firma.example.
import { describe, expect, it } from 'vitest';
import {
  type Answer, type Choices, MAX_ASKED_SENDERS, type MoveScene, alsoIn, changesOf, chosenOf, choicesOf, messagesOf, questionsOf, resultText, showsInPrimary, takenOut,
} from '../src/features/folders/moveChoices';
import { type MessageKey, translate } from '../src/i18n';
import '../src/i18n/all';
import { type FolderDefinition, evaluate, mailFacts, senderOf } from '../src/store/folderFilter';
import { type FolderState, apply } from '../src/store/folderOperations';

const [S, M] = ['ayse@firma.example', 'mehmet@firma.example'];
const T = '2026-12-29T09:20:00Z';
const [BEFORE, AFTER] = ['2026-12-01T09:00:00Z', '2026-12-30T09:00:00Z'];
const CARD = '0193d3c2-7a10-7000-8000-00000000c001';
type Parts = { senders?: string[]; out?: string[]; card?: object[] };
const one = (value: string) => ({ kind: value.includes('@') ? 'address' : 'domain', value });
const filter = ({ senders = [], out = [], card }: Parts = {}) => JSON.stringify({
  version: 1, senders: senders.map(one), cards: card ? [{ id: CARD, rows: card }] : [], except: { senders: out.map(one), rows: [] },
});
type Own = MoveScene['folders'][number];
const own = (folderId: string, parts: Parts = {}, over: Partial<Own> = {}): Own =>
  ({ folderId, name: folderId, definition: filter(parts), editable: true, pausedAt: null, pinPosition: 1, ...over });
const letter = (id: string, sender: string | null) => ({ messageId: id, accountId: 'a', receivedAt: BEFORE, envelope: sender === null ? null : { sender, subject: '', snippet: '' } });
const scene = (folders: Own[], over: Partial<MoveScene> & { from?: (string | null)[] } = {}): MoveScene => {
  const { from = [S], ...rest } = over;
  return { messages: from.map((x, i) => letter(`x${i}`, x)), target: 'B', source: null, folders, own: new Set(['ben@kendi.example']), at: T, ...rest };
};
const answer = (c: Choices, over: Partial<Answer> = {}): Answer => ({ kind: 'senders', senders: new Set(c.senders.map((s) => s.address)), earlier: true, pin: false, notes: new Set(), ...over });
const need = (s: MoveScene): Choices => {
  const c = choicesOf(s);
  if (!c) throw new Error('nothing is asked');
  return c;
};
/** The folders after the answer; `state.at(who, when)`: which take a message of `who`, and `text` what the panel says. */
function decide(s: MoveScene, over: Partial<Answer> = {}, release: readonly string[] = [], mail: Partial<Parameters<typeof resultText>[4]> = {}) {
  const c = need(s);
  const a = answer(c, over);
  const changes = changesOf(s, c, a, () => release);
  const start: FolderState = {
    folders: new Map(s.folders.map((f) => [f.folderId, { definition: JSON.parse(f.definition) as FolderDefinition, pausedAt: f.pausedAt }])),
    placements: new Map(release.map((m) => [m, s.source ?? ''])), pins: s.folders.filter((f) => f.pinPosition !== null).map((f) => ({ folder: f.folderId, by: null })),
  };
  const r = apply(start, { id: 'o', changes });
  if (r.refused !== undefined) throw new Error(r.refused);
  const say = (locale: 'en' | 'tr') => resultText((key: MessageKey, params) => translate(locale, key, params), s, c, a, { messages: 47, partial: false, inPrimary: 0, pinLate: false, ...mail });
  return {
    changes, placements: r.state.placements, pins: r.state.pins.map((p) => p.folder), text: say('en'), turkish: say('tr'),
    senders: (id: string) => r.state.folders.get(id)?.definition.senders.map((x) => x.value), except: (id: string) => r.state.folders.get(id)?.definition.except.senders.map((x) => x.value),
    at: (who: string, when = AFTER, subject = 'Konu') => [...r.state.folders].filter(([, f]) => evaluate(f.definition, mailFacts({ accountId: 'a', receivedAt: when, from: who, subject }), f.pausedAt).in).map(([id]) => id),
  };
}

describe('what a lasting move writes, and what the panel says of it', () => {
  it('1b: from Primary: S goes to B, earlier mail too; a colleague does not', () => {
    const r = decide(scene([own('B')]));
    expect([r.at(S), r.at(S, BEFORE), r.at(M)]).toEqual([['B'], ['B'], []]);
    expect(r.changes).toEqual([{ add: { folder: 'B', sender: one(S) } }]);
    expect(r.text).toBe(`47 messages moved. Mail from ${S} now goes to B.`);
    expect(r.turkish).toBe(`47 ileti taşındı. ${S} adresinden gelenler artık B klasörüne düşer.`);
  });
  it('2b: the pin goes along only when it is ticked', () => {
    expect(decide(scene([own('B', {}, { pinPosition: null })])).pins).toEqual([]);
    expect(decide(scene([own('B', {}, { pinPosition: null })]), { pin: true }).pins).toEqual(['B']);
  });
  it('4a: A lists S: the entry goes', () => {
    const r = decide(scene([own('A', { senders: [S] }), own('B')], { source: 'A' }));
    expect([r.at(S), r.at(S, BEFORE), r.senders('A'), r.except('A')]).toEqual([['B'], ['B'], [], []]);
    expect(r.text).toBe(`Mail from ${S} now goes to B, not A.`);
  });
  it('4b: A lists the domain: only S goes, M stays', () => {
    const r = decide(scene([own('A', { senders: ['firma.example'] }), own('B')], { source: 'A' }));
    expect([r.at(S), r.at(M), r.senders('A'), r.except('A')]).toEqual([['B'], ['A'], ['firma.example'], [S]]);
    expect(r.text).toBe(`Mail from ${S} now goes to B. Others at firma.example stay in A.`);
    expect(r.turkish).toBe(`${S} adresinden gelenler artık B klasörüne düşer. firma.example alan adından gelen diğerleri A klasöründe kalır.`);
  });
  it('4b′: the whole domain: A loses it and every address under it, and nothing else', () => {
    const r = decide(scene([own('A', { senders: ['firma.example', M, 'x@posta.firma.example', 'can@baska.example'] }), own('B')], { source: 'A' }), { kind: 'domain' });
    expect([r.at(S), r.at(M), r.at('can@baska.example'), r.senders('A')]).toEqual([['B'], ['B'], ['A'], ['can@baska.example']]);
    expect(r.text).toBe('Mail from everyone at firma.example now goes to B. Senders removed from A: 3.');
    expect(r.turkish).toBe('firma.example alan adından gelenlerin tamamı artık B klasörüne düşer. A filtresinden çıkan gönderici: 3.');
  });
  it('4c: S is in a card with a subject: all of S goes, the card stays for M', () => {
    const r = decide(scene([own('A', { card: [{ field: 'from', any: [one(S), one(M)] }, { field: 'subject', any: ['fatura'] }] }), own('B')], { source: 'A' }));
    expect([r.at(S, AFTER, 'Fatura'), r.at(S), r.at(M, AFTER, 'Fatura'), r.except('A')]).toEqual([['B'], ['B'], ['A'], [S]]);
    expect(r.text).toBe(`All mail from ${S} now goes to B, not only what matched the filter of A.`);
  });
  it('P26.20, 6: a domain has words of its own in every result', () => {
    const [domain, d] = [{ kind: 'domain' as const }, 'firma.example'];
    const plain = decide(scene([own('B')]), domain);
    expect([plain.text, plain.turkish]).toEqual([`47 messages moved. Mail from everyone at ${d} now goes to B.`, `47 ileti taşındı. ${d} alan adından gelenler artık B klasörüne düşer.`]);
    const loose = decide(scene([own('B', {}, { pinPosition: null })]), domain);
    expect([loose.text, loose.turkish]).toEqual([`Mail from everyone at ${d} now goes to B. New mail also shows in Primary.`, `${d} alan adından gelenler artık B klasörüne düşer. Yeni gelenler Birincil'de de görünür.`]);
    const card = own('A', { card: [{ field: 'from', any: [{ kind: 'domain', value: d }] }, { field: 'subject', any: ['fatura'] }] });
    const all = decide(scene([card, own('B')], { source: 'A' }), domain);
    expect([all.text, all.turkish]).toEqual([`All mail from ${d} now goes to B, not only what matched the filter of A.`, `${d} alan adından gelenlerin tamamı artık B klasörüne düşer, yalnız A filtresine uyanlar değil.`]);
  });
  it('4d: A holds them by hand only: these messages are let go, and the filter of A is not touched', () => {
    const r = decide(scene([own('A', { senders: ['can@baska.example'] }), own('B')], { source: 'A' }), {}, ['y1', 'y2']);
    expect([r.placements.size, r.senders('A'), r.except('A'), r.at(S)]).toEqual([0, ['can@baska.example'], [], ['B']]);
    expect(r.text).toBe(`47 messages moved. Mail from ${S} now goes to B.`);
  });
  it('4d: nothing of S lies in A and its filter does not take S: A is not in the operation', () => {
    expect(decide(scene([own('A'), own('B')], { source: 'A' })).changes).toEqual([{ add: { folder: 'B', sender: one(S) } }]);
  });
  it('5b: from A to Primary: only "not anymore"; C, which takes S too, keeps it', () => {
    const s = scene([own('A', { senders: ['firma.example'] }), own('C', { senders: [S] })], { source: 'A', target: 'primary' });
    expect([need(s).domain, need(s).publicDomain]).toEqual([null, null]);
    const r = decide(s);
    expect([r.at(S), r.at(M)]).toEqual([['C'], ['A']]);
    expect(r.text).toBe(`Mail from ${S} won't go to A anymore.`);
    expect(alsoIn(s, chosenOf(need(s), answer(need(s))))).toEqual([]);
  });
  it('5: nothing is asked when A does not take S, or when it came from no folder', () => {
    expect(choicesOf(scene([own('A')], { source: 'A', target: 'primary' }))).toBeNull();
    expect(choicesOf(scene([own('A', { senders: [S] })], { target: 'primary' }))).toBeNull();
  });
  it('7: the domain while C lists M: M is in both, or only in C when the box is ticked', () => {
    const s = scene([own('B'), own('C', { senders: [M] })]);
    const notes = alsoIn(s, [{ kind: 'domain', value: 'firma.example' }]);
    expect(notes.map((n) => [n.sender.value, n.folderId, n.offer])).toEqual([[M, 'C', 'keep']]);
    expect([decide(s, { kind: 'domain' }).at(M), decide(s, { kind: 'domain' }).at(S)]).toEqual([['B', 'C'], ['B']]);
    const ticked = { kind: 'domain' as const, notes: new Set(notes.map((n) => n.key)) };
    const r = decide(s, ticked);
    expect([r.at(M), r.at(S), r.except('B')]).toEqual([['C'], ['B'], [M]]);
    // and it is counted so
    expect(JSON.parse(questionsOf(s, [{ kind: 'domain', value: 'firma.example' }], ticked)[0]?.definition ?? '')).toMatchObject({ except: { senders: [one(M)] } });
  });
  it('7: from a list that is no folder nothing is closed by itself; a tick takes S out of C', () => {
    const s = scene([own('B'), own('C', { senders: ['firma.example'] }), own('D', { card: [{ field: 'subject', any: ['fatura'] }] }), own('E', { senders: [S] }, { pausedAt: BEFORE })]);
    const notes = alsoIn(s, [senderOf('address', S) ?? { kind: 'address', value: '' }]);
    // D takes anybody's invoices and says nothing about S; E takes no new mail
    expect(notes.map((n) => [n.sender.value, n.folderId, n.offer])).toEqual([[S, 'C', 'out']]);
    expect(decide(s).at(S)).toEqual(['B', 'C']);
    const r = decide(s, { notes: new Set(notes.map((n) => n.key)) });
    expect([r.at(S), r.at(M)]).toEqual([['B'], ['C']]);
  });
  it('8b: only new mail: from the moment of the move, on both sides, and nothing is let go', () => {
    const s = scene([own('A', { senders: [S] }), own('B')], { source: 'A' });
    const r = decide(s, { earlier: false }, ['y1']);
    expect([r.at(S, '2026-12-29T09:19:59Z'), r.at(S, T), r.at(S, AFTER)]).toEqual([['A'], ['B'], ['B']]);
    expect(r.placements.get('y1')).toBe('A');
    expect(r.text).toBe('Only new mail goes to B. Earlier mail stayed where it was.');
  });
  it('11b: only the ticked senders are written; one of them alone is told by its address', () => {
    const s = scene([own('A', { senders: ['can@baska.example', M] }), own('B')], { source: 'A', from: [S, M, 'can@baska.example', M] });
    expect(need(s).senders.map((x) => [x.address, x.messageIds.length])).toEqual([[S, 1], [M, 2], ['can@baska.example', 1]]);
    const r = decide(s, { senders: new Set([S, M]) });
    expect([r.at(S), r.at(M), r.at('can@baska.example')]).toEqual([['B'], ['B'], ['A']]);
    expect(r.text).toBe('47 messages moved. Mail from these 2 senders now goes to B.');
    expect(decide(s, { senders: new Set([M]) }).text).toBe(`Mail from ${M} now goes to B, not A.`);
    expect(messagesOf(s, [one(M) as { kind: 'address'; value: string }])).toEqual(['x1', 'x3']);
  });
});

describe('a target that is not pinned: what the panel says of Primary (P26.15)', () => {
  const B = own('B', {}, { pinPosition: null });
  const two = { inPrimary: 2 };
  const said = (s: MoveScene, over: Partial<Answer> = {}) => showsInPrimary(s, chosenOf(need(s), answer(need(s), over)), answer(need(s), over));
  it('2, 3: no "messages moved"; how many earlier ones also show in Primary, one, and none', () => {
    const s = scene([B]);
    expect(said(s)).toBe(true);
    expect(decide(s, {}, [], two).text).toBe(`Mail from ${S} now goes to B. 2 earlier messages and new mail also show in Primary.`);
    expect(decide(s, {}, [], two).turkish).toBe(`${S} adresinden gelenler artık B klasörüne düşer. Önceki 2 ileti ve yeni gelenler Birincil'de de görünür.`);
    expect(decide(s, {}, [], { inPrimary: 1 }).text).toBe(`Mail from ${S} now goes to B. 1 earlier message and new mail also show in Primary.`);
    expect(decide(s).text).toBe(`Mail from ${S} now goes to B. New mail also shows in Primary.`);
    expect(decide(s).turkish).toBe(`${S} adresinden gelenler artık B klasörüne düşer. Yeni gelenler Birincil'de de görünür.`);
  });
  it('4: with the pin the text stays as it was; when the pin came too late neither the number moved nor Primary is in it', () => {
    expect(decide(scene([B]), { pin: true }, [], two).text).toBe(`47 messages moved. Mail from ${S} now goes to B.`);
    expect(decide(scene([B]), { pin: true }, [], { ...two, pinLate: true }).text).toBe(`Mail from ${S} now goes to B.`);
  });
  it('5: only new mail', () => {
    expect(decide(scene([B]), { earlier: false }, [], two).text).toBe('Only new mail goes to B. Earlier mail stayed where it was. New mail also shows in Primary.');
    expect(decide(scene([own('B')]), { earlier: false }).text).toBe('Only new mail goes to B. Earlier mail stayed where it was.');
  });
  it('6: from a pinned A', () => {
    const s = scene([own('A', { senders: [S] }), B], { source: 'A' });
    expect(decide(s, {}, [], two).text).toBe(`Mail from ${S} now goes to B, not A. 2 earlier messages and new mail also show in Primary.`);
  });
  it('7: a pinned C that lists S and stays unticked gets the new mail, so nothing is said of Primary; ticked, not pinned, paused, or with less than all of S it is', () => {
    const s = scene([B, own('C', { senders: [S] })]);
    expect([said(s), decide(s, {}, [], two).text]).toEqual([false, `Mail from ${S} now goes to B.`]);
    expect(decide(s, { earlier: false }).text).toBe('Only new mail goes to B. Earlier mail stayed where it was.');
    const out = { notes: new Set([`C ${S}`]) };
    expect([said(s, out), takenOut(s, [one(S) as { kind: 'address'; value: string }], out)]).toEqual([true, [{ folder: 'C', sender: one(S) }]]);
    const invoices = [{ field: 'from', any: [one(S)] }, { field: 'subject', any: ['fatura'] }];
    for (const c of [own('C', { senders: [S] }, { pinPosition: null }), own('C', { senders: [S] }, { pausedAt: BEFORE }), own('C', { card: invoices })]) expect(said(scene([B, c]))).toBe(true);
    // C has one of two senders, or one of the domain: mail of the others comes to Primary
    expect(said(scene([B, own('C', { senders: [S] })], { from: [S, M] }))).toBe(true);
    expect(said(s, { kind: 'domain' })).toBe(true);
    expect(said(scene([B, own('C', { senders: ['firma.example'] })]), { kind: 'domain' })).toBe(false);
  });
  it('8: three senders and a domain have one number; "At least" begins the sentence with a capital', () => {
    const s = scene([B], { from: [S, M, 'can@baska.example'] });
    expect(decide(s, {}, [], { ...two, partial: true }).text).toBe('Mail from these 3 senders now goes to B. At least 2 earlier messages and new mail also show in Primary.');
    expect(decide(s, {}, [], { ...two, partial: true }).turkish).toBe("Bu 3 göndericiden gelenler artık B klasörüne düşer. Önceki en az 2 ileti ve yeni gelenler Birincil'de de görünür.");
    expect(decide(scene([B]), { kind: 'domain' }, [], two).text).toBe('Mail from everyone at firma.example now goes to B. 2 earlier messages and new mail also show in Primary.');
  });
  it('to Primary, and to a folder that is pinned, there is nothing to say', () => {
    expect(said(scene([own('A', { senders: [S] })], { source: 'A', target: 'primary' }))).toBe(false);
    expect(said(scene([own('B')]))).toBe(false);
  });
});

describe('what is offered', () => {
  const domain = (...from: (string | null)[]) => {
    const c = choicesOf(scene([own('B')], { from }));
    return c && [c.domain, c.publicDomain];
  };
  it.each([['a@gmail.com', 'gmail.com'], ['A@GMAIL.COM', 'gmail.com'], ['a@hotmail.com', 'hotmail.com'], ['a@posta.gmail.com', 'gmail.com']])('10: %s: no domain, and the line says why', (from, name) => {
    expect(domain(from)).toEqual([null, name]);
  });
  it('11: no question: no sender, none that can be read, the own address, or B lists S or its domain already', () => {
    for (const from of ['', 'Ayşe', 'ayse@', 'ben@kendi.example', '"Ben" <BEN@Kendi.example>', null]) expect(choicesOf(scene([own('B')], { from: [from] }))).toBeNull();
    for (const senders of [[S], ['firma.example']]) expect(choicesOf(scene([own('B', { senders })]))).toBeNull();
    // a card about invoices does not take all of S
    expect(choicesOf(scene([own('B', { card: [{ field: 'subject', any: ['fatura'] }] })]))).not.toBeNull();
    // B had S until a day before the move
    const ended = JSON.stringify({ ...JSON.parse(filter()) as object, senders: [{ ...one(S), before: '2026-12-28T00:00:00Z' }] });
    expect(choicesOf(scene([{ ...own('B'), definition: ended }]))).not.toBeNull();
  });
  it('no question for a filter that is paused, of a newer version, or gone', () => {
    expect(choicesOf(scene([own('B', {}, { pausedAt: BEFORE })]))).toBeNull();
    expect(choicesOf(scene([own('B', {}, { editable: false })]))).toBeNull();
    expect(choicesOf(scene([own('A')]))).toBeNull();
  });
  it('16: several senders: the domain only when all share a private one; a message without a sender is not in the list', () => {
    expect(domain('a@posta.firma.example', 'b@mail.firma.example', S)).toEqual(['firma.example', null]);
    expect(domain('a@gmail.com', 'b@gmail.com')).toEqual([null, 'gmail.com']);
    expect(domain(S, 'can@baska.example')).toEqual([null, null]);
    expect(need(scene([own('B')], { from: [S, '', M] })).senders.map((x) => x.address)).toEqual([S, M]);
    expect(domain(S, '', M)).toEqual(['firma.example', null]);
  });
  it('17: the address counts, not the name, also one that looks like an address', () => {
    for (const name of ['Bank', 'ceo@bank.example']) {
      const s = scene([own('B')], { from: [`"${name}" <x@evil.example>`] });
      expect(need(s).senders).toEqual([{ address: 'x@evil.example', name, messageIds: ['x0'] }]);
      expect([decide(s).at('x@evil.example'), decide(s).at('ceo@bank.example')]).toEqual([['B'], []]);
    }
  });
  it('18: no case of the domain; the address as the contract compares it; an international domain in both forms is one', () => {
    const of = (...from: string[]) => need(scene([own('B')], { from })).senders.map((x) => x.address);
    expect(of('AYSE@Firma.EXAMPLE', S)).toEqual([S]);
    expect(of('İLETİŞİM@Firma.example', 'iletisim@firma.example')).toEqual([senderOf('address', 'İLETİŞİM@Firma.example')?.value, 'iletisim@firma.example']);
    expect(of('a@örnek.example', 'a@xn--rnek-4qa.example')).toEqual(['a@xn--rnek-4qa.example']);
    expect(domain('a@örnek.example')).toEqual(['xn--rnek-4qa.example', null]);
  });
  it('25: the registered domain with all its hosts, never a shared ending', () => {
    const r = decide(scene([own('B')], { from: ['a@mail.firma.example'] }), { kind: 'domain' });
    expect(['b@firma.example', 'c@posta.firma.example', 'd@benimfirma.example'].map((x) => r.at(x))).toEqual([['B'], ['B'], []]);
    expect(domain('a@mail.firma.com.tr')).toEqual(['firma.com.tr', null]);
    expect(domain('a@com.tr')).toEqual([null, null]);
  });
  it('under "only this message": where the next ones go', () => {
    const next = (folders: Own[], source: string | null = null) => need(scene([own('B'), ...folders], { source })).next;
    expect(next([])).toBe('primary');
    expect(next([own('A', { senders: [S] })], 'A')).toBe('A');
    expect(next([own('A')], 'A')).toBe('primary'); // it lay there by hand (scenario 3)
    expect(next([own('C', { senders: [S] }, { pinPosition: null })])).toBe('primary');
    expect(next([own('C', { senders: [S] })])).toBe('C');
    expect(next([own('C', { senders: [S] }), own('D', { senders: [S] })])).toBeNull();
    // P26.15, rows 10 and 11: a pinned folder that takes only some of S is not named; its list decides, and the folder it came from is
    const some = [{ field: 'from', any: [one(S)] }, { field: 'subject', any: ['fatura'] }];
    expect(next([own('C', { card: some })])).toBe('primary');
    expect(next([own('A', { card: some })], 'A')).toBe('A');
    expect(next([own('C', { senders: ['firma.example'] })])).toBe('C');
    expect(next([own('C', { senders: ['firma.example'], out: [S] })])).toBe('primary');
    const held = { ...JSON.parse(filter({ senders: [S] })) as object, except: { senders: [], rows: [{ id: CARD, field: 'subject', any: ['reklam'] }] } };
    expect(next([{ ...own('C'), definition: JSON.stringify(held) }])).toBe('primary');
    // an entry that ends takes only some, too; an exception that ended holds nothing back
    const dated = (parts: object) => ({ ...own('C'), definition: JSON.stringify({ ...JSON.parse(filter()) as object, ...parts }) });
    expect(next([dated({ senders: [{ ...one(S), before: '2027-01-05T00:00:00Z' }] })])).toBe('primary');
    expect(next([dated({ senders: [one('firma.example')], except: { senders: [{ ...one(S), before: BEFORE }], rows: [] } })])).toBe('C');
  });
  it('more senders than one operation can hold are not asked about', () => {
    const from = Array.from({ length: MAX_ASKED_SENDERS + 1 }, (_, i) => `s${i}@firma${i}.example`);
    expect(need(scene([own('B')], { from: from.slice(1) })).senders).toHaveLength(MAX_ASKED_SENDERS);
    expect(choicesOf(scene([own('B')], { from }))).toBeNull();
  });
});
