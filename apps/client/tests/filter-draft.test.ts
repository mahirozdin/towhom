// SPDX-License-Identifier: AGPL-3.0-only
// P25.08 rows 3, 5, 7, 8 and 15: the unsaved filter of the editor. Expected values come from docs/product/folders.md ("The filter")
// and the specification (docs/development/folders/p25-folders-and-filters.md), never from the code.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type DraftAction, type FilterDraft, changeDraft, definitionOf, draftOf, fieldsFor, isBlank, isChanged, problemOf, redraft, takeText, typedSender,
} from '../src/features/folders/filterDraft';
import { type FolderDefinition, EMPTY_DEFINITION, definitionText, evaluate, mailFacts, parseDefinition, validateDefinition } from '../src/store/folderFilter';

const T = '2026-12-29T09:20:00Z';
const id = (n: number) => `0193d3c2-7a10-7000-8000-${String(n).padStart(12, '0')}`;
const ACC = id(1);
const ACCOUNTS = new Set([ACC]);
const filter = (over: Partial<FolderDefinition>): FolderDefinition => ({ ...EMPTY_DEFINITION, ...over });
const address = (value: string) => ({ kind: 'address' as const, value });
const domain = (value: string) => ({ kind: 'domain' as const, value });
const S = 'ayse@firma.example';

/** The editor without its screen: what the user types goes into the last row that is named. */
function editor(from: FolderDefinition = EMPTY_DEFINITION) {
  let draft: FilterDraft = draftOf(from);
  let made = 100;
  const e = {
    get draft() { return draft; },
    does(a: DraftAction) { draft = changeDraft(draft, a); },
    card: (i = 0) => draft.cards[i] ?? (() => { throw new Error(`no card ${i}`); })(),
    type(row: { key: string } | undefined, text: string) {
      const taken = takeText(draft, row?.key ?? '', text);
      e.does({ type: 'values', row: row?.key ?? '', senders: taken.senders, texts: taken.texts });
      return taken;
    },
    row(field: 'from' | 'to_cc' | 'subject' | 'size', card: string | null = e.card().key) { e.does({ type: 'row', card, field, id: id(++made) }); },
    is: (now = T) => definitionOf(draft, now, () => id(++made)),
    refused: (now = T) => problemOf(draft, e.is(now), ACCOUNTS),
  };
  return e;
}
const accepted = (d: FolderDefinition) => expect(validateDefinition(definitionText(d), ACCOUNTS)).toBeNull();

describe('a filter goes into the editor and comes out as it was', () => {
  const file = JSON.parse(readFileSync(new URL('../../../contracts/folder-schema/examples/matches.v1.json', import.meta.url), 'utf8')) as { cases: { name: string; definition: unknown }[] };
  const known = file.cases.flatMap((c) => { const p = parseDefinition(JSON.stringify(c.definition)); return p.editable ? [[c.name, p] as const] : []; });
  it.each(known)('%s', (_, { definition, text }) => {
    const draft = draftOf(definition);
    expect(definitionText(definitionOf(draft, T))).toBe(text);
    expect(definitionText(definitionOf({ ...draft, earlier: false }, T))).toBe(text); // nothing changed, so nothing gets a date
    expect(isChanged(draft, T)).toBe(false);
  });
  it('the file has definitions to try', () => expect(known.length).toBeGreaterThan(20));
});

describe('3: a card with only a "From" row is the list', () => {
  it('list, card, list again; never a card with only senders', () => {
    const e = editor();
    e.type(e.card().rows[0], 'firma.example');
    expect(e.is()).toEqual(filter({ senders: [domain('firma.example')] }));
    e.row('subject');
    expect(e.is(), 'an unfinished row changes nothing').toEqual(filter({ senders: [domain('firma.example')] }));
    e.type(e.card().rows[1], 'fatura');
    const { senders, cards } = e.is();
    expect([senders, cards.map((c) => c.rows)]).toEqual([[], [[{ field: 'from', any: [domain('firma.example')] }, { field: 'subject', any: ['fatura'] }]]]);
    accepted(e.is());
    e.does({ type: 'drop', row: e.card().rows[1]?.key ?? '' });
    expect(e.is()).toEqual(filter({ senders: [domain('firma.example')] }));
  });
  it('two groups with only senders are one list, each sender once', () => {
    const e = editor();
    e.type(e.card().rows[0], S);
    e.does({ type: 'card', field: 'from', id: id(50) });
    e.type(e.card(1).rows[0], `${S}, mehmet@firma.example`);
    expect(e.is()).toEqual(filter({ senders: [address(S), address('mehmet@firma.example')] }));
  });
  it('two "From" rows of one card keep whom both name', () => {
    const card = { id: id(9), rows: [{ field: 'from' as const, any: [domain('firma.example')] }, { field: 'from' as const, any: [address(S), address('can@baska.example')] }, { field: 'subject' as const, any: ['x'] }] };
    const e = editor(filter({ cards: [card] }));
    e.does({ type: 'drop', row: e.card().rows[2]?.key ?? '' });
    expect(e.is()).toEqual(filter({ senders: [address(S)] }));
  });
  it('senders with times of their own get a card for each time', () => {
    const e = editor(filter({ senders: [address(S), { ...domain('firma.example'), before: T }] }));
    e.row('subject');
    e.type(e.card().rows[1], 'fatura');
    const { cards, senders } = e.is();
    expect(senders).toEqual([]);
    expect(cards.map(({ before, rows }) => [before, rows[0]])).toEqual([[undefined, { field: 'from', any: [address(S)] }], [T, { field: 'from', any: [domain('firma.example')] }]]);
    accepted(e.is());
  });
  it('removing the last row removes the card; the filter may end empty', () => {
    const e = editor(filter({ senders: [address(S)] }));
    e.does({ type: 'drop', row: e.card().rows[0]?.key ?? '' });
    expect([isBlank(e.draft), e.is(), e.refused(), isChanged(e.draft, T)]).toEqual([true, EMPTY_DEFINITION, null, true]);
    // what is typed into the empty row that is left is a filter that the server takes, as a card too
    e.type(e.card().rows[0], S);
    e.row('subject');
    e.type(e.card().rows[1], 'x');
    accepted(e.is());
  });
});

describe('5: what is typed', () => {
  it.each([
    ['Ayşe <ayse@firma.example>', address(S)], ['"Yılmaz, Ayşe" <AYSE@Firma.Example>', address(S)], ['mailto:ayse@firma.example', address(S)],
    ['@firma.example', domain('firma.example')], ['https://firma.example/x', domain('firma.example')], ['http://firma.example:8080/a@b', domain('firma.example')],
    ['bücher.example', domain('xn--bcher-kva.example')],
    ['com', null], ['a@', null], ['😀', null], [`${'a'.repeat(300)}.example`, null], ['', null], ['https://', null],
  ])('%s', (text, sender) => expect(typedSender(text)).toEqual(sender));

  it('empty is dropped, a wrong one stays in the field, one twice is one, 40 at once are 40', () => {
    const e = editor();
    const from = () => e.card().rows[0];
    expect(e.type(from(), '  ')).toMatchObject({ left: '', why: null, senders: [] });
    expect(e.type(from(), 'com')).toMatchObject({ left: 'com', why: 'sender' });
    expect(e.type(from(), 'a@')).toMatchObject({ left: 'a@', why: 'sender' });
    expect(e.type(from(), `${S}, com; AYSE@firma.example`)).toMatchObject({ left: 'com', why: 'sender' });
    expect(from()?.senders).toEqual([address(S)]);
    expect(e.type(from(), S)).toMatchObject({ left: '', why: null, senders: [] });
    const forty = Array.from({ length: 40 }, (_, i) => `k${i}@firma.example`);
    for (const between of [', ', '\n', ' ']) {
      const other = editor();
      expect(other.type(other.card().rows[0], forty.join(between))).toMatchObject({ left: '', why: null });
      expect(other.is().senders.map((s) => s.value)).toEqual(forty);
    }
  });
  it('words of a subject: as typed, once whatever the case; a lone accent is none', () => {
    const e = editor();
    e.row('subject');
    const subject = () => e.card().rows[1];
    expect(e.type(subject(), 'FATURA, fatura,  Güvenlik   uyarısı , 😀')).toMatchObject({ left: '', why: null });
    expect(subject()?.texts).toEqual(['FATURA', 'Güvenlik uyarısı', '😀']);
    expect(e.type(subject(), '\u0301')).toMatchObject({ why: 'text' });
    expect(e.type(subject(), 'x'.repeat(300))).toMatchObject({ left: '', why: null });
    expect(e.type(subject(), Array.from({ length: 60 }, (_, i) => `w${i}`).join())).toMatchObject({ why: 'values' });
    expect(subject()?.texts).toHaveLength(50);
  });
  it('a word is found in a subject whatever its case (row 4)', () => {
    const e = editor();
    e.row('subject');
    e.type(e.card().rows[1], 'FATURA');
    e.does({ type: 'drop', row: e.card().rows[0]?.key ?? '' });
    expect(evaluate(e.is(), mailFacts({ accountId: ACC, receivedAt: T, from: S, subject: 'Faturanız hazır' })).in).toBe(true);
  });
  it('a row without a value cannot be saved', () => {
    const e = editor(filter({ senders: [address(S)] }));
    e.row('size');
    expect(e.refused()).toEqual({ kind: 'empty', row: id(101) });
    e.does({ type: 'size', row: id(101), bytes: 5_000_000 });
    expect(e.refused()).toBeNull();
    expect(e.is().cards[0]?.rows[1]).toEqual({ field: 'size', larger_than: 5_000_000 });
  });
  it('people stay when the field asks for other people; a second "From" in one card is not offered', () => {
    const e = editor(filter({ senders: [address(S)] }));
    e.does({ type: 'field', row: e.card().rows[0]?.key ?? '', field: 'to_cc' });
    expect(e.is().cards.map((c) => c.rows)).toEqual([[{ field: 'to_cc', any: [address(S)] }]]);
    e.does({ type: 'field', row: e.card().rows[0]?.key ?? '', field: 'subject' });
    expect(e.card().rows[0]).toMatchObject({ senders: [], texts: [] });
    const all = ['from', 'to_cc', 'subject', 'has_attachment', 'size', 'account'];
    const from = draftOf(filter({ senders: [address(S)] })).cards[0]?.rows ?? [];
    expect(fieldsFor(from, all, false)).toEqual(all.slice(1));
    expect(fieldsFor(from, ['from', 'newsletter'], false)).toEqual([]);
  });
});

describe('7, 8: what cannot be saved', () => {
  it('7: a value in the filter and under Except, at both rows', () => {
    const e = editor(filter({ senders: [address(S)] }));
    e.does({ type: 'row', card: null, field: 'from', id: id(60) });
    e.type(e.draft.except[0], S);
    expect(e.refused()).toEqual({ kind: 'both', value: S, rows: [e.card().rows[0]?.key, id(60)] });
    // the domain beside an address of it is no contradiction: the address counts
    const f = editor(filter({ senders: [address(S)] }));
    f.does({ type: 'row', card: null, field: 'from', id: id(61) });
    f.type(f.draft.except[0], 'firma.example');
    expect(f.refused()).toBeNull();
  });
  it('8: the 501st sender stays in the field; Except counts too', () => {
    const e = editor(filter({ senders: Array.from({ length: 499 }, (_, i) => address(`k${i}@firma.example`)), except: { senders: [address('x@firma.example')], rows: [] } }));
    expect(e.refused()).toBeNull();
    expect(e.type(e.card().rows[0], 'bir@daha.example')).toMatchObject({ left: 'bir@daha.example', why: 'full', senders: [] });
    expect(e.is().senders).toHaveLength(499);
    e.does({ type: 'remove', row: e.card().rows[0]?.key ?? '', index: 0 });
    expect(e.type(e.card().rows[0], 'bir@daha.example, iki@daha.example')).toMatchObject({ left: 'iki@daha.example', why: 'full' });
    expect(e.is().senders).toHaveLength(499);
  });
  it('an account the user has no longer', () => {
    const e = editor(filter({ cards: [{ id: id(9), rows: [{ field: 'account', any: [id(77)] }] }] }));
    expect(e.refused()).toEqual({ kind: 'account', row: `${id(9)}/0` });
  });
});

describe('15: earlier mail off', () => {
  const later = (e: ReturnType<typeof editor>) => {
    e.does({ type: 'earlier', on: false });
    return e.is();
  };
  it('a new filter counts from T on', () => {
    const e = editor();
    e.type(e.card().rows[0], S);
    e.does({ type: 'row', card: null, field: 'subject', id: id(60) });
    e.type(e.draft.except[0], 'özet');
    expect(later(e)).toEqual({ version: 1, senders: [{ ...address(S), after: T }], cards: [], except: { senders: [], rows: [{ id: id(60), after: T, field: 'subject', any: ['özet'] }] } });
  });
  it('a changed card ends at T, the new one starts at T', () => {
    const rows = [{ field: 'subject' as const, any: ['fatura'] }];
    const e = editor(filter({ cards: [{ id: id(9), rows }] }));
    e.type(e.card().rows[0], 'makbuz');
    const { cards } = later(e);
    expect(cards).toEqual([{ id: id(9), before: T, rows }, { id: cards[1]?.id, after: T, rows: [{ field: 'subject', any: ['fatura', 'makbuz'] }] }]);
    expect(cards[1]?.id).not.toBe(id(9));
    accepted(e.is());
  });
  it('before T nothing changes and from T on everything does, whatever was done', () => {
    const base = filter({
      senders: [address(S), domain('limanenerji.example'), { ...address('eski@firma.example'), before: '2026-01-01T00:00:00Z' }],
      cards: [{ id: id(9), rows: [{ field: 'from', any: [domain('bulutbayi.example')] }, { field: 'subject', any: ['fatura'] }] }, { id: id(10), rows: [{ field: 'subject', any: ['rapor'] }] }],
      except: { senders: [address('reklam@limanenerji.example')], rows: [{ id: id(11), field: 'subject', any: ['özet'] }] },
    });
    const e = editor(base);
    const list = e.card(2).rows[0]?.key ?? '';
    e.does({ type: 'remove', row: list, index: 0 }); // ayse@ goes
    e.type(e.card(2).rows[0], 'yeni@baska.example');
    e.type(e.card(0).rows[1], 'makbuz');
    e.does({ type: 'dropCard', card: id(10) });
    e.does({ type: 'remove', row: e.draft.except[0]?.key ?? '', index: 0 });
    e.type(e.draft.except[1], 'davet');
    const full = e.is(); // earlier mail on
    const split = later(e);
    accepted(split);
    const mails = [
      [S, 'x'], ['a@limanenerji.example', 'özet'], ['reklam@limanenerji.example', 'x'], ['a@bulutbayi.example', 'fatura'], ['a@bulutbayi.example', 'makbuz'], ['b@c.example', 'rapor'],
      ['yeni@baska.example', 'x'], ['yeni@baska.example', 'davet'], ['a@limanenerji.example', 'x'],
    ] as const;
    let differ = 0;
    for (const [from, subject] of mails) {
      const at = (d: FolderDefinition, receivedAt: string) => evaluate(d, mailFacts({ accountId: ACC, receivedAt, from, subject })).in;
      const [before, after] = ['2026-12-29T09:19:59Z', T];
      expect([from, subject, at(split, before)]).toEqual([from, subject, at(base, before)]);
      expect([from, subject, at(split, after)]).toEqual([from, subject, at(full, after)]);
      differ += Number(at(base, before) !== at(full, after));
    }
    expect(differ).toBe(5); // ayse@, reklam@, makbuz, rapor, yeni@
  });
  it('a value that is taken away and typed again is as it was; one that had ended comes back from T on', () => {
    const ended = { ...address('eski@firma.example'), before: '2026-01-01T00:00:00Z' };
    const since = { ...address(S), after: '2026-06-01T00:00:00Z' };
    const e = editor(filter({ senders: [since, ended] }));
    const row = () => e.card().rows[0];
    e.does({ type: 'remove', row: row()?.key ?? '', index: 0 });
    e.type(row(), S);
    expect(e.is().senders).toEqual([ended, since]);
    e.type(row(), 'eski@firma.example');
    const both = later(e).senders;
    expect(both).toHaveLength(3);
    expect(both).toEqual(expect.arrayContaining([since, ended, { ...address('eski@firma.example'), after: T }]));
    e.does({ type: 'earlier', on: true });
    expect(e.is().senders.filter((s) => s.value === 'eski@firma.example')).toEqual([address('eski@firma.example')]);
  });
  it('one that had ended goes for good when it is removed', () => {
    const e = editor(filter({ senders: [address(S), { ...address('eski@firma.example'), before: '2026-01-01T00:00:00Z' }] }));
    e.does({ type: 'remove', row: e.card().rows[0]?.key ?? '', index: 1 });
    expect(later(e).senders).toEqual([address(S)]);
  });
  // docs/product/folders.md "Earlier mail": off, what was changed stays as it was for earlier mail
  describe('one that had ended stays as it was when it is changed', () => {
    const before = '2026-12-01T00:00:00Z';
    const rows = [{ field: 'subject' as const, any: ['fatura'] }];
    const at = (d: FolderDefinition, subject: string, receivedAt = '2026-11-20T00:00:00Z', from = S) => evaluate(d, mailFacts({ accountId: ACC, receivedAt, from, subject })).in;
    const replaced = (from: FolderDefinition, row: (e: ReturnType<typeof editor>) => { key: string } | undefined) => {
      const e = editor(from);
      e.type(row(e), 'makbuz');
      e.does({ type: 'remove', row: row(e)?.key ?? '', index: 0 });
      return e;
    };
    it('a card', () => {
      const base = filter({ cards: [{ id: id(9), before, rows }] });
      const e = replaced(base, (x) => x.card().rows[0]);
      expect(later(e)).toEqual(base);
      expect([at(e.is(), 'fatura'), at(e.is(), 'makbuz'), at(e.is(), 'makbuz', T)]).toEqual([true, false, false]);
      e.does({ type: 'earlier', on: true }); // then it is for earlier mail too
      expect(e.is().cards).toEqual([{ id: id(9), before, rows: [{ field: 'subject', any: ['makbuz'] }] }]);
    });
    it('a row under Except', () => {
      const base = filter({ senders: [address(S)], except: { senders: [], rows: [{ id: id(11), before, field: 'subject', any: ['fatura'] }] } });
      expect(later(replaced(base, (e) => e.draft.except[0]))).toEqual(base);
    });
    it('a card that becomes senders, and senders that become a card', () => {
      const card = filter({ cards: [{ id: id(9), before, rows: [{ field: 'from', any: [address(S)] }, ...rows] }] });
      const e = editor(card);
      e.does({ type: 'drop', row: e.card().rows[1]?.key ?? '' });
      expect(later(e)).toEqual(card);
      const list = filter({ senders: [{ ...address(S), before }] });
      const f = editor(list);
      f.row('subject');
      f.type(f.card().rows[1], 'fatura');
      expect(later(f)).toEqual(list);
    });
    // P25.10: the row or its card still stands, so its senders were changed, not removed
    describe('senders whose row asks for something else now', () => {
      const ended = { ...address(S), before };
      const list = filter({ senders: [ended] });
      const words = { field: 'subject' as const, any: ['fatura'] };
      const mail = (d: FolderDefinition, receivedAt: string, subject = 'x') => at(d, subject, receivedAt);
      const first = (e: ReturnType<typeof editor>) => e.card().rows[0]?.key ?? '';
      it('From becomes Subject: the earlier mail stays, new mail comes by the subject', () => {
        const e = editor(list);
        e.does({ type: 'field', row: first(e), field: 'subject' });
        e.type(e.card().rows[0], 'fatura');
        const d = later(e);
        expect(d).toEqual(filter({ senders: [ended], cards: [{ id: d.cards[0]?.id ?? '', after: T, rows: [words] }] }));
        expect([mail(d, '2026-11-15T00:00:00Z'), mail(d, '2026-12-15T00:00:00Z'), mail(d, '2026-12-15T00:00:00Z', 'fatura'), mail(d, T, 'fatura')]).toEqual([true, false, false, true]);
        accepted(d);
        e.does({ type: 'earlier', on: true });
        expect(e.is().senders, 'for earlier mail too').toEqual([]);
      });
      it('beside one that had not ended, and over a second field', () => {
        const e = editor(filter({ senders: [address('b@c.example'), ended] }));
        e.does({ type: 'field', row: first(e), field: 'to_cc' });
        e.does({ type: 'field', row: first(e), field: 'subject' });
        e.type(e.card().rows[0], 'fatura');
        const { senders } = later(e);
        expect(senders).toHaveLength(2);
        expect(senders).toEqual(expect.arrayContaining([ended, { ...address('b@c.example'), before: T }]));
      });
      it('under Except', () => {
        const base = filter({ senders: [domain('firma.example')], except: { senders: [ended], rows: [] } });
        const e = editor(base);
        e.does({ type: 'field', row: e.draft.except[0]?.key ?? '', field: 'subject' });
        e.type(e.draft.except[0], 'fatura');
        const d = later(e);
        expect(d.except).toEqual({ senders: [ended], rows: [{ id: d.except.rows[0]?.id, after: T, ...words }] });
      });
      it('its card stands with another row', () => {
        const e = editor(list);
        e.row('subject');
        e.type(e.card().rows[1], 'fatura');
        e.does({ type: 'drop', row: first(e) });
        expect(later(e).senders).toEqual([ended]);
        e.does({ type: 'dropCard', card: e.card().key });
        expect(e.is()).toEqual(EMPTY_DEFINITION);
      });
      it('after a question about another condition was answered', () => {
        const e = editor(filter({ senders: [ended], except: { senders: [{ ...address('b@c.example'), before }], rows: [] } }));
        e.does({ type: 'field', row: first(e), field: 'subject' });
        e.type(e.card().rows[0], 'fatura');
        e.does({ type: 'field', row: e.draft.except[0]?.key ?? '', field: 'subject' });
        e.type(e.draft.except[0], 'davet');
        const all = e.is();
        e.does({ type: 'replace', draft: redraft(e.draft, { ...all, senders: [address('yeni@baska.example')] }) });
        const d = later(e);
        expect(d.senders).toEqual([ended, { ...address('yeni@baska.example'), after: T }]);
        expect(d.except.senders).toEqual([{ ...address('b@c.example'), before }]);
      });
      it('but one whose value was removed first goes for good', () => {
        for (const field of ['subject', 'to_cc'] as const) {
          const e = editor(list);
          if (field === 'to_cc') e.does({ type: 'field', row: first(e), field });
          e.does({ type: 'remove', row: first(e), index: 0 });
          e.does({ type: 'field', row: first(e), field: 'subject' });
          e.type(e.card().rows[0], 'fatura');
          expect(later(e).senders, field).toEqual([]);
        }
      });
      it('and so does one whose row was removed after the change', () => {
        const e = editor(filter({ senders: [ended], cards: [{ id: id(9), rows }] }));
        const row = e.card(1).rows[0]?.key ?? '';
        e.does({ type: 'field', row, field: 'subject' });
        e.does({ type: 'drop', row });
        expect(later(e)).toEqual(filter({ cards: [{ id: id(9), rows }] }));
      });
    });
    // P25.11: an address typed anew is a new condition, wherever it stands; it does not bring the removed one back
    describe('a sender that was removed and stands somewhere else now', () => {
      const ended = { ...address(S), before };
      const other = address('b@c.example');
      const list = filter({ senders: [other, ended] });
      const words = { field: 'subject' as const, any: ['fatura'] };
      /** The list without the one that had ended. */
      const removed = () => {
        const e = editor(list);
        e.does({ type: 'remove', row: e.card().rows[0]?.key ?? '', index: 1 });
        return e;
      };
      const card = (e: ReturnType<typeof editor>, text: string) => {
        e.does({ type: 'card', field: 'from', id: id(50) });
        e.type(e.card(1).rows[0], text);
      };
      const gone = (e: ReturnType<typeof editor>) => {
        const d = later(e);
        accepted(d);
        expect([at(d, 'fatura'), at(d, 'x')], 'mail of November').toEqual([false, false]);
        expect(at(d, 'fatura', T), 'mail from now on').toBe(true);
        return d;
      };
      it('on a new card with a subject', () => {
        const e = removed();
        card(e, S);
        e.row('subject', id(50));
        e.type(e.card(1).rows[1], 'fatura');
        expect(gone(e)).toEqual(filter({ senders: [other], cards: [{ id: id(50), after: T, rows: [{ field: 'from', any: [address(S)] }, words] }] }));
      });
      it('on a new card of its own, and in the row it was removed from', () => {
        const [a, b] = [removed(), removed()];
        card(a, S);
        b.type(b.card().rows[0], S);
        for (const e of [a, b]) expect(gone(e)).toEqual(filter({ senders: [other, { ...address(S), after: T }] }));
      });
      it('after its whole card was removed', () => {
        const e = editor(filter({ senders: [ended] }));
        e.does({ type: 'dropCard', card: e.card().key });
        e.type(e.card().rows[0], S);
        expect(gone(e)).toEqual(filter({ senders: [{ ...address(S), after: T }] }));
      });
      it('on a new card first, then removed from the list', () => {
        const e = editor(list);
        card(e, S);
        expect(later(e).senders, 'both stand').toEqual(expect.arrayContaining([ended, { ...address(S), after: T }]));
        e.does({ type: 'remove', row: e.card().rows[0]?.key ?? '', index: 1 });
        expect(gone(e).senders).toEqual([other, { ...address(S), after: T }]);
      });
      it('under Except', () => {
        const e = editor(filter({ senders: [domain('firma.example')], except: { senders: [ended], rows: [] } }));
        e.does({ type: 'drop', row: e.draft.except[0]?.key ?? '' });
        e.does({ type: 'row', card: null, field: 'from', id: id(60) });
        e.type(e.draft.except[0], S);
        expect(later(e).except).toEqual({ senders: [{ ...address(S), after: T }], rows: [] });
        e.does({ type: 'field', row: id(60), field: 'to_cc' });
        expect(later(e).except).toEqual({ senders: [], rows: [{ id: id(60), after: T, field: 'to_cc', any: [address(S)] }] });
      });
      it('also after a question about another condition was answered; one that was not removed stays', () => {
        const answered = (e: ReturnType<typeof editor>) => {
          const all = e.is();
          e.does({ type: 'replace', draft: redraft(e.draft, { ...all, senders: [...all.senders, address('yeni@baska.example')] }) });
          return e;
        };
        const e = removed();
        card(e, S);
        expect(gone(answered(e)).senders).not.toContainEqual(ended);
        const f = removed();
        card(f, S);
        f.row('subject', id(50));
        f.type(f.card(1).rows[1], 'fatura');
        expect(gone(answered(f)).senders).not.toContainEqual(ended);
        const stays = editor(list);
        stays.type(stays.card().rows[0], S);
        expect(later(answered(stays)).senders).toContainEqual(ended);
      });
    });
    // P25 review r1: the answer leaves every condition what it was; the same address in another one does not make it stand for the old entry
    describe('an answered question gives no condition the ended sender of another one', () => {
      const ended = { ...address(S), before };
      const other = address('b@c.example');
      const list = filter({ senders: [ended] });
      const november = (d: FolderDefinition, subject = 'fatura') => at(d, subject, '2026-11-15T00:00:00Z');
      const answer = (e: ReturnType<typeof editor>, senders: FolderDefinition['senders'] = []) => {
        const all = e.is();
        e.does({ type: 'replace', draft: redraft(e.draft, { ...all, senders: [...all.senders, ...senders], except: { ...all.except, senders: [...all.except.senders, address('yeni@baska.example')] } }) });
      };
      const typedAnew = (e: ReturnType<typeof editor>) => {
        e.does({ type: 'card', field: 'from', id: id(50) });
        e.type(e.draft.cards.find((c) => c.id === id(50))?.rows[0], S);
      };
      const toSubject = (e: ReturnType<typeof editor>) => {
        e.does({ type: 'field', row: e.card().rows[0]?.key ?? '', field: 'subject' });
        e.type(e.card().rows[0], 'davet');
      };
      it.each([true, false])('typed anew on a card with a size, answered: %s', (asked) => {
        const e = editor(list);
        toSubject(e);
        typedAnew(e);
        e.row('size', id(50));
        e.does({ type: 'size', row: e.card(1).rows[1]?.key ?? '', bytes: 5 });
        if (asked) answer(e);
        const first = e.card().key;
        expect(later(e).senders, 'the first card stands').toEqual([ended]);
        e.does({ type: 'dropCard', card: first });
        const d = later(e);
        expect(d.senders).toEqual([]);
        expect(d.cards).toMatchObject([{ id: id(50), after: T }]);
        accepted(d);
      });
      it('typed anew in the list, while the card that has it asks for a subject too', () => {
        const e = editor(list);
        e.row('subject');
        e.type(e.card().rows[1], 'fatura');
        typedAnew(e);
        const first = e.card().key;
        answer(e);
        expect(november(later(e))).toBe(true);
        e.does({ type: 'dropCard', card: first });
        expect(later(e).senders).toEqual([{ ...address(S), after: T }]);
      });
      it('under Except', () => {
        const e = editor(filter({ senders: [domain('firma.example')], except: { senders: [ended], rows: [] } }));
        const row = e.draft.except[0]?.key ?? '';
        e.does({ type: 'field', row, field: 'subject' });
        e.type(e.draft.except[0], 'davet');
        e.does({ type: 'row', card: null, field: 'from', id: id(60) });
        e.type(e.draft.except[1], S);
        answer(e);
        e.does({ type: 'drop', row: e.draft.except.find((r) => r.field === 'subject')?.key ?? '' });
        expect(later(e).except.senders).toEqual(expect.not.arrayContaining([ended]));
      });
      it('a card that became one for each time: each stands for its own senders', () => {
        const split = () => {
          const e = editor(filter({ senders: [other, ended] }));
          e.row('subject');
          e.type(e.card().rows[1], 'fatura');
          answer(e);
          expect(e.draft.cards).toHaveLength(2);
          return e;
        };
        const [a, b] = [split(), split()];
        a.does({ type: 'dropCard', card: a.card(0).key });
        expect(later(a).senders, 'the one of the ended sender stands').toContainEqual(ended);
        b.does({ type: 'dropCard', card: b.card(1).key });
        expect(later(b).senders, 'it was removed').not.toContainEqual(ended);
      });
      it('a list whose row asked for something else in between keeps what it stood for', () => {
        const e = editor(list);
        toSubject(e);
        e.does({ type: 'field', row: e.card().rows[0]?.key ?? '', field: 'from' });
        e.type(e.card().rows[0], 'b@c.example');
        answer(e);
        expect(later(e).senders).toContainEqual(ended);
      });
      // P25.15: a row stands for an ended sender by its value, or because it had it before; only the value takes it away
      describe('two lists that became one row keep which condition had it', () => {
        /** The row that had the ended sender asks for somebody else now; the same address is typed anew on a card of its own. */
        const two = () => {
          const e = editor(list);
          toSubject(e);
          e.does({ type: 'field', row: e.card().rows[0]?.key ?? '', field: 'from' });
          e.type(e.card().rows[0], 'b@c.example');
          typedAnew(e);
          return e;
        };
        const remove = (e: ReturnType<typeof editor>, value: string, rows = e.draft.cards.flatMap((c) => c.rows)) => {
          const row = rows.find((r) => r.senders.some((s) => s.value === value));
          e.does({ type: 'remove', row: row?.key ?? '', index: row?.senders.findIndex((s) => s.value === value) ?? -1 });
        };
        it.each([0, 1, 2])('the new one is removed after %i answers: the ended one stays', (answers) => {
          const e = two();
          for (let i = 0; i < answers; i++) answer(e);
          if (answers > 0) expect(e.draft.cards, 'one row').toHaveLength(1);
          expect(later(e).senders).toContainEqual(ended);
          remove(e, S);
          const d = later(e);
          expect(d.senders).toEqual([ended, { ...other, after: T }]);
          expect([november(d), at(d, 'x', T)]).toEqual([true, false]);
          accepted(d);
        });
        it('the other one is removed: both of the address stay; the whole card: none', () => {
          const [a, b] = [two(), two()];
          for (const e of [a, b]) answer(e);
          remove(a, 'b@c.example');
          expect(later(a).senders).toEqual([ended, { ...address(S), after: T }]);
          b.does({ type: 'dropCard', card: b.card().key });
          expect(later(b).senders).toEqual([]);
        });
        it('the answer takes the new one out: the ended one stays', () => {
          const e = two();
          e.does({ type: 'replace', draft: redraft(e.draft, filter({ senders: [other] })) });
          expect(later(e).senders).toEqual([ended, { ...other, after: T }]);
        });
        it('the value that had it is removed after an answer: it is gone', () => {
          const e = editor(filter({ senders: [other, ended] }));
          e.does({ type: 'card', field: 'from', id: id(50) });
          e.type(e.card(1).rows[0], 'c@c.example');
          answer(e);
          remove(e, S);
          expect(later(e).senders).toEqual([other, { ...address('c@c.example'), after: T }]);
        });
        it('two rows under Except', () => {
          const e = editor(filter({ senders: [domain('firma.example')], except: { senders: [ended], rows: [] } }));
          const row = e.draft.except[0]?.key ?? '';
          e.does({ type: 'field', row, field: 'subject' });
          e.does({ type: 'field', row, field: 'from' });
          e.type(e.draft.except[0], 'b@c.example');
          e.does({ type: 'row', card: null, field: 'from', id: id(60) });
          e.type(e.draft.except[1], S);
          answer(e);
          expect(e.draft.except).toHaveLength(1);
          remove(e, S, [...e.draft.except]);
          const { senders } = later(e).except;
          expect(senders).toContainEqual(ended);
          expect(senders).not.toContainEqual({ ...address(S), after: T });
        });
        it('without an answer: typed anew in the very row that asked for something else, and in what is left of its card', () => {
          const e = editor(list);
          toSubject(e);
          e.does({ type: 'field', row: e.card().rows[0]?.key ?? '', field: 'from' });
          e.type(e.card().rows[0], `b@c.example, ${S}`);
          remove(e, S);
          expect(later(e).senders).toEqual([ended, { ...other, after: T }]);
          const f = editor(list);
          toSubject(f);
          f.row('from');
          f.type(f.card().rows[1], `b@c.example, ${S}`);
          f.does({ type: 'drop', row: f.card().rows[0]?.key ?? '' });
          remove(f, S);
          expect(later(f).senders).toEqual([ended, { ...other, after: T }]);
        });
        it.each([false, true])('a value in the second row of a card, answered: %s: it goes with that value', (asked) => {
          const e = editor(list);
          const saved = filter({ cards: [{ id: id(50), rows: [{ field: 'subject', any: ['fatura'] }, { field: 'from', any: [address(S), other] }] }] });
          e.does({ type: 'replace', draft: draftOf(saved, list) });
          if (asked) answer(e);
          expect(later(e).senders).toEqual([ended]);
          remove(e, S);
          expect(later(e).senders).toEqual([]);
        });
        it.each([false, true])('on a card with more rows its value goes on deciding, answered: %s', (asked) => {
          const e = editor(list);
          e.type(e.card().rows[0], 'b@c.example');
          e.row('subject');
          e.type(e.card().rows[1], 'fatura');
          e.does({ type: 'field', row: e.card().rows[0]?.key ?? '', field: 'to_cc' });
          if (asked) answer(e);
          expect(later(e).senders).toEqual([ended]);
          remove(e, S);
          expect(later(e).senders).toEqual([]);
        });
      });
      it('a sender the answer takes out is gone', () => {
        const e = editor(filter({ senders: [other, ended] }));
        e.does({ type: 'replace', draft: redraft(e.draft, filter({ senders: [other] })) });
        expect(later(e).senders).toEqual([other]);
      });
    });
    it('but a card that is removed goes for good', () => {
      const e = editor(filter({ senders: [address(S)], cards: [{ id: id(9), before, rows }] }));
      e.does({ type: 'dropCard', card: id(9) });
      expect(later(e)).toEqual(filter({ senders: [address(S)] }));
    });
  });
});

describe('14: "Don\'t let in"', () => {
  const refuse = (from: FolderDefinition, listed: boolean) => {
    const e = editor(from);
    e.does({ type: 'refuse', sender: address(S), listed, id: id(70) });
    accepted(e.is());
    return e;
  };
  it('puts the address under Except', () => {
    const e = refuse(filter({ senders: [domain('firma.example')] }), false);
    expect(e.is()).toEqual(filter({ senders: [domain('firma.example')], except: { senders: [address(S)], rows: [] } }));
    e.does({ type: 'refuse', sender: address(S), listed: false, id: id(71) });
    expect(e.is().except.senders).toHaveLength(1);
  });
  it('takes an address out of the list that let the message in', () => {
    expect(refuse(filter({ senders: [address(S), address('mehmet@firma.example')] }), true).is()).toEqual(filter({ senders: [address('mehmet@firma.example')] }));
    expect(refuse(filter({ senders: [address(S)] }), true).is()).toEqual(EMPTY_DEFINITION);
  });
  it('and does both when something else would still let the sender in', () => {
    expect(refuse(filter({ senders: [address(S), domain('firma.example')] }), true).is())
      .toEqual(filter({ senders: [domain('firma.example')], except: { senders: [address(S)], rows: [] } }));
  });
});
