// SPDX-License-Identifier: AGPL-3.0-only
// P10.05 acceptance — custom smart boxes UI (UX-07, E10). Expected behaviour from docs/product/smart-boxes.md §4.4
// (a natural-language label description scored by the decision model; preview on existing mail and explicit
// confirmation before saving; partial coverage shown; ambiguous descriptions lead to a clarification step with
// examples; `view_only` is the only action), contracts/box-schema box-definition.v1 (name ≤ 80, label ≤ 300 characters,
// min_score 0–1, required keys, no other keys), the /v1/smart-boxes contract (P10.04: an edit carries version + 1, a
// stale edit is conflict, an unusable label is invalid_policy `label_unusable`) and UX-07 (explanation, correction,
// drag reorder):
//   * the definition built from what the user typed satisfies the contract and holds the trimmed text;
//   * empty / too long input is refused on the device, counted in characters of any script (not UTF-16 units);
//   * a correction is version + 1 with the new text and keeps the stored cut-off, further labels and filters;
//   * backend refusals are told apart (label_unusable, invalid, stale, gone, failed);
//   * the user's box order survives new, deleted and foreign boxes;
//   * the preview explains the box and each score as an estimate, shows partial coverage and the clarification step
//     with examples, in English and Turkish.
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BoxPreviewPanel, type BoxPreviewPanelProps } from '../src/features/boxes/SmartBoxes';
import { ApiError, type SmartBox, type SmartBoxPreview } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { checkBoxInput, moveBox, orderBoxes, readBoxOrder } from '../src/store/smartBoxes';
import {
  DEFAULT_MIN_SCORE, SmartBoxError, buildDefinition, createSmartBoxSource, editDefinition, readBox, type SmartBoxApi,
} from '../src/sync/smartBoxes';

const schema = JSON.parse(readFileSync(new URL('../../../contracts/box-schema/box-definition.v1.schema.json', import.meta.url), 'utf8')) as {
  required: string[];
  properties: Record<string, { maxLength?: number; items?: { required?: string[]; properties?: Record<string, { maxLength?: number }> } }>;
  additionalProperties: boolean;
};

const stored = (definition: Record<string, unknown>, over: Partial<SmartBox> = {}): SmartBox => ({
  id: 'box-1', name: String(definition.name), version: Number(definition.version), status: 'draft', definition: JSON.stringify(definition), ...over,
});

describe('box definition from natural language', () => {
  it('builds a version-1 view_only definition that satisfies the box-definition.v1 contract', () => {
    const d = buildDefinition({ name: '  Müşteri faturaları ', description: '\tÖdemem gereken müşteri faturaları\n' });
    expect(d).toEqual({
      name: 'Müşteri faturaları', version: 1, action: 'view_only',
      semantic: [{ label: 'Ödemem gereken müşteri faturaları', min_score: DEFAULT_MIN_SCORE }],
    });
    for (const key of schema.required) expect(d).toHaveProperty(key);
    expect(schema.additionalProperties).toBe(false);
    for (const key of Object.keys(d)) expect(Object.keys(schema.properties)).toContain(key);
    expect(Object.keys((d.semantic as object[])[0] ?? {}).sort()).toEqual([...(schema.properties.semantic?.items?.required ?? [])].sort());
    expect(DEFAULT_MIN_SCORE).toBeGreaterThanOrEqual(0);
    expect(DEFAULT_MIN_SCORE).toBeLessThanOrEqual(1);
  });

  it('refuses empty and too long input on the device, counting characters of any script', () => {
    expect(schema.properties.name?.maxLength).toBe(80);
    expect(schema.properties.semantic?.items?.properties?.label?.maxLength).toBe(300);
    expect(checkBoxInput({ name: '   ', description: '\n' })).toEqual(['name_empty', 'description_empty']);
    expect(checkBoxInput({ name: 'a'.repeat(81), description: 'b'.repeat(301) })).toEqual(['name_too_long', 'description_too_long']);
    // 80 emoji are 160 UTF-16 units but 80 characters: accepted; 300 Turkish/Japanese characters likewise
    expect(checkBoxInput({ name: '📦'.repeat(80), description: 'ğ'.repeat(150) + '請求'.repeat(75) })).toEqual([]);
    expect(checkBoxInput({ name: '📦'.repeat(81), description: 'x' })).toEqual(['name_too_long']);
    expect(() => buildDefinition({ name: '', description: 'x' })).toThrow(SmartBoxError);
  });

  it('a correction is version + 1 with the new text and keeps the cut-off, further labels, filters and sort', () => {
    const box = readBox(stored({
      name: 'Invoices', version: 4, action: 'view_only',
      semantic: [{ label: 'customer invoices', min_score: 0.65 }, { label: 'müşteri faturaları', min_score: 0.7 }],
      filters: { all: [{ field: 'received_at', op: 'last_days', value: 30 }] },
      sort: [{ field: 'score', direction: 'desc' }],
    }, { version: 4 }));
    expect(editDefinition(box, { name: 'Bills ', description: ' unpaid bills from customers' })).toEqual({
      name: 'Bills', version: 5, action: 'view_only',
      semantic: [{ label: 'unpaid bills from customers', min_score: 0.65 }, { label: 'müşteri faturaları', min_score: 0.7 }],
      filters: { all: [{ field: 'received_at', op: 'last_days', value: 30 }] },
      sort: [{ field: 'score', direction: 'desc' }],
    });
  });

  it('never guesses a definition it cannot read', () => {
    expect(() => readBox({ id: 'b', name: 'x', version: 1, status: 'draft', definition: '{not json' })).toThrow(SmartBoxError);
    expect(() => readBox({ id: 'b', name: 'x', version: 1, status: 'draft', definition: '{"semantic":[]}' })).toThrow(SmartBoxError);
    expect(() => readBox({ id: 'b', name: 'x', version: 1, status: 'draft', definition: '{"semantic":[{"label":1,"min_score":0.5}]}' })).toThrow(SmartBoxError);
  });
});

describe('smart box source (/v1/smart-boxes)', () => {
  const apiError = (status: number, code: ConstructorParameters<typeof ApiError>[0]['code'], message: string) =>
    new ApiError({ status, code, message, retryable: false, requestId: 'r', retryAfterSeconds: undefined });

  function fake(fail?: Error) {
    const calls: { op: string; o: unknown }[] = [];
    const def = { name: 'Invoices', version: 1, semantic: [{ label: 'customer invoices', min_score: 0.8 }], action: 'view_only' };
    const answer = (op: string) => async (o: unknown) => {
      calls.push({ op, o });
      if (fail) throw fail;
      if (op === 'delete') return { id: 'box-1' };
      if (op === 'list') return { boxes: [stored(def)] };
      if (op === 'update') return stored({ ...def, version: 2 }, { status: 'active' });
      return stored(def);
    };
    const api = {
      listSmartBoxes: answer('list'), createSmartBox: answer('create'), updateSmartBox: answer('update'),
      deleteSmartBox: answer('delete'), previewSmartBox: answer('preview'),
    } as unknown as SmartBoxApi;
    let n = 0;
    return { calls, source: createSmartBoxSource(api, { organizationId: 'org-1', newKey: () => `k${++n}` }), def };
  }

  it('sends the definition as JSON text, confirm as {confirm: true}, a key per mutation and the organization', async () => {
    const { calls, source } = fake();
    const box = await source.create({ name: 'Invoices', description: 'customer invoices' });
    expect(box.labels).toEqual([{ label: 'customer invoices', minScore: 0.8 }]);
    await source.confirm(box);
    await source.edit(box, { name: 'Invoices', description: 'unpaid customer invoices' });
    await source.remove(box);
    expect(calls.map((c) => c.op)).toEqual(['create', 'update', 'update', 'delete']);
    const [c0, c1, c2, c3] = calls.map((c) => c.o as Record<string, unknown>);
    expect(c0).toMatchObject({ organizationId: 'org-1', idempotencyKey: 'k1' });
    expect(JSON.parse((c0?.body as { definition: string }).definition)).toMatchObject({ version: 1, action: 'view_only' });
    expect(c1).toMatchObject({ boxId: 'box-1', idempotencyKey: 'k2', body: { confirm: true } });
    expect(JSON.parse((c2?.body as { definition: string }).definition)).toMatchObject({ version: 2, semantic: [{ label: 'unpaid customer invoices' }] });
    expect(c3).toMatchObject({ boxId: 'box-1', idempotencyKey: 'k4' });
  });

  it.each([
    [apiError(422, 'invalid_policy', 'label_unusable'), 'label_unusable'],
    [apiError(422, 'invalid_policy', 'too_many_predicates'), 'invalid'],
    [apiError(409, 'conflict', 'stale version'), 'stale'],
    [apiError(404, 'not_found', 'gone'), 'gone'],
    [apiError(503, 'internal', 'down'), 'failed'],
    [new TypeError('network down'), 'failed'],
  ] as const)('a refusal %# is told apart as %s', async (err, kind) => {
    const { source } = fake(err);
    await expect(source.create({ name: 'x', description: 'y' })).rejects.toMatchObject({ name: 'SmartBoxError', kind });
  });
});

describe('box order (drag reorder)', () => {
  const boxes = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  it('keeps the stored order, appends boxes it does not know in server order, ignores deleted ones', () => {
    expect(orderBoxes(boxes, ['c', 'gone', 'a']).map((b) => b.id)).toEqual(['c', 'a', 'b', 'd']);
    expect(orderBoxes(boxes, []).map((b) => b.id)).toEqual(['a', 'b', 'c', 'd']);
  });
  it('reads only a list of IDs, without duplicates', () => {
    expect(readBoxOrder(null)).toEqual([]);
    expect(readBoxOrder('a,b')).toEqual([]);
    expect(readBoxOrder(['a', 7, '', 'b', 'a'])).toEqual(['a', 'b']);
  });
  it('moves a box to the drop position, clamped; up / down are moves by one', () => {
    const ids = ['a', 'b', 'c', 'd'];
    expect(moveBox(ids, 'd', 0)).toEqual(['d', 'a', 'b', 'c']);
    expect(moveBox(ids, 'a', 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(moveBox(ids, 'b', 99)).toEqual(['a', 'c', 'd', 'b']);
    expect(moveBox(ids, 'a', -1)).toEqual(ids);
    expect(moveBox(ids, 'x', 0)).toEqual(ids);
  });
});

describe('preview panel: explanation, coverage, clarification (EN + TR)', () => {
  const box = readBox(stored({ name: 'Faturalar', version: 1, action: 'view_only', semantic: [{ label: 'müşteri faturaları', min_score: 0.8 }] }));
  const preview = (over: Partial<SmartBoxPreview>): SmartBoxPreview => ({
    box_id: 'box-1', version: 1, status: 'draft', model_version: 'dm-1',
    coverage: { candidates: 5, scored: 5, complete: true, window_complete: true }, matches: [], ...over,
  });
  const noop = () => undefined;
  const render = (locale: Locale, p: SmartBoxPreview | null, extra: Partial<BoxPreviewPanelProps> = {}) => renderToStaticMarkup(
    <I18nProvider locale={locale}>
      <BoxPreviewPanel box={box} preview={p} failed={false} messages={new Map()} busy={false}
        onRefresh={noop} onConfirm={noop} onEdit={noop} onDelete={noop} onClose={noop} {...extra} />
    </I18nProvider>,
  );

  it('explains the box as model estimates and shows partial coverage as partial', () => {
    const html = render('en', preview({ coverage: { candidates: 40, scored: 12, complete: false, window_complete: false } }));
    expect(html).toContain('“müşteri faturaları”. Scores are estimates, not certainties.');
    expect(html).toContain('12 of 40 messages checked so far');
    expect(html).toContain('Only your newest mail is checked');
    expect(html).toContain('No matching mail found so far.');
    expect(html).toContain('data-action="box-confirm"');
    expect(html).not.toContain('data-box-clarify');
  });

  it.each([
    ['en', 'no_matches', 'did not match any of your mail', 'Invoices from customers that I still have to pay'],
    ['en', 'matches_everything', 'does not tell mail apart', 'Shipping updates for orders I placed'],
    ['tr', 'no_matches', 'postalarından hiçbirine uymadı', 'Çocuğumun okulundan etkinlik duyuruları'],
    ['tr', 'matches_everything', 'birbirinden ayırmıyor', 'Verdiğim siparişlerin kargo bildirimleri'],
  ] as const)('%s %s: asks to rephrase with examples', (locale, clarification, text, example) => {
    const html = render(locale, preview({ clarification }));
    expect(html).toContain(`data-box-clarify="${clarification}"`);
    expect(html).toContain(text);
    expect(html).toContain(example);
    expect(html).toContain('data-action="box-rephrase"');
  });

  it('a saved box offers no confirmation; a failed preview says so', () => {
    const active = { ...box, status: 'active' as const };
    expect(render('tr', preview({ status: 'active' }), { box: active })).not.toContain('data-action="box-confirm"');
    expect(render('tr', null, { failed: true })).toContain('Önizleme yüklenemedi.');
  });
});
