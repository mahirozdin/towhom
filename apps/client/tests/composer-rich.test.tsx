// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.20 acceptance (client half): the rich text composer. Expected behaviour from the task, ADR-0004 (Lexical; its
// integration constraints from the G-04 bake-off), docs/product/ux.md (UX-04 "rich and plain text", Compose) and
// contracts/openapi.yaml (`body_html`, `inline_parts` on DraftContent):
//   * Lexical is pinned exactly and loaded only through one dynamically imported module (its own chunk);
//   * paste and drop go through the composer paste policy before Lexical parses them: scripts, remote images and
//     javascript: links never reach the document, pasted raster data: images become `cid:` inline parts the editor
//     shows from the part; plain text loses control characters;
//   * outgoing HTML: every block has `dir="auto"`, images stay `cid:`, no editor class or style attributes;
//   * the quoted history and the signature are never part of the editable document; the saved HTML appends them
//     after it, and a reopened rich draft shows only its document while keeping them;
//   * the draft saves the HTML, its plain-text alternative (`body`) and only the referenced inline images; the
//     provider draft and a queued send carry them as `body_html` / `inline_parts`; a missing image blocks Send;
//   * switching back to plain text keeps the text and drops the HTML;
//   * typing in a reply with very large quoted history stays within the 30 ms budget (G-04 [TARGET], measured here
//     on jsdom only; the reference-device measurement is E19, P17) and never waits for an HTML export.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { Composer, type ComposerProps } from '../src/features/mail/Composer';
import { composeHtml, htmlToText, splitComposed, textToHtml } from '../src/composer/richText';
import { draftContent, inlinePart } from '../src/composer/content';
import { type RichEditor, mountRichEditor } from '../src/composer/lexicalEditor';
import type { ReplyContext } from '../src/composer/reply';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { checkDraft, DraftError, MAX_INLINE_PARTS, type DraftInput, type LocalDraft } from '../src/store/drafts';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';
import { dispatchPendingSends, type DraftApi, type DraftQueue } from '../src/sync/drafts';
import type { CreateDraftOptions, Draft } from '../src/generated/api';
import { account, memDb, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const D1 = '00000000-0000-4000-8000-0000000000e1';
const ORIGINAL = '01900000-0000-7000-8000-00000004b001';
// A 1×1 PNG as a data: URL (what a paste from a screenshot tool carries).
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const transfer = (html: string, text = '', files: File[] = []) => ({
  getData: (t: string) => (t === 'text/html' ? html : t === 'text/plain' ? text : ''),
  files,
});

describe('Lexical is pinned and is its own chunk', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8')) as { dependencies: Record<string, string> };
  it('pins every Lexical package to the G-04 version', () => {
    const lexical = Object.entries(pkg.dependencies).filter(([n]) => n === 'lexical' || n.startsWith('@lexical/'));
    expect(lexical.length).toBeGreaterThanOrEqual(9);
    for (const [, v] of lexical) expect(v).toBe('0.53.0');
  });
  it('imports Lexical from one module only, and that module only dynamically', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(f)) files.push(p);
      }
    };
    walk(join(__dirname, '../src'));
    const importers = files.filter((f) => /from '(lexical|@lexical\/[^']+)'/.test(readFileSync(f, 'utf8')));
    expect(importers.map((f) => f.replace(/.*\/src\//, ''))).toEqual(['composer/lexicalEditor.ts']);
    const statics = files.filter((f) => /^import [^;]*from '[./]*composer\/lexicalEditor'/m.test(readFileSync(f, 'utf8'))
      && !/^import type/m.test(readFileSync(f, 'utf8').match(/^import [^;]*composer\/lexicalEditor'/m)?.[0] ?? ''));
    expect(statics.map((f) => f.replace(/.*\/src\//, ''))).toEqual([]);
    expect(readFileSync(join(__dirname, '../src/features/mail/RichEditor.tsx'), 'utf8')).toContain("import('../../composer/lexicalEditor')");
  });
});

describe('rich text helpers', () => {
  it('derives the plain-text alternative from the HTML', () => {
    expect(htmlToText('<p>Merhaba <strong>dünya</strong></p><p dir="auto">שלום עולם</p>')).toBe('Merhaba dünya\nשלום עולם');
    expect(htmlToText('<ul><li>bir</li><li>iki</li></ul><ol><li>üç</li><li>dört</li></ol>')).toBe('- bir\n- iki\n1. üç\n2. dört');
    expect(htmlToText('<blockquote><p>alıntı</p><p>ikinci</p></blockquote><p>son</p>')).toBe('> alıntı\n> ikinci\nson');
    expect(htmlToText('<p><a href="https://acme.com.tr/fiyat">fiyat listesi</a> ve <a href="mailto:a@b.co">a@b.co</a></p>'))
      .toBe('fiyat listesi <https://acme.com.tr/fiyat> ve a@b.co');
    expect(htmlToText('<p>önce<br>sonra</p><p><br></p><p>son</p>')).toBe('önce\nsonra\n\nson');
    expect(htmlToText('<p><img src="cid:x@y" alt="grafik"> ekte</p>')).toBe('[grafik] ekte');
    expect(htmlToText('<pre>satır 1\nsatır 2</pre>')).toBe('satır 1\nsatır 2');
    expect(htmlToText('')).toBe('');
  });
  it('turns plain text into paragraphs without interpreting markup', () => {
    const html = textToHtml('<b>kalın değil</b>\n\nşu & bu');
    expect(html).toBe('<p dir="auto">&lt;b&gt;kalın değil&lt;/b&gt;</p><p dir="auto"><br></p><p dir="auto">şu &amp; bu</p>');
    expect(htmlToText(html)).toBe('<b>kalın değil</b>\n\nşu & bu');
  });
  it('appends signature and quoted history outside the document, and splits them off again', () => {
    const composed = composeHtml({ html: '<p>Merhaba</p>', signature: 'Ayşe\n<Acme>', quote: '> eski <script>x</script>' });
    expect(composed).toBe('<p dir="auto">Merhaba</p>'
      + '<div class="towhom-signature" dir="auto">-- <br>Ayşe<br>&lt;Acme&gt;</div>'
      + '<blockquote class="towhom-quote" dir="auto">&gt; eski &lt;script&gt;x&lt;/script&gt;</blockquote>');
    const { html, tail } = splitComposed(composed);
    expect(html).toBe('<p dir="auto">Merhaba</p>');
    expect(htmlToText(tail)).toBe('-- \nAyşe\n<Acme>\n> eski <script>x</script>');
    expect(splitComposed('<p>yalnız</p>')).toEqual({ html: '<p>yalnız</p>', tail: '' });
    expect(composeHtml({ html: '<p>x</p>' })).toBe('<p dir="auto">x</p>');
  });
  it('sends the HTML and only well-formed inline images', () => {
    const base: DraftInput = { draftId: D1, accountId: 'acc-1', to: ['a@acme.com.tr'], cc: [], subject: 'S', body: 'x' };
    expect(draftContent(base)).toEqual({ to: ['a@acme.com.tr'], cc: [], subject: 'S', body_text: 'x' });
    const rich = draftContent({ ...base, html: '<p dir="auto">x</p>', inline: { 'p1@towhom.invalid': PNG } });
    expect(rich.body_html).toBe('<p dir="auto">x</p>');
    expect(rich.inline_parts).toEqual([{ content_id: 'p1@towhom.invalid', content_type: 'image/png', data: PNG.split(',')[1] }]);
    expect(inlinePart('a', 'data:image/jpg;base64,AAAA')?.content_type).toBe('image/jpeg');
    expect(inlinePart('a', 'data:image/svg+xml;base64,AAAA')).toBeNull();
    expect(inlinePart('a', 'https://tracker.example/p.png')).toBeNull();
  });
});

describe('the local draft rules for rich drafts', () => {
  const input = (over: Partial<DraftInput> = {}): DraftInput => ({
    draftId: D1, accountId: 'acc-1', to: ['a@acme.com.tr'], cc: [], subject: 'S', body: 'x', ...over,
  });
  it('keeps the HTML and its inline images', () => {
    const d = checkDraft(input({ html: '<p>x</p>', inline: { 'p1@towhom.invalid': PNG } }));
    expect(d.html).toBe('<p>x</p>');
    expect(d.inline).toEqual({ 'p1@towhom.invalid': PNG });
    expect('html' in checkDraft(input())).toBe(false);
    expect('inline' in checkDraft(input({ html: '<p>x</p>', inline: {} }))).toBe(false);
  });
  it('refuses inline images without HTML, bad Content-IDs, non-raster or oversized images, too many, too large HTML', () => {
    const bad = (over: Partial<DraftInput>, problem: string) => {
      try {
        checkDraft(input(over));
      } catch (e) {
        expect(e).toBeInstanceOf(DraftError);
        expect((e as DraftError).problem).toBe(problem);
        return;
      }
      throw new Error(`accepted ${JSON.stringify(over).slice(0, 80)}`);
    };
    bad({ inline: { a: PNG } }, 'bad_attachment');
    bad({ html: '<p/>', inline: { 'a b': PNG } }, 'bad_attachment');
    bad({ html: '<p/>', inline: { 'a>\r\nBcc: x@y.z': PNG } }, 'bad_attachment');
    bad({ html: '<p/>', inline: { a: 'data:image/svg+xml;base64,PHN2Zz4=' } }, 'bad_attachment');
    bad({ html: '<p/>', inline: { a: 'https://tracker.example/p.png' } }, 'bad_attachment');
    bad({ html: '<p/>', inline: { a: `data:image/png;base64,${'A'.repeat(256 * 1024)}` } }, 'bad_attachment');
    const many = Object.fromEntries(Array.from({ length: MAX_INLINE_PARTS + 1 }, (_, i) => [`i${i}@x`, PNG]));
    bad({ html: '<p/>', inline: many }, 'too_large');
    bad({ html: 'x'.repeat(1024 * 1024) }, 'too_large');
  });
});

describe('the Lexical editor behind the paste policy', () => {
  let host: HTMLDivElement | null = null;
  let ed: RichEditor | null = null;
  afterEach(() => {
    ed?.destroy();
    ed = null;
    host?.remove();
    host = null;
  });
  const mount = (inline: Record<string, string> = {}, changes: string[] = [], pasted: Record<string, string>[] = []) => {
    host = document.createElement('div');
    document.body.append(host);
    let n = 0;
    ed = mountRichEditor(host, {
      inline: () => inline,
      onChange: (h) => changes.push(h),
      onInline: (parts) => {
        pasted.push(parts);
        Object.assign(inline, parts);
      },
      newCid: () => `pasted-${++n}@towhom.invalid`,
      changeDelayMs: 5,
    });
    return ed;
  };

  it('exports cid: images and dir="auto" blocks without editor attributes', () => {
    const e = mount({ 'a@x': PNG });
    e.setHtml('<p>Merhaba <strong>dünya</strong></p><h2>Başlık</h2><ul><li>bir</li></ul><p>שלום <img src="cid:a@x" alt="grafik"></p>');
    const html = e.html();
    expect(html).toContain('<strong>dünya</strong>');
    expect(html).toContain('<img src="cid:a@x" alt="grafik">');
    expect(html).not.toMatch(/class=|style=|data-/);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const blocks = Array.from(doc.body.querySelectorAll('p, h2, ul, li'));
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    for (const b of blocks) expect(b.getAttribute('dir')).toBe('auto');
    // The editor shows the part itself, never a remote address.
    const shown = e.root.querySelector('img[data-cid="a@x"]');
    expect(shown?.getAttribute('src')).toBe(PNG);
  });

  it('cleans pasted HTML before Lexical parses it', () => {
    const pasted: Record<string, string>[] = [];
    const e = mount({}, [], pasted);
    e.setHtml('<p>Önce</p>');
    e.paste(transfer(
      '<meta http-equiv="refresh" content="0;url=https://evil.example"><p onclick="x()">Rapor <b style="font-weight:normal">'
      + '<span style="font-weight:700">kalın</span></b><script>alert(1)</script></p>'
      + '<p><a href="javascript:alert(1)">tıkla</a> <a href="https://acme.com.tr">site</a></p>'
      + '<p><img src="https://tracker.example/pixel.gif"><img src="' + PNG + '"></p>',
    ));
    const html = e.html();
    expect(html).not.toMatch(/script|alert|onclick|refresh|javascript|tracker\.example/);
    expect(html).toContain('<strong>kalın</strong>');
    expect(html).toContain('<a href="https://acme.com.tr">site</a>');
    expect(html).toContain('tıkla');
    expect(html).toContain('<img src="cid:pasted-1@towhom.invalid">');
    expect(pasted).toEqual([{ 'pasted-1@towhom.invalid': PNG }]);
    expect(e.root.querySelector('img[data-cid="pasted-1@towhom.invalid"]')?.getAttribute('src')).toBe(PNG);
    expect(e.root.innerHTML).not.toContain('tracker.example');
  });

  it('routes real paste and drop events through the policy, never Lexical\'s own clipboard format', () => {
    const e = mount();
    e.setHtml('<p>x</p>');
    const fire = (type: 'paste' | 'drop', data: object) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, type === 'paste' ? 'clipboardData' : 'dataTransfer', { value: data });
      e.root.dispatchEvent(ev);
      return ev;
    };
    const lexicalJson = JSON.stringify({ namespace: 'x', nodes: [{ type: 'link', url: 'javascript:alert(1)', children: [] }] });
    const pasted = fire('paste', {
      getData: (t: string) => (t === 'text/html' ? '<p>A<img src="https://tracker.example/a.gif" onerror="x()"></p>'
        : t === 'application/x-lexical-editor' ? lexicalJson : ''),
      types: ['text/html', 'application/x-lexical-editor'], files: [],
    });
    expect(pasted.defaultPrevented).toBe(true);
    const dropped = fire('drop', { getData: (t: string) => (t === 'text/html' ? '<p>B<script>alert(2)</script></p>' : ''), types: ['text/html'], files: [] });
    expect(dropped.defaultPrevented).toBe(true);
    const html = e.html();
    expect(htmlToText(html)).toContain('A');
    expect(htmlToText(html)).toContain('B');
    expect(html).not.toMatch(/tracker|onerror|script|alert|javascript/);
  });

  it('pastes plain text without control characters and literal markup as text', () => {
    const e = mount();
    e.setHtml('<p></p>');
    e.paste(transfer('', 'a\u0000b\u0007c <b>d</b>'));
    expect(htmlToText(e.html())).toBe('abc <b>d</b>');
    expect(e.html()).not.toContain('<b>');
  });

  it('reports changes after the user stops, never per keystroke, and flushes before a save', async () => {
    const changes: string[] = [];
    const e = mount({}, changes);
    e.setHtml('<p>başlangıç</p>');
    for (const ch of 'abc') e.paste(transfer('', ch));
    expect(changes).toEqual([]); // loading a document is not a change; typing waits for the pause
    await new Promise((r) => setTimeout(r, 30));
    expect(changes.length).toBe(1);
    expect(htmlToText(changes[0] ?? '')).toBe('başlangıçabc'); // the caret starts at the end of a loaded document
    e.paste(transfer('', 'd'));
    const now = e.flush();
    expect(changes.length).toBe(2);
    expect(changes[1]).toBe(now);
  });

  it('types within the 30 ms budget with very large quoted history outside the document (G-04)', () => {
    const quote = document.createElement('pre');
    // ~860 KB of quoted history, rendered outside the editable document as the composer does.
    quote.textContent = Array.from({ length: 4200 }, (_, i) => `> ${i} ${'eski ileti satırı '.repeat(11)}`).join('\n');
    document.body.append(quote);
    try {
      const e = mount();
      e.setHtml(textToHtml('Merhaba,\n\nyanıtım aşağıda.'));
      const times: number[] = [];
      for (let i = 0; i < 120; i++) {
        const t0 = performance.now();
        e.paste(transfer('', i % 20 === 19 ? ' ' : 'ş'));
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      const median = times[Math.floor(times.length / 2)] ?? Infinity;
      expect(quote.textContent.length).toBeGreaterThan(800_000);
      expect(e.root.textContent?.length).toBeLessThan(200);
      expect(median).toBeLessThan(30);
    } finally {
      quote.remove();
    }
  });
});

// --- The composer -------------------------------------------------------------------------------------------------

async function jsdomDb() {
  const real = await memDb();
  const fix = (bind: unknown) => (Array.isArray(bind)
    ? bind.map((v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v)) : bind);
  return wrapDb(real, {
    exec: ((sql: string, opts?: { bind?: unknown }) => (opts ? real.exec(sql, { ...opts, bind: fix(opts.bind) } as never) : real.exec(sql))) as never,
  });
}

async function openStore() {
  const store = await LocalStore.open({ db: await jsdomDb(), profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account('acc-1'));
  return store;
}

function caller(store: LocalStore): MailStoreCaller {
  return {
    call: (m: string, ...a: unknown[]) => (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[m]?.(...a),
  } as unknown as MailStoreCaller;
}

let host: HTMLDivElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
});

const settle = () => act(async () => {
  let last = '';
  let quiet = 0;
  for (let i = 0; i < 400 && quiet < 6; i++) {
    await new Promise((r) => setTimeout(r, 3));
    const now = host?.innerHTML ?? '';
    quiet = now === last ? quiet + 1 : 0;
    last = now;
  }
});

/** Captures the mounted editor so the test can paste into it (the paste path a real paste event takes). */
function capture() {
  const box: { ed: RichEditor | null } = { ed: null };
  const load = async () => {
    const m = await import('../src/composer/lexicalEditor');
    return {
      ...m,
      mountRichEditor: (el: HTMLElement, o: Parameters<typeof m.mountRichEditor>[1]) => {
        box.ed = m.mountRichEditor(el, o);
        return box.ed;
      },
    };
  };
  return { box, load };
}

async function render(props: Partial<ComposerProps> & { store: MailStoreCaller }) {
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const { box, load } = capture();
  let n = 0;
  await act(async () => root.render(
    <I18nProvider locale="tr">
      <Composer accountId="acc-1" newId={() => D1} signature="" {...props}
        richEditor={{ load, options: { changeDelayMs: 5, newCid: () => `pasted-${++n}@towhom.invalid` } }} />
    </I18nProvider>,
  ));
  await settle();
  const el = host;
  const type = async (sel: string, v: string) => {
    const i = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(sel);
    if (!i) throw new Error(`missing ${sel}`);
    const proto = i instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(i, v);
      i.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const click = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`missing ${sel}`);
    await act(async () => b.click());
    await settle();
  };
  const paste = async (html: string, text = '') => {
    await act(async () => box.ed?.paste(transfer(html, text)));
    await settle();
  };
  /** The switch stands in the More menu of the action bar (P22.05); without `to` it says what is chosen. */
  const format = async (to?: 'rich' | 'plain') => {
    await click('[data-action="format-more"]');
    const chosen = el.querySelector('[role="menuitemradio"][aria-checked="true"]')?.getAttribute('data-action')?.slice('format-'.length);
    await click(to ? `[data-action="format-${to}"]` : '[data-action="format-more"]');
    return chosen;
  };
  return { el, type, click, paste, format, box, unmount: () => act(() => root.unmount()) };
}

const reply: ReplyContext = {
  mode: 'reply',
  original: {
    from: ['can@partner.com'], to: ['ayse@acme.com.tr'], cc: [], subject: 'Teklif', sender: 'Can',
    receivedAt: '2026-12-10T09:00:00Z', text: 'Eski ileti Canary-Alinti-77\nikinci satır', messageId: ORIGINAL,
  },
};

describe('the composer in rich text', () => {
  it('is plain by default; switching to rich keeps the text and saves HTML with its plain-text alternative', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store) });
    expect(ui.el.querySelector('textarea#composer-body')).not.toBeNull();
    expect(await ui.format()).toBe('plain');
    await ui.type('#composer-to', 'can@partner.com');
    await ui.type('#composer-subject', 'Teklif');
    await ui.type('#composer-body', 'Merhaba,\nשלום');
    await ui.format('rich');
    expect(ui.el.querySelector('[data-part="rich"]')?.getAttribute('data-editor')).toBe('ready');
    const root = ui.el.querySelector<HTMLElement>('#composer-body');
    expect(root?.getAttribute('contenteditable')).toBe('true');
    expect(root?.getAttribute('aria-labelledby')).toBe('composer-body-label');
    expect(root?.textContent).toContain('שלום');
    await ui.paste('<p>Fiyat <b>listesi</b></p>');
    await ui.click('[data-action="save-draft"]');
    const [d] = await store.listDrafts('acc-1');
    expect(d?.html).toContain('<strong>listesi</strong>');
    expect(d?.html).toMatch(/^<p dir="auto">/);
    expect(d?.body.startsWith('Merhaba,\nשלום')).toBe(true);
    expect(d?.body).toContain('Fiyat listesi');
    expect(d?.body).not.toMatch(/</);
    // Back to plain text: the text stays, the HTML is gone from the next save.
    await ui.format('plain');
    expect(ui.el.querySelector('textarea#composer-body')).not.toBeNull();
    await ui.click('[data-action="save-draft"]');
    const [p] = await store.listDrafts('acc-1');
    expect(p?.html).toBeUndefined();
    expect(p?.body).toBe(d?.body);
    await ui.unmount();
  });

  it('keeps quoted history and signature outside the document; a reopened draft keeps them once', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store), reply, signature: 'Ayşe\nAcme' });
    await ui.format('rich');
    const root = ui.el.querySelector<HTMLElement>('#composer-body');
    expect(root?.textContent ?? '').not.toContain('Canary-Alinti-77');
    expect(ui.el.querySelector('[data-part="quote"]')?.textContent).toContain('Canary-Alinti-77');
    await ui.paste('<p>Uygun, teşekkürler.</p>');
    await ui.click('[data-action="save-draft"]');
    const [d] = await store.listDrafts('acc-1');
    const html = d?.html ?? '';
    expect(html.indexOf('Uygun')).toBeLessThan(html.indexOf('class="towhom-signature"'));
    expect(html.indexOf('class="towhom-signature"')).toBeLessThan(html.indexOf('class="towhom-quote"'));
    expect(html.match(/Canary-Alinti-77/g)?.length).toBe(1);
    expect(d?.body).toContain('Uygun, teşekkürler.\n\n-- \nAyşe\nAcme\n\n');
    expect(d?.body).toContain('Canary-Alinti-77');
    expect(d?.originalMessageId).toBe(ORIGINAL);
    await ui.unmount();

    // Reopened: the editor holds only the document; the signature and quote are shown outside and saved once.
    const again = await render({ store: caller(store), draft: d as LocalDraft });
    expect(await again.format()).toBe('rich');
    const r2 = again.el.querySelector<HTMLElement>('#composer-body');
    expect(r2?.textContent).toContain('Uygun, teşekkürler.');
    expect(r2?.textContent ?? '').not.toContain('Canary-Alinti-77');
    expect(r2?.textContent ?? '').not.toContain('Ayşe');
    expect(again.el.querySelector('[data-part="quote"]')?.textContent).toContain('Canary-Alinti-77');
    await again.paste('', ' Ek not.');
    await again.click('[data-action="save-draft"]');
    const [e] = await store.listDrafts('acc-1');
    expect(e?.html?.match(/Canary-Alinti-77/g)?.length).toBe(1);
    expect(e?.html?.match(/towhom-signature/g)?.length).toBe(1);
    expect(e?.body.match(/Canary-Alinti-77/g)?.length).toBe(1);
    expect(e?.body).toContain('-- \nAyşe');
    await again.unmount();
  });

  it.each(['open', 'closed'])('a reopened draft whose original arrives late gets the quote after its signature, once (%s, P22.22)', async (way) => {
    const store = await openStore();
    const known: ReplyContext = { mode: 'reply', original: { ...reply.original, from: [], to: [], text: '' } };
    let arrive: (full: ReplyContext) => void = () => undefined;
    const rest = new Promise<ReplyContext>((res) => {
      arrive = res;
    });
    const first = await render({ store: caller(store), reply: known, rest, signature: 'Ayşe\nAcme' });
    await first.format('rich');
    await first.paste('<p>Uygun, teşekkürler.</p>');
    await first.unmount();
    await settle();
    const [d] = await store.listDrafts('acc-1');
    expect(d?.html).toContain('towhom-signature');
    expect(d?.html).not.toContain('towhom-quote');
    const again = await render({ store: caller(store), draft: d as LocalDraft, reply: known, rest });
    expect(again.el.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
    if (way === 'closed') await again.unmount();
    await act(async () => arrive(reply));
    await settle();
    if (way === 'open') {
      expect(again.el.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);
      expect(again.el.querySelector('[data-part="quote"]')?.textContent).toMatch(/Ayşe[^]*Canary-Alinti-77/);
      await again.click('[data-action="save-draft"]');
      await again.unmount();
    }
    for (let i = 0; i < 50 && !(await store.listDrafts('acc-1'))[0]?.to.length; i++) await settle();
    const [e] = await store.listDrafts('acc-1');
    expect(e?.to).toEqual(['can@partner.com']);
    expect(e?.html).toMatch(/Uygun[^]*towhom-signature[^]*towhom-quote[^]*Canary-Alinti-77/);
    expect(e?.html?.match(/towhom-signature/g)?.length).toBe(1);
    for (const text of [e?.html, e?.body]) expect(text?.match(/Canary-Alinti-77/g)?.length).toBe(1);
  });

  it('keeps pasted images as cid: parts, saves only the referenced ones and sends them with the draft', async () => {
    const store = await openStore();
    const ui = await render({ store: caller(store) });
    await ui.type('#composer-to', 'can@partner.com');
    await ui.format('rich');
    await ui.paste(`<p>Grafik:</p><p><img src="${PNG}"><img src="https://tracker.example/p.gif"></p>`);
    expect(ui.el.querySelector('[data-rich-notice="remoteDropped"]')).not.toBeNull();
    const img = ui.el.querySelector('#composer-body img[data-cid="pasted-1@towhom.invalid"]');
    expect(img?.getAttribute('src')).toBe(PNG);
    await ui.click('[data-action="save-draft"]');
    const [d] = await store.listDrafts('acc-1');
    expect(d?.html).toContain('<img src="cid:pasted-1@towhom.invalid">');
    expect(d?.html).not.toContain('tracker.example');
    expect(d?.inline).toEqual({ 'pasted-1@towhom.invalid': PNG });

    // The queued send carries body_html and the inline part.
    await ui.click('[data-action="send"]');
    const queued = (await store.listDrafts('acc-1'))[0] as LocalDraft;
    expect(queued.status).toBe('pending_send');
    const created: CreateDraftOptions[] = [];
    const api: DraftApi = {
      createDraft: async (o) => {
        created.push(o);
        return { draft_id: D1, account_id: 'acc-1', revision: 1, held: false } as Draft;
      },
      getDraft: async () => { throw new Error('unused'); },
      updateDraft: async () => { throw new Error('unused'); },
      sendDraft: async () => ({ operation_id: 'op', state: 'pending_undo' }) as never,
    };
    const queue: DraftQueue = {
      listDrafts: async () => [{ ...queued, sendAfter: null }],
      claimSend: async () => ({ ...queued, sendAfter: null }),
      pinSendRevision: async (_d, _k, r) => r,
      moveSend: async () => null,
      recordDraftProvider: async () => undefined,
      releaseSend: async () => undefined,
      finishSend: async () => undefined,
      failSend: async () => undefined,
    };
    await dispatchPendingSends(queue, api);
    const content = created[0]?.body.content;
    expect(content?.body_html).toBe(d?.html);
    expect(content?.body_text).toBe(d?.body);
    expect(content?.inline_parts).toEqual([{ content_id: 'pasted-1@towhom.invalid', content_type: 'image/png', data: PNG.split(',')[1] }]);
    await ui.unmount();
  });

  it('refuses to send a document that shows an image the draft does not hold', async () => {
    const store = await openStore();
    const broken = await store.saveDraft({
      draftId: D1, accountId: 'acc-1', to: ['can@partner.com'], cc: [], subject: 'S', body: 'x',
      html: '<p dir="auto">x <img src="cid:gone@towhom.invalid"></p>',
    });
    const ui = await render({ store: caller(store), draft: broken });
    await ui.click('[data-action="send"]');
    expect(ui.el.querySelector('[data-rich-notice="missingImage"]')).not.toBeNull();
    expect((await store.listDrafts('acc-1'))[0]?.status).toBe('draft');
    await ui.unmount();
  });
});
