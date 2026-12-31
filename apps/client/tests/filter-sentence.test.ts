// SPDX-License-Identifier: AGPL-3.0-only
// P25.08 row 2: the sentence of a filter in both languages. The first one is the example of docs/product/folders.md ("The filter").
import { describe, expect, it } from 'vitest';
import '../src/i18n/all';
import { type Locale, type MessageKey, type Params, translate } from '../src/i18n';
import { changeDraft, definitionOf, draftOf, takeText } from '../src/features/folders/filterDraft';
import { type SentenceWords, entryParts, lineParts, lineSteps, partsText, sentenceParts } from '../src/features/folders/FilterSentence';
import { type FolderDefinition, EMPTY_DEFINITION, definitionText, evaluate, mailFacts, parseDefinition } from '../src/store/folderFilter';

const T = '2026-12-29T09:20:00Z';
const id = (n: number) => `0193d3c2-7a10-7000-8000-${String(n).padStart(12, '0')}`;
const words = (locale: Locale): SentenceWords => ({
  locale, t: (key: MessageKey, params?: Params) => translate(locale, key, params), accountName: (a) => (a === id(1) ? 'deniz@kuzey.example' : undefined),
});
const say = (d: FolderDefinition) => (['en', 'tr'] as const).map((l) => partsText(sentenceParts(words(l), d)));
const filter = (over: Partial<FolderDefinition>): FolderDefinition => ({ ...EMPTY_DEFINITION, ...over });
const domain = (value: string) => ({ kind: 'domain' as const, value });
const address = (value: string) => ({ kind: 'address' as const, value });

describe('2: the example of the product document', () => {
  /** From two domains and a subject with either word; or else from accounting; except a subject. Built as a user builds it. */
  const built = () => {
    let d = draftOf(EMPTY_DEFINITION);
    const type = (row: string, text: string) => { const v = takeText(d, row, text); d = changeDraft(d, { type: 'values', row, senders: v.senders, texts: v.texts }); };
    type(d.cards[0]?.rows[0]?.key ?? '', 'bulutbayi.example, limanenerji.example');
    d = changeDraft(d, { type: 'row', card: d.cards[0]?.key ?? '', field: 'subject', id: id(20) });
    type(id(20), 'fatura, makbuz');
    d = changeDraft(d, { type: 'card', field: 'from', id: id(21) });
    type(`${id(21)}/0`, 'muhasebe@firma.example');
    d = changeDraft(d, { type: 'row', card: null, field: 'subject', id: id(22) });
    type(id(22), 'güvenlik uyarısı');
    return definitionOf(d, T);
  };
  it('the definition is the one the contract would hold', () => {
    const d = built();
    expect(parseDefinition(definitionText(d))).toMatchObject({ editable: true, text: definitionText(d) });
    expect(d).toEqual({
      version: 1, senders: [address('muhasebe@firma.example')],
      cards: [{ id: d.cards[0]?.id, rows: [{ field: 'from', any: [domain('bulutbayi.example'), domain('limanenerji.example')] }, { field: 'subject', any: ['fatura', 'makbuz'] }] }],
      except: { senders: [], rows: [{ id: id(22), field: 'subject', any: ['güvenlik uyarısı'] }] },
    });
  });
  it.each([
    ['a@bulutbayi.example', 'FATURANIZ', true], ['a@mail.limanenerji.example', 'Makbuz', true], ['a@bulutbayi.example', 'Merhaba', false], ['muhasebe@firma.example', 'Merhaba', true],
    ['ayse@firma.example', 'Fatura', false], ['a@bulutbayi.example', 'Fatura: Güvenlik uyarısı', false], ['muhasebe@firma.example', 'güvenlik uyarısı', false],
  ])('%s, "%s": %s', (from, subject, is) => {
    expect(evaluate(built(), mailFacts({ accountId: id(1), receivedAt: T, from, subject })).in).toBe(is);
  });
  it('the sentence', () => {
    expect(say(built())).toEqual([
      'From bulutbayi.example or limanenerji.example and subject contains "fatura" or "makbuz"; or else from muhasebe@firma.example; except subject contains "güvenlik uyarısı".',
      'Göndereni bulutbayi.example veya limanenerji.example olan ve konusunda "fatura" veya "makbuz" geçen; ya da göndereni muhasebe@firma.example olan iletiler; konusunda "güvenlik uyarısı" geçen iletiler hariç.',
    ]);
  });
});

describe('the sentence', () => {
  it.each<[string, FolderDefinition, string, string]>([
    ['no filter', EMPTY_DEFINITION, 'No filter. Only messages you move here stay in this folder.', 'Filtre yok. Klasörde yalnız taşıdığınız iletiler durur.'],
    ['a value begins with its own letter', filter({ senders: [address('ibrahim@firma.example')] }), 'From ibrahim@firma.example.', 'Göndereni ibrahim@firma.example olan iletiler.'],
    ['only new mail', filter({ senders: [{ ...domain('firma.example'), after: '2026-12-29T12:00:00Z' }] }), 'From firma.example since Dec 29, 2026.', '29 Ara 2026 tarihinden beri göndereni firma.example olan iletiler.'],
    ['ended', filter({ senders: [address('a@firma.example'), { ...address('b@firma.example'), before: '2026-12-29T12:00:00Z' }] }),
      'From a@firma.example; or else from b@firma.example until Dec 29, 2026.', 'Göndereni a@firma.example olan; ya da 29 Ara 2026 tarihine kadar göndereni b@firma.example olan iletiler.'],
    ['the other fields', filter({ cards: [{ id: id(9), rows: [{ field: 'to_cc', any: [address('ben+shop@firma.example')] }, { field: 'has_attachment', is: true }, { field: 'size', larger_than: 5_000_000 }, { field: 'account', any: [id(1), id(2)] }] }] }),
      'To or cc ben+shop@firma.example and has an attachment and larger than 5 MB and in the account deniz@kuzey.example or an account you no longer have.',
      'Alıcısı ben+shop@firma.example olan ve eki olan ve boyutu 5 MB üstünde olan ve deniz@kuzey.example veya artık sizde olmayan bir hesap hesabına gelen iletiler.'],
    ['P26.20, 5: an address and a domain in one condition', filter({ senders: [address('a@firma.example'), domain('liman.example')] }), 'From a@firma.example or liman.example.', 'Göndereni a@firma.example veya liman.example olan iletiler.'],
    ['many senders are counted', filter({ senders: Array.from({ length: 500 }, (_, i) => address(`k${i}@firma.example`)) }),
      'From k0@firma.example, k1@firma.example, k2@firma.example, k3@firma.example or 496 more.', 'Göndereni k0@firma.example, k1@firma.example, k2@firma.example, k3@firma.example veya 496 tane daha olan iletiler.'],
  ])('%s', (_, d, en, tr) => expect(say(d)).toEqual([en, tr]));

  it('a value is a part of its own, whatever it holds', () => {
    const d = filter({ cards: [{ id: id(9), rows: [{ field: 'subject', any: ['{values} <b>x</b> or'] }] }] });
    expect(sentenceParts(words('en'), d).filter((p) => p.value)).toEqual([{ value: true, text: '"{values} <b>x</b> or"' }]);
  });
  it('a filter from a newer app is told as far as it is known', () => {
    const { definition, editable } = parseDefinition(JSON.stringify({ version: 1, senders: [address('a@firma.example')], cards: [{ id: id(9), rows: [{ field: 'newsletter', is: true }, { field: 'subject', any: ['x'] }] }], except: { senders: [], rows: [] } }));
    expect(editable).toBe(false);
    expect(say(definition)[0]).toBe('Something this version doesn\'t know and subject contains "x"; or else from a@firma.example.');
  });
  it('one entry, for a question about it', () => {
    const text = (e: Parameters<typeof entryParts>[1]) => partsText(entryParts(words('en'), e));
    expect(text([])).toBe('removed');
    expect(text([{ sender: address('a@firma.example') }])).toBe('from a@firma.example');
    expect(text([{ except_sender: address('a@firma.example') }])).toBe('except from a@firma.example');
  });
});

/** P26.16: the line under a folder's title. Texts: docs/product/folders.md "Folder page, strip and row"; order of the steps: p26-walkthrough-fixes.md. */
describe('P26.16: the filter line', () => {
  const line = (d: FolderDefinition, step: number, l: Locale = 'en') => partsText(lineParts(words(l), d, step));
  const all = (d: FolderDefinition, l: Locale = 'en') => Array.from({ length: lineSteps(d) }, (_, i) => line(d, i, l));
  const from = (...values: string[]) => ({ field: 'from' as const, any: values.map(address) });
  const subject = (...any: string[]) => ({ field: 'subject' as const, any });
  const four = filter({ senders: ['a', 'b', 'c', 'd'].map((x) => address(`${x}@firma.example`)) });

  it('1: begins with the field, leaves out one whole value after the other and counts them', () => {
    expect(line(four, 2)).toBe('From: a@firma.example, b@firma.example or 2 more');
    expect(all(four)).toEqual([
      'From: a@firma.example, b@firma.example, c@firma.example or d@firma.example', 'From: a@firma.example, b@firma.example, c@firma.example or 1 more',
      'From: a@firma.example, b@firma.example or 2 more', 'From: a@firma.example or 3 more',
    ]);
    expect(line(four, 2, 'tr')).toBe('Gönderen: a@firma.example, b@firma.example veya 2 tane daha');
    expect([line(four, 99), line(four, -1)]).toEqual([line(four, 3), line(four, 0)]); // never beyond the ends
  });
  it('2: 500 senders end with 499 more; one stands alone; no filter is said as before', () => {
    const many = filter({ senders: Array.from({ length: 500 }, (_, i) => address(`k${i}@firma.example`)) });
    expect([lineSteps(many), line(many, 499), line(many, 498)]).toEqual([500, 'From: k0@firma.example or 499 more', 'From: k0@firma.example, k1@firma.example or 498 more']);
    expect(all(filter({ senders: [address('a@firma.example')] }))).toEqual(['From: a@firma.example']);
    expect(all(EMPTY_DEFINITION)).toEqual(['No filter. Only messages you move here stay in this folder.']);
    expect(all(EMPTY_DEFINITION, 'tr')).toEqual(['Filtre yok. Klasörde yalnız taşıdığınız iletiler durur.']);
  });
  it('3: first the condition that names most, then groups from the end, then the exception, then conditions of the first group; numbers only at the very end', () => {
    const d = filter({
      cards: [{ id: id(9), rows: [from('a@x.example', 'b@x.example', 'c@x.example'), subject('fatura', 'makbuz')] }], senders: [address('d@x.example'), address('e@x.example')],
      except: { senders: [], rows: [{ id: id(8), ...subject('reklam') }] },
    });
    expect(all(d)).toEqual([
      'From: a@x.example, b@x.example or c@x.example and Subject: "fatura" or "makbuz"; or else From: d@x.example or e@x.example · Except: "reklam"',
      'From: a@x.example, b@x.example or 1 more and Subject: "fatura" or "makbuz"; or else From: d@x.example or e@x.example · Except: "reklam"',
      'From: a@x.example, b@x.example or 1 more and Subject: "fatura" or "makbuz"; or else From: d@x.example or 1 more · Except: "reklam"',
      'From: a@x.example, b@x.example or 1 more and Subject: "fatura" or 1 more; or else From: d@x.example or 1 more · Except: "reklam"',
      'From: a@x.example or 2 more and Subject: "fatura" or 1 more; or else From: d@x.example or 1 more · Except: "reklam"',
      'From: a@x.example or 2 more and Subject: "fatura" or 1 more and 1 more group · Except: "reklam"',
      'From: a@x.example or 2 more and Subject: "fatura" or 1 more and 1 more group · Except: 1 condition',
      'From: a@x.example or 2 more and 1 more condition and 1 more group · Except: 1 condition',
      '2 groups · Except: 1 condition',
    ]);
    expect(all(d, 'tr').slice(-2)).toEqual(['Gönderen: a@x.example veya 2 tane daha ve 1 koşul daha ve 1 grup daha · Hariç: 1 koşul', '2 grup · Hariç: 1 koşul']);
  });
  it('4: 16 groups with 8 conditions and 8 exceptions end with counts that are right', () => {
    const cards = Array.from({ length: 16 }, (_, i) => ({ id: id(100 + i), rows: Array.from({ length: 8 }, () => from(`g${i}@x.example`, 'b@x.example')) }));
    const d = filter({ cards, except: { senders: [], rows: Array.from({ length: 8 }, (_, i) => ({ id: id(200 + i), ...subject(`w${i}`) })) } });
    expect(line(d, lineSteps(d) - 1)).toBe('16 groups · Except: 8 conditions');
    expect(line(d, lineSteps(d) - 2)).toBe('From: g0@x.example or 1 more and 7 more conditions and 15 more groups · Except: 8 conditions');
    // every step says of every group and of the exception that it is there
    for (const [i, text] of all(d).slice(0, -1).entries()) {
      const groups = text.split('; or else ').length + Number(/and (\d+) more groups?/.exec(text)?.[1] ?? 0);
      expect([i, groups, text.includes(' · Except: ')]).toEqual([i, 16, true]);
    }
  });
  it('6: conditions without values, size, account and times', () => {
    const d = filter({
      cards: [{ id: id(9), rows: [{ field: 'has_attachment', is: true }, { field: 'size', larger_than: 5_000_000 }, { field: 'account', any: [id(1), id(2)] }], after: '2026-12-01T12:00:00Z' }],
      senders: [{ ...address('a@x.example'), before: '2026-12-05T12:00:00Z' }, { ...address('b@x.example'), after: '2026-12-01T12:00:00Z', before: '2026-12-05T12:00:00Z' }],
      except: { senders: [address('c@x.example')], rows: [{ id: id(8), field: 'to_cc', any: [address('d@x.example')] }, { id: id(7), field: 'has_attachment', is: false }] },
    });
    expect(line(d, 0)).toBe('Has attachment and Larger than 5 MB and Account: deniz@kuzey.example or an account you no longer have (since Dec 1, 2026); or else From: a@x.example (until Dec 5, 2026); '
      + 'or else From: b@x.example (from Dec 1, 2026 until Dec 5, 2026) · Except: c@x.example, To or Cc: d@x.example or No attachment');
    expect(line(d, 0, 'tr')).toBe('Ek var ve 5 MB üstü ve Hesap: deniz@kuzey.example veya artık sizde olmayan bir hesap (1 Ara 2026 tarihinden beri); ya da Gönderen: a@x.example (5 Ara 2026 tarihine kadar); '
      + 'ya da Gönderen: b@x.example (1 Ara 2026 ile 5 Ara 2026 arasında) · Hariç: c@x.example, Kime ya da Bilgi: d@x.example veya Ek yok');
  });
  it('a filter of exceptions only, and one from a newer app', () => {
    expect(all(filter({ except: { senders: [address('a@x.example'), address('b@x.example')], rows: [] } }))).toEqual(['Except: a@x.example or b@x.example', 'Except: a@x.example or 1 more']);
    expect(all(filter({ except: { senders: [address('a@x.example')], rows: [{ id: id(8), ...subject('x') }] } })).at(-1)).toBe('Except: 2 conditions');
    expect(all(filter({ cards: [{ id: id(9), rows: [subject('x'), from('a@x.example')] }] })).at(-1)).toBe('2 conditions');
    const { definition } = parseDefinition(JSON.stringify({ version: 1, senders: [address('a@x.example')], cards: [{ id: id(9), rows: [{ field: 'newsletter', is: true }] }], except: { senders: [], rows: [] } }));
    expect(line(definition, 0)).toBe('Something this version doesn\'t know; or else From: a@x.example');
  });
  it('9: a value stays one part and plain, whatever it holds', () => {
    const d = filter({ cards: [{ id: id(9), rows: [subject('<b>{count}</b>', '\u05e9\u05dc\u05d5\u05dd or')] }] });
    expect(lineParts(words('en'), d, 0).filter((p) => p.value).map((p) => p.text)).toEqual(['"<b>{count}</b>"', '"\u05e9\u05dc\u05d5\u05dd or"']);
  });
});
