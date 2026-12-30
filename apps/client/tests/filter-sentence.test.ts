// SPDX-License-Identifier: AGPL-3.0-only
// P25.08 row 2: the sentence of a filter in both languages. The first one is the example of docs/product/folders.md ("The filter").
import { describe, expect, it } from 'vitest';
import '../src/i18n/all';
import { type Locale, type MessageKey, type Params, translate } from '../src/i18n';
import { changeDraft, definitionOf, draftOf, takeText } from '../src/features/folders/filterDraft';
import { type SentenceWords, entryParts, partsText, sentenceParts } from '../src/features/folders/FilterSentence';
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
      'bulutbayi.example veya limanenerji.example adresinden gelen ve konusunda "fatura" veya "makbuz" geçen; ya da muhasebe@firma.example adresinden gelen iletiler; konusunda "güvenlik uyarısı" geçen iletiler hariç.',
    ]);
  });
});

describe('the sentence', () => {
  it.each<[string, FolderDefinition, string, string]>([
    ['no filter', EMPTY_DEFINITION, 'No filter. Only messages you move here stay in this folder.', 'Filtre yok. Klasörde yalnız taşıdığınız iletiler durur.'],
    ['a value begins with its own letter', filter({ senders: [address('ibrahim@firma.example')] }), 'From ibrahim@firma.example.', 'ibrahim@firma.example adresinden gelen iletiler.'],
    ['only new mail', filter({ senders: [{ ...domain('firma.example'), after: '2026-12-29T12:00:00Z' }] }), 'From firma.example since Dec 29, 2026.', '29 Ara 2026 tarihinden beri firma.example adresinden gelen iletiler.'],
    ['ended', filter({ senders: [address('a@firma.example'), { ...address('b@firma.example'), before: '2026-12-29T12:00:00Z' }] }),
      'From a@firma.example; or else from b@firma.example until Dec 29, 2026.', 'a@firma.example adresinden gelen; ya da 29 Ara 2026 tarihine kadar b@firma.example adresinden gelen iletiler.'],
    ['the other fields', filter({ cards: [{ id: id(9), rows: [{ field: 'to_cc', any: [address('ben+shop@firma.example')] }, { field: 'has_attachment', is: true }, { field: 'size', larger_than: 5_000_000 }, { field: 'account', any: [id(1), id(2)] }] }] }),
      'To or cc ben+shop@firma.example and has an attachment and larger than 5 MB and in the account deniz@kuzey.example or an account you no longer have.',
      'ben+shop@firma.example adresine gönderilen ve eki olan ve boyutu 5 MB üstünde olan ve deniz@kuzey.example veya artık sizde olmayan bir hesap hesabına gelen iletiler.'],
    ['many senders are counted', filter({ senders: Array.from({ length: 500 }, (_, i) => address(`k${i}@firma.example`)) }),
      'From k0@firma.example, k1@firma.example, k2@firma.example, k3@firma.example or 496 more.', 'k0@firma.example, k1@firma.example, k2@firma.example, k3@firma.example veya 496 tane daha adresinden gelen iletiler.'],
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
