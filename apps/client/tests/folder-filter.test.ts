// SPDX-License-Identifier: AGPL-3.0-only
// P25.02 acceptance: the filter of a user's folder means the same on the client as on the server.
//   * `contracts/folder-schema/examples/` runs case for case, as in backend/crates/domain/tests/folder_definition.rs. The expected
//     values come from docs/product/folders.md. A key the runner does not read fails the test, and so does a case nobody ran.
//   * The scenario runner holds the query of the product rules (Spam, Trash, Primary, pins), as the server's test does.
//   * What a newer version wrote is kept and lets nothing in; the three-way merge; domains; limits and codes equal the schema.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFINITION_ERRORS, DefinitionError, EMPTY_DEFINITION, FILTER_FIELDS, FOLDER_LIMITS, type FolderDefinition, type MessageFacts, type Sender,
  definitionText, evaluate, mailFacts, nameKey, parseDefinition, senderOf, takesSender, validateDefinition,
} from '../src/store/folderFilter';
import {
  type Applied, type Change, type Entry, type FolderState, type Operation, apply, diffDefinition, mergeDefinition, replay, undo,
} from '../src/store/folderOperations';
import { isPublicMailDomain, isSharedEnding, registrableDomain } from '../src/store/mailDomains';

const ACC = '0193d3c2-7a10-7000-8000-000000000001';
const CARD = '0193d3c2-7a10-7000-8000-00000000c001';
const CARD2 = '0193d3c2-7a10-7000-8000-00000000c002';
const ROW = '0193d3c2-7a10-7000-8000-00000000e001';
const S = 'ayse@firma.example';
const M = 'mehmet@firma.example';
const T = '2026-12-29T09:20:00Z';

type Json = Record<string, unknown>;
const contract = (name: string) => JSON.parse(readFileSync(new URL(`../../../contracts/folder-schema/${name}`, import.meta.url), 'utf8')) as Json;

/** Fails on a key the runner does not read. */
function only(o: object, ...keys: string[]) {
  expect(Object.keys(o).filter((k) => !keys.includes(k)), JSON.stringify(o).slice(0, 200)).toEqual([]);
}
const parse = (d: unknown) => parseDefinition(JSON.stringify(d)).definition;
const def = (senders: unknown[] = [], cards: unknown[] = [], out: unknown[] = [], rows: unknown[] = []) =>
  parse({ version: 1, senders, cards, except: { senders: out, rows } });
const a = (value: string, more: object = {}) => ({ kind: 'address', value, ...more });
const d = (value: string, more: object = {}) => ({ kind: 'domain', value, ...more });
const subject = (...any: string[]) => ({ field: 'subject', any });
const card = (id: string, ...rows: unknown[]) => ({ id, rows });
const verdict = (definition: FolderDefinition, m: Partial<MessageFacts>, pausedAt: string | null = null) =>
  evaluate(definition, mailFacts({ accountId: ACC, receivedAt: '2026-12-29T08:00:00Z', ...m }), pausedAt);

// ── definitions.v1.json ────────────────────────────────────────────────────────────────────────────────────────────

interface DefinitionCase {
  name: string;
  definition?: Json;
  text?: string | (string | { repeat: string; count: number; join: string })[];
  accepted?: true | Json;
  refused?: string;
  path?: string;
  client?: 'keeps' | 'not_run';
}
const definitions = contract('examples/definitions.v1.json') as unknown as {
  accounts: { granted: string[] }; names: { a: string; b: string; same: boolean }[]; cases: DefinitionCase[];
};

function caseText(c: DefinitionCase): string {
  if (c.text === undefined) return JSON.stringify(c.definition);
  return typeof c.text === 'string' ? c.text : c.text.map((p) => (typeof p === 'string' ? p
    : Array.from({ length: p.count }, (_, i) => p.repeat.replaceAll('{i:02}', String(i).padStart(2, '0')).replaceAll('{i}', String(i))).join(p.join))).join('');
}

describe('definitions.v1.json', () => {
  const granted = new Set(definitions.accounts.granted);

  it('the file has only keys this test reads, and leaves out only what JSON.parse cannot tell', () => {
    only(definitions, 'version', 'description', 'format', 'accounts', 'names', 'cases');
    for (const c of definitions.cases) only(c, 'name', 'definition', 'text', 'accepted', 'refused', 'path', 'client');
    expect(definitions.cases.filter((c) => c.client === 'not_run').map((c) => c.refused)).toEqual(['duplicate_key', 'json_too_deep']);
    expect(new Set(definitions.cases.flatMap((c) => c.refused ?? []))).toEqual(new Set(DEFINITION_ERRORS));
  });

  it.each(definitions.cases.filter((c) => c.client !== 'not_run').map((c) => [c.name, c] as const))('%s', (_, c) => {
    const text = caseText(c);
    expect(validateDefinition(text, granted)).toEqual(c.refused === undefined ? null : { code: c.refused, path: c.path });
    if (c.client === 'keeps') {
      const kept = parseDefinition(text);
      expect([kept.editable, kept.text]).toEqual([false, text]);
    } else if (c.accepted !== undefined) {
      const read = parseDefinition(text);
      expect([read.editable, JSON.parse(read.text)]).toEqual([true, c.accepted === true ? JSON.parse(text) : c.accepted]);
      expect(parseDefinition(read.text)).toEqual(read);
    } else expect(['accepted', 'refused'].filter((k) => k in c)).toEqual(['refused']);
  });

  it.each(definitions.names)('names $a and $b: same = $same', (c) => {
    only(c, 'a', 'b', 'same');
    expect(nameKey(c.a) === nameKey(c.b)).toBe(c.same);
  });
});

describe('reading', () => {
  it('writes the canonical text of the server: fixed order of keys, canonical values', () => {
    // The same two texts as in `canonical_text_has_a_fixed_order_of_keys` of the server's test.
    const given = `{"except":{"rows":[{"any":["a \\"b\\" \\\\"],"field":"subject","before":"${T}","id":"${CARD}"}],"senders":[]},"cards":[],"senders":[{"after":"2024-02-29T23:59:59Z","value":"${S}","kind":"address"}],"version":1}`;
    expect(parseDefinition(given).text).toBe(
      `{"version":1,"senders":[{"kind":"address","value":"${S}","after":"2024-02-29T23:59:59Z"}],"cards":[],"except":{"senders":[],"rows":[{"id":"${CARD}","before":"${T}","field":"subject","any":["a \\"b\\" \\\\"]}]}}`,
    );
  });

  it('opens what the server stored without its grant and over the limits; a user could not save it', () => {
    const foreign = definitionText(def([], [card(CARD, { field: 'account', any: ['0193d3c2-7a10-7000-8000-0000000000b1'] })]));
    expect(validateDefinition(foreign, new Set([ACC]))?.code).toBe('account_not_granted');
    const many = Array.from({ length: 501 }, (_, i) => a(`a${i}@firma.example`));
    expect(def(many).senders).toHaveLength(501);
    expect(validateDefinition(definitionText(def(many)), new Set())?.code).toBe('too_many_senders');
  });

  it('a text that grows over the limit in its canonical form is refused', () => {
    const wide = JSON.stringify({ version: 1, senders: Array.from({ length: 500 }, (_, i) => d(`${i}${'.ü'.repeat(16)}.example`)), cards: [], except: { senders: [], rows: [] } });
    expect(new TextEncoder().encode(wide).length).toBeLessThan(FOLDER_LIMITS.max_definition_bytes);
    expect(validateDefinition(wide, new Set())).toEqual({ code: 'too_large', path: '' });
  });

  it('half a character in a value is no text for the server', () => {
    const text = `{"version":1,"senders":[],"cards":[{"id":"${CARD}","rows":[{"field":"subject","any":["a\\ud83d"]}]}],"except":{"senders":[],"rows":[]}}`;
    expect(validateDefinition(text, new Set())).toEqual({ code: 'syntax', path: '' });
  });

  it('U+0085 around a value is white space, as on the server', () => {
    expect(senderOf('domain', '\u0085firma.example\ufeff')).toEqual(d('firma.example'));
    expect(senderOf('address', `\u0085${S} `)).toEqual(a(S));
    expect(nameKey('Yeni\u0085 Klasör\u0085')).toBe('yeni klasör');
  });

  it('a label "xn--…" counts only when it is the form of a text, whatever `URL` of the engine says', () => {
    for (const label of ['xn--bcher-kva', 'xn--80a1acny', 'xn--hxajbheg2az3al', 'xn--55qx5d', 'xn--mgberp4a5d4ar', 'xn--strae-oqa']) {
      expect(senderOf('domain', `${label.toUpperCase()}.example`)).toEqual(d(`${label}.example`));
    }
    for (const label of ['xn--a', 'xn--', 'xn--abc-', 'xn--0', 'xn--bcher-kv!', 'xn--BCHER-KVA9', 'xn--99999999']) expect(senderOf('domain', `${label}.example`), label).toBeNull();
  });

  it('an error holds keys and indices, never a value', () => {
    const canary = 'canary-7f3a';
    for (const broken of [[d(canary)], [a(canary)], [{ kind: canary, value: S }]]) {
      let error: unknown;
      try { def(broken); } catch (e) { error = e; }
      expect(error).toBeInstanceOf(DefinitionError);
      expect(String((error as Error).stack)).not.toContain(canary);
    }
  });

  it('limits, fields and codes are those of the schema', () => {
    const schema = contract('folder-definition.v1.schema.json') as { 'x-towhom-limits': Json; 'x-towhom-error-codes': string[]; $defs: { row: { oneOf: { properties: { field: { const: string } } }[] } } };
    expect(FOLDER_LIMITS).toEqual(schema['x-towhom-limits']);
    expect(DEFINITION_ERRORS).toEqual(schema['x-towhom-error-codes']);
    expect(FILTER_FIELDS).toEqual(schema.$defs.row.oneOf.map((r) => r.properties.field.const));
  });
});

// ── matches.v1.json ────────────────────────────────────────────────────────────────────────────────────────────────

interface MessageJson {
  from?: string; to_cc?: string[]; subject?: string; has_attachment?: boolean; size?: number; account?: string; received_at?: string;
}
const factsOf = (m: MessageJson, defaults: MessageJson) => mailFacts({
  accountId: m.account ?? defaults.account ?? ACC, receivedAt: m.received_at ?? defaults.received_at ?? '',
  from: m.from, toCc: m.to_cc, subject: m.subject, hasAttachment: m.has_attachment, size: m.size,
});

describe('matches.v1.json', () => {
  const file = contract('examples/matches.v1.json') as unknown as {
    defaults: MessageJson; cases: { name: string; definition: Json; paused_at?: string; messages: (MessageJson & { expect: 'in' | 'out'; by: string | null })[] }[];
  };
  it('has only keys this test reads', () => {
    only(file, 'version', 'description', 'format', 'defaults', 'accounts', 'cases');
    expect(file.cases.length).toBeGreaterThan(0);
  });
  it.each(file.cases.map((c) => [c.name, c] as const))('%s', (_, c) => {
    only(c, 'name', 'definition', 'paused_at', 'messages');
    const definition = parse(c.definition);
    for (const m of c.messages) {
      only(m, 'from', 'to_cc', 'subject', 'has_attachment', 'size', 'account', 'received_at', 'expect', 'by');
      expect(evaluate(definition, factsOf(m, file.defaults), c.paused_at), JSON.stringify(m)).toEqual({ in: m.expect === 'in', by: m.by });
    }
  });
});

describe('addresses from a header', () => {
  it('the name does not count, only the address', () => {
    expect(verdict(def([a(S)]), { from: `"Şirket, ${M}" <${S}>` }).in).toBe(true);
    expect(verdict(def([a(M)]), { from: `"Şirket, ${M}" <${S}>` }).in).toBe(false);
    expect(verdict(def([], [card(CARD, { field: 'to_cc', any: [d('firma.example')] })]), { toCc: [`Mehmet <${M}>`] }).in).toBe(true);
  });
  it('an apostrophe belongs to the address', () => {
    expect(verdict(def([a("o'brien@firma.example")]), { from: "o'brien@firma.example" }).in).toBe(true);
    expect(verdict(def([a('brien@firma.example')]), { from: "o'brien@firma.example" }).in).toBe(false);
  });
  it('a host as long as a mail may hold costs nothing', () => {
    const from = `a@${'x.'.repeat(500_000)}firma.example`;
    expect(verdict(def([d('firma.example')]), { from }).in).toBe(true);
    expect(verdict(def([d('firma.example')]), { from: `${' '.repeat(500_000)}a@b.example${' '.repeat(500_000)}x` }).in).toBe(false);
  });
});

// ── A definition of a newer version ────────────────────────────────────────────────────────────────────────────────

describe('a definition of a newer version', () => {
  const newer = (o: { senders?: unknown[]; cards?: unknown[]; out?: unknown[]; rows?: unknown[]; root?: object; except?: object }) =>
    JSON.stringify({ version: 1, senders: o.senders ?? [], ...o.root, cards: o.cards ?? [], except: { rows: o.rows ?? [], ...o.except, senders: o.out ?? [] } }, null, 1);
  const read = (text: string) => {
    const p = parseDefinition(text);
    expect(p.editable).toBe(false);
    expect(p.text, 'byte for byte').toBe(text);
    return p.definition;
  };

  it('an unknown row in a card: the card catches nothing, the list goes on', () => {
    const definition = read(newer({ senders: [a(S)], cards: [card(CARD, subject('fatura'), { field: 'newsletter', is: true, weight: 1.50 })] }));
    expect(verdict(definition, { from: S, subject: 'Fatura' })).toEqual({ in: true, by: 'sender:0' });
    expect(verdict(definition, { from: M, subject: 'Fatura' })).toEqual({ in: false, by: null });
  });

  it('an unknown row under "Except": every message is out', () => {
    const definition = read(newer({ senders: [a(S)], rows: [{ id: ROW, field: 'newsletter', is: true }] }));
    expect(verdict(definition, { from: S, subject: 'Fatura', hasAttachment: false, toCc: [], size: 1 })).toEqual({ in: false, by: `except_row:${ROW}` });
  });

  it('an unknown key anywhere makes only its own part unknown', () => {
    const inside = (o: Parameters<typeof newer>[0]) => verdict(read(newer({ senders: [a(S)], ...o })), { from: S, subject: 'Fatura' }).in;
    expect(inside({ senders: [a(S, { list: 1 })] })).toBe(false);
    expect(inside({ senders: [a(S, { list: 1 }), d('firma.example')] })).toBe(true);
    expect(inside({ senders: [], cards: [{ ...card(CARD, subject('fatura')), mode: 'not' }] })).toBe(false);
    expect(inside({ senders: [], cards: [card(CARD, { ...subject('fatura'), whole_word: true })] })).toBe(false);
    expect(inside({ senders: [], cards: [card(CARD, { field: 'from', any: [a(S, { name: 'x' })] }, subject('fatura'))] })).toBe(false);
    expect(inside({ out: [a('x@liman.example', { list: 1 })] })).toBe(false);
    expect(inside({ rows: [{ id: ROW, ...subject('makbuz'), whole_word: true }] })).toBe(false);
    expect(inside({ rows: [{ id: ROW, field: 'newsletter', is: true, before: '2026-01-01T00:00:00Z' }] })).toBe(true); // it does not count any more
    expect(inside({ root: { also: [] } })).toBe(false);
    expect(inside({ except: { also: [] } })).toBe(false);
  });

  it('a key named __proto__ is kept like any other', () => {
    const text = `{"version":1,"senders":[{"kind":"address","value":"${S.toUpperCase()}","__proto__":{"a":1}}],"cards":[],"except":{"senders":[],"rows":[]}}`;
    expect(definitionText(read(text))).toBe(text.replace(S.toUpperCase(), S));
  });

  it('operations leave what they do not know in it', () => {
    const definition = read(newer({ senders: [a(S, { list: 1 })], cards: [card(CARD, { field: 'newsletter', is: true })], root: { also: [2] } }));
    const next = done(apply(one(definition), op('1', { add: { folder: 'A', sender: a(M) as Sender } })));
    expect(next.folders.get('A')?.definition).toEqual({ ...definition, senders: [...definition.senders, a(M)] });
  });

  it('it may take a sender: so Close names him under "Except"', () => {
    const definition = read(newer({ cards: [card(CARD, { field: 'newsletter', is: true })] }));
    expect(takesSender(definition, a(S) as Sender)).toBe(true);
    expect(done(apply(one(definition), close(S))).folders.get('A')?.definition.except.senders).toEqual([a(S)]);
  });
});

// ── scenarios.v1.json ──────────────────────────────────────────────────────────────────────────────────────────────

const one = (definition: FolderDefinition): FolderState => ({ folders: new Map([['A', { definition, pausedAt: null }]]), placements: new Map(), pins: [] });
const op = (id: string, ...changes: Change[]): Operation => ({ id, changes });
const close = (who: string, at?: string, folder = 'A', release: string[] = []) =>
  op(`close ${who}`, { close: { folder, sender: (who.includes('@') ? a(who) : d(who)) as Sender, ...(at === undefined ? {} : { at }), release } });
function done(r: Applied): FolderState {
  if (r.refused !== undefined) throw new Error(r.refused);
  return r.state;
}

interface Seen { where: Record<string, string[]>; placed: Record<string, string>; pinned: string[]; filters: Record<string, Json> }
interface Step { operation?: Operation; undo?: string; unpin?: string; mailbox?: Record<string, string>; refused?: string; waits?: string; after: Seen }
interface Scenario {
  name: string; folders: Record<string, { definition: Json; paused_at?: string }>;
  messages: Record<string, MessageJson & { mailbox: string }>; before: Seen; steps: Step[];
}

/** Where a message is seen: docs/product/folders.md, "What a folder can contain". */
function places(state: FolderState, id: string, m: MessageJson, mailbox: string): string[] {
  const out: string[] = [];
  const placed = state.placements.get(id);
  if (mailbox === 'inbox' || mailbox === 'archive') {
    const facts = factsOf(m, { account: ACC });
    const folders = ['A', 'B', 'C'].filter((name) => {
      const row = state.folders.get(name);
      return row !== undefined && (placed === undefined ? evaluate(row.definition, facts, row.pausedAt).in : placed === name);
    });
    out.push(...folders);
    const pinned = folders.some((f) => state.pins.some((p) => p.folder === f));
    if (mailbox === 'inbox' && (placed === undefined ? !pinned : placed === 'primary')) out.push('primary');
  }
  if (mailbox === 'inbox') out.push('all_inbox');
  else if (mailbox === 'spam' || mailbox === 'trash') out.push(mailbox);
  else expect(['archive', 'sent']).toContain(mailbox);
  return out;
}

describe('scenarios.v1.json', () => {
  const file = contract('examples/scenarios.v1.json') as unknown as { cases: Scenario[] };
  const CHANGES: Record<string, string[]> = {
    place: ['messages', 'to'], add: ['folder', 'sender', 'after'], close: ['folder', 'sender', 'at', 'release'], create: ['folder', 'definition'],
    delete: ['folder', 'pinned'], edit: ['folder', 'removed', 'added'], pause: ['folder', 'at'], resume: ['folder'], pin: ['folder'],
  };

  it('has every row of the table and only keys this test reads', () => {
    only(file, 'version', 'description', 'format', 'all_facts', 'cases');
    const rows = new Set(file.cases.map((c) => c.name.split(',')[0]));
    for (const row of ['1a', '1b', '2a', '2b', '3', '4a', '4b', '4b′', '4c', '4d', '5a', '5b', '6', '7', '8a', '8b', '9', '10a', '10b', '10c', '10d', '11a', '11b', '12a', '12b', '12c']) {
      expect(rows, row).toContain(row);
    }
  });

  it.each(file.cases.map((c) => [c.name, c] as const))('%s', (name, c) => {
    only(c, 'name', 'title', 'folders', 'messages', 'before', 'steps');
    const start: FolderState = {
      folders: new Map(Object.entries(c.folders).map(([n, f]) => {
        only(f, 'definition', 'paused_at');
        return [n, { definition: parse(f.definition), pausedAt: f.paused_at ?? null }];
      })),
      placements: new Map(Object.entries(c.before.placed)),
      pins: c.before.pinned.map((folder) => ({ folder, by: null })),
    };
    const mailbox = Object.fromEntries(Object.entries(c.messages).map(([n, m]) => {
      only(m, 'from', 'subject', 'received_at', 'mailbox');
      return [n, m.mailbox];
    }));
    const check = (at: string, state: FolderState, want: Seen) => {
      only(want, 'where', 'placed', 'pinned', 'filters');
      expect({
        where: Object.fromEntries(Object.entries(c.messages).map(([n, m]) => [n, places(state, n, m, mailbox[n] ?? '')])),
        placed: Object.fromEntries(state.placements), pinned: state.pins.map((p) => p.folder),
        filters: Object.fromEntries([...state.folders].map(([n, f]) => [n, f.definition])),
      }, `${name}, ${at}`).toEqual(want);
    };
    let now = start;
    let history: Operation[] = [];
    check('before', now, c.before);
    c.steps.forEach((step, i) => {
      only(step, 'operation', 'undo', 'unpin', 'mailbox', 'refused', 'waits', 'after');
      if (step.operation) {
        const { operation } = step;
        only(operation, 'id', 'changes');
        for (const change of operation.changes) {
          const [kind = '', ...more] = Object.keys(change);
          expect(more).toEqual([]);
          only(Object.values(change)[0] as object, ...(CHANGES[kind] ?? []));
        }
        const result = apply(now, operation);
        if (step.refused !== undefined) expect(result.refused).toBe(step.refused);
        else if (step.waits !== undefined) {
          // The save got 409: merged with what the other device wrote, it is a question.
          expect(step.waits).toBe('conflict');
          const mine = done(apply(start, operation));
          const asks = [...start.folders].flatMap(([n, f]) =>
            mergeDefinition(f.definition, mine.folders.get(n)?.definition ?? EMPTY_DEFINITION, now.folders.get(n)?.definition ?? EMPTY_DEFINITION).conflicts);
          expect(asks).toHaveLength(1);
        } else {
          expect(result).toMatchObject({ notPinned: [] });
          now = done(result);
          history.push(operation);
        }
      } else if (step.undo !== undefined) {
        now = undo(start, history, step.undo, now);
        history = history.filter((o) => o.id !== step.undo);
        expect(undo(start, history, step.undo, now)).toEqual(now);
      } else if (step.unpin !== undefined) now = { ...now, pins: now.pins.filter((p) => p.folder !== step.unpin) };
      else Object.assign(mailbox, step.mailbox ?? expect.fail('a step nobody runs'));
      check(`step ${i + 1}`, now, step.after);
    });
  });
});

// ── Operations beside the scenarios ────────────────────────────────────────────────────────────────────────────────

describe('operations', () => {
  const after = (definition: FolderDefinition, o: Operation) => done(apply(one(definition), o)).folders.get('A')?.definition;

  // [case, before, who, senders after, senders under "Except" after]: rows 11 and 12 of P25.01 and what follows from them.
  it.each<[string, FolderDefinition, string, unknown[], unknown[]]>([
    ['in the list', def([a(S)]), S, [], []],
    ['his domain is in the list', def([d('firma.example')]), S, [d('firma.example')], [a(S)]],
    ['a card without a From row', def([], [card(CARD, subject('fatura'))]), S, [], [a(S)]],
    ['a card of somebody else', def([], [card(CARD, { field: 'from', any: [d('other.example')] }, subject('fatura'))]), S, [], []],
    ['a domain with what is under it', def([d('firma.example'), a(S), d('mail.firma.example'), d('limanenerji.example'), a('a@benimfirma.example')]), 'firma.example', [d('limanenerji.example'), a('a@benimfirma.example')], []],
    ['a card that names an address of the closed domain', def([], [card(CARD, { field: 'from', any: [a(S)] }, subject('fatura'))]), 'firma.example', [], [d('firma.example')]],
    ['already kept out by a longer domain', def([d('firma.example')], [], [d('mail.firma.example')]), 'x@mail.firma.example', [d('firma.example')], [d('mail.firma.example')]],
  ])('close: %s', (_, before, who, senders, out) => {
    const got = after(before, close(who));
    expect([got?.senders, got?.except.senders, got?.cards]).toEqual([senders, out, before.cards]);
  });

  it('close from a moment on leaves earlier mail and cuts parts of a second', () => {
    expect(after(def([a(S)]), close(S, '2026-12-29T09:20:00.999Z'))?.senders).toEqual([a(S, { before: T })]);
    expect(after(def([a(S, { after: '2027-01-01T00:00:00Z' })]), close(S, T))?.senders).toEqual([]);
    expect(after(def([d('firma.example', { before: '2026-12-01T00:00:00Z' })]), close(S, T))?.except.senders).toEqual([]);
    expect(after(def([d('firma.example', { after: '2027-02-01T00:00:00Z' })]), close(S, T))?.except.senders).toEqual([a(S, { after: T })]);
  });

  it('add joins times and takes the value out of "Except" for that time', () => {
    const before = def([a(S, { before: T }), d('limanenerji.example')], [], [a(M), a(S, { after: T })]);
    const add = (who: string): Change => ({ add: { folder: 'A', sender: a(who) as Sender, after: T } });
    const got = after(before, op('1', add(S), add(M)));
    expect(got?.senders).toEqual([a(S), d('limanenerji.example'), a(M, { after: T })]);
    expect(got?.except.senders).toEqual([a(M, { before: T })]);
  });

  it('is whole or refused', () => {
    const state = one(def([a(S)]));
    const place: Change = { place: { messages: ['x'], to: 'primary' } };
    for (const last of [{ place: { messages: ['y'], to: 'gone' } }, { pin: { folder: 'gone' } }, { pause: { folder: 'gone', at: T } }] satisfies Change[]) {
      expect(apply(state, op('1', place, last))).toEqual({ refused: 'folder_not_found' });
    }
    expect(apply(state, op('1', { create: { folder: 'A', definition: EMPTY_DEFINITION } }))).toEqual({ refused: 'id_in_use' });
    expect(state).toEqual(one(def([a(S)])));
  });

  it('a full filter refuses an operation, never an undo, and can shrink again', () => {
    const start = one(def(Array.from({ length: 500 }, (_, i) => a(`a${i}@firma.example`))));
    const more = op('more', { add: { folder: 'A', sender: a(S) as Sender } });
    expect(apply(start, more)).toEqual({ refused: 'too_many_senders' });
    const first = close('a0@firma.example');
    const two = done(apply(done(apply(start, first)), more));
    const back = undo(start, [first, more], first.id, two);
    expect(back.folders.get('A')?.definition.senders).toHaveLength(501);
    expect(done(apply(back, close('a1@firma.example'))).folders.get('A')?.definition.senders).toHaveLength(500);
  });

  it('the ninth pin changes nothing, and undo takes only its own pin', () => {
    const names = Array.from({ length: 10 }, (_, i) => `f${i}`);
    const start: FolderState = {
      folders: new Map(names.map((n) => [n, { definition: EMPTY_DEFINITION, pausedAt: null }])), placements: new Map(),
      pins: names.slice(0, 7).map((folder) => ({ folder, by: null })),
    };
    const eighth = op('8', { pin: { folder: 'f7' } });
    const ninth = op('9', { place: { messages: ['x'], to: 'f8' } }, { pin: { folder: 'f8' } });
    const one8 = done(apply(start, eighth));
    const both = apply(one8, ninth);
    expect(both).toMatchObject({ notPinned: ['f8'] });
    expect(done(both).pins).toEqual(one8.pins);
    expect(undo(start, [eighth, ninth], '9', done(both))).toEqual(one8);
    expect(undo(start, [eighth, ninth], '8', done(both)).pins).toEqual(start.pins);
    const byButton = { ...one8, pins: one8.pins.map((p) => ({ ...p, by: null })) };
    expect(undo(start, [eighth], '8', byButton).pins).toEqual(byButton.pins);
    const gone = op('d', { delete: { folder: 'f0', pinned: true } });
    expect(undo(start, [gone], 'd', done(apply(start, gone))).pins).toContainEqual({ folder: 'f0', by: null });
  });

  it('undo in every order is the state without the undone ones', () => {
    const start: FolderState = {
      folders: new Map([['A', def([d('firma.example'), a(S)])], ['B', EMPTY_DEFINITION], ['C', def([], [card(CARD, subject('fatura'))])]].map(([n, definition]) => [n, { definition, pausedAt: null }] as [string, { definition: FolderDefinition; pausedAt: null }])),
      placements: new Map([['e', 'A']]), pins: [],
    };
    const move = (id: string, from: string, to: string, sender: unknown, at: { after: string } | null, release: string[]) => op(id,
      { place: { messages: ['x'], to } }, { add: { folder: to, sender: sender as Sender, ...at } },
      { close: { folder: from, sender: sender as Sender, ...(at ? { at: at.after } : {}), release } });
    const all = [move('1', 'A', 'B', a(S), null, ['e']), move('2', 'B', 'C', a(S), { after: T }, []), move('3', 'C', 'A', d('firma.example'), null, []),
      op('4', { edit: { folder: 'B', ...diffDefinition(def([a(S)]), def([a(S, { after: T })])) } })];
    let checked = 0;
    for (const x of all) for (const y of all) for (const z of all) {
      if (x === y || y === z || x === z) continue;
      const history = [x, y, z];
      const now = history.reduce((s, o) => done(apply(s, o)), start);
      expect(replay(start, history)).toEqual(now);
      for (const first of history) for (const second of history) {
        let [state, left] = [now, history];
        for (const o of [first, second]) {
          state = undo(start, left, o.id, state);
          left = left.filter((other) => other !== o);
          expect(state).toEqual(left.reduce((s, other) => done(apply(s, other)), start));
          checked += 1;
        }
      }
    }
    expect(checked).toBe(24 * 9 * 2);
    // By hand: S goes A → B → C; the first is undone, then the second.
    const two = [move('1', 'A', 'B', a(S), null, ['e']), move('2', 'B', 'C', a(S), null, [])];
    const left = undo(start, two, '1', replay(start, two));
    expect([left.folders.get('A')?.definition.senders, left.folders.get('C')?.definition.senders]).toEqual([[d('firma.example'), a(S)], [a(S)]]);
    expect([...left.placements]).toEqual([['e', 'A'], ['x', 'C']]);
    expect(undo(start, two.slice(1), '2', left)).toEqual(start);
  });
});

// ── Two definitions ────────────────────────────────────────────────────────────────────────────────────────────────

describe('difference and merge', () => {
  it('the difference of two definitions makes one from the other', () => {
    const from = def([a(S), d('limanenerji.example')], [card(CARD, subject('fatura')), card(CARD2, subject('makbuz'))], [a(M)]);
    const to = def([d('limanenerji.example'), a(S, { after: T }), a(M)], [card(CARD, subject('fatura no'))], [a('x@firma.example')], [{ id: ROW, ...subject('belge') }]);
    const diff = diffDefinition(from, to);
    expect([diff.removed.length, diff.added.length]).toEqual([3, 5]);
    expect(done(apply(one(from), op('1', { edit: { folder: 'A', ...diff } }))).folders.get('A')?.definition).toEqual(to);
    expect(diffDefinition(from, from)).toEqual({ removed: [], added: [] });
  });

  const base = def([a(S)], [card(CARD, subject('fatura')), card(CARD2, subject('belge'))]);
  const cards = base.cards;

  it('two different additions: both, no question', () => {
    expect(mergeDefinition(base, { ...base, senders: [a(S), d('a.example')] as never }, { ...base, senders: [a(S), d('b.example')] as never }))
      .toEqual({ definition: { ...base, senders: [a(S), d('b.example'), d('a.example')] }, conflicts: [] });
  });

  it('a card changed here and deleted there: a conflict that names both versions; the other side stays', () => {
    const mine = def([a(S)], [card(CARD, subject('fatura', 'makbuz')), card(CARD2, subject('belge'))]);
    const theirs = def([a(S)], [card(CARD2, subject('belge'))]);
    const changed = { card: mine.cards[0] } as Entry;
    expect(mergeDefinition(base, mine, theirs)).toEqual({ definition: theirs, conflicts: [{ key: `card:${CARD}`, mine: [changed], theirs: [] }] });
    expect(mergeDefinition(base, theirs, mine)).toEqual({ definition: mine, conflicts: [{ key: `card:${CARD}`, mine: [], theirs: [changed] }] });
  });

  it('both added the same address: one entry, no question, also with other times', () => {
    const with_ = (more?: object) => def([a(S), a(M, more)], [...cards]);
    expect(mergeDefinition(base, with_(), with_())).toEqual({ definition: with_(), conflicts: [] });
    expect(mergeDefinition(base, with_({ after: T }), with_())).toEqual({ definition: with_(), conflicts: [] });
  });

  it('a sender taken in here and kept out there is a question', () => {
    const theirs = def([a(S)], [...cards], [a(M)]);
    const merged = mergeDefinition(base, def([a(S), a(M)], [...cards]), theirs);
    expect(merged).toEqual({ definition: theirs, conflicts: [{ key: `address:${M}`, mine: [{ sender: a(M) }], theirs: [{ except_sender: a(M) }] }] });
  });

  it('a changed card keeps its place', () => {
    const mine = def([a(S)], [card(CARD, subject('makbuz')), card(CARD2, subject('belge'))]);
    expect(mergeDefinition(base, mine, { ...base, senders: [] }).definition.cards).toEqual(mine.cards);
  });

  it('what only one side changed or removed counts', () => {
    const mine = def([], [card(CARD, subject('makbuz')), card(CARD2, subject('belge'))]);
    const theirs = def([a(S)], [card(CARD, subject('fatura'))], [], [{ id: ROW, ...subject('reklam') }]);
    expect(mergeDefinition(base, mine, theirs)).toEqual({ definition: def([], [card(CARD, subject('makbuz'))], [], [{ id: ROW, ...subject('reklam') }]), conflicts: [] });
  });
});

describe('takesSender', () => {
  const can = (definition: FolderDefinition, who: string, during = {}) => takesSender(definition, (who.includes('@') ? a(who) : d(who)) as Sender, during);
  it('sees the list, the cards and "Except"', () => {
    expect(can(EMPTY_DEFINITION, S)).toBe(false);
    expect(can(def([d('firma.example')]), S)).toBe(true);
    expect(can(def([d('firma.example')], [], [a(S)]), S)).toBe(false);
    expect(can(def([d('firma.example')], [], [a(S)]), M)).toBe(true);
    expect(can(def([], [card(CARD, { field: 'from', any: [d('firma.example')] }, subject('fatura'))]), S)).toBe(true);
    expect(can(def([], [card(CARD, { field: 'from', any: [d('other.example')] }, subject('fatura'))]), S)).toBe(false);
    expect(can(def([a(S)], [], [d('firma.example')]), 'firma.example')).toBe(true);
  });
  it('looks only at the asked time', () => {
    const ended = def([a(S, { before: T })]);
    expect([can(ended, S), can(ended, S, { after: T })]).toEqual([true, false]);
    expect(can(def([a(S, { after: '2027-01-01T00:00:00Z' })]), S, { after: T })).toBe(true);
  });
});

// ── Domains ────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('domains that name nobody', () => {
  it.each([
    ['mail.firma.example', 'firma.example'], ['a.b.firma.com.tr', 'firma.com.tr'], ['firma.co.uk', 'firma.co.uk'], ['com.tr', null], ['example', null],
    ['MAIL.Firma.Com.TR', 'firma.com.tr'], ['posta.bücher.example', 'xn--bcher-kva.example'], ['', null], ['a_b', null],
    // Rules "*.ck" with "!www.ck", and "*.kobe.jp" with "!city.kobe.jp".
    ['x.ck', null], ['a.x.ck', 'a.x.ck'], ['a.www.ck', 'www.ck'], ['a.b.city.kobe.jp', 'city.kobe.jp'], ['a.b.kobe.jp', 'a.b.kobe.jp'],
  ])('registrable part of %j is %j', (host, want) => expect(registrableDomain(host)).toBe(want));

  it('public domains and shared endings are those of the contract', () => {
    for (const host of ['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'icloud.com', 'yahoo.com', 'GMAIL.com']) expect(isPublicMailDomain(host), host).toBe(true);
    for (const host of ['firma.example', 'mail.gmail.com.example', 'com.tr']) expect(isPublicMailDomain(host), host).toBe(false);
    for (const host of ['com.tr', 'co.uk', 'COM.TR', 'com', 'anything.ck', '公司.cn']) expect(isSharedEnding(host), host).toBe(true);
    for (const host of ['firma.com.tr', 'firma.example', 'www.ck', 'a.b.ck', 'firma.co.uk']) expect(isSharedEnding(host), host).toBe(false);
  });
});

// ── Speed: recorded, no verdict ────────────────────────────────────────────────────────────────────────────────────

it('16 cards of 8 rows over 1,000 messages with subjects of 10,000 characters', () => {
  const definition = def([], Array.from({ length: 16 }, (_, i) => card(`0193d3c2-7a10-7000-8000-0000000010${String(i).padStart(2, '0')}`,
    ...Array.from({ length: 8 }, (_unused, k) => subject(`konu ${i} ${k}`)))));
  const line = 'Şubat ayı faturanız hazır, ödeme için tıklayın. ';
  const messages = Array.from({ length: 1000 }, (_, i) => ({ accountId: ACC, receivedAt: T, subject: `${i} ${line.repeat(210)}`.slice(0, 10_000) }));
  verdict(definition, {});
  const t0 = performance.now();
  const facts = messages.map(mailFacts);
  const t1 = performance.now();
  const hits = facts.filter((f) => evaluate(definition, f).in).length;
  console.info(`folder filter: reading ${(t1 - t0).toFixed(1)} ms, evaluating ${(performance.now() - t1).toFixed(1)} ms ([TARGET] 100 ms, no verdict)`);
  expect(hits).toBe(0);
});
