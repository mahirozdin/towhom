// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P11.08 acceptance — UX-11 in the UI (docs/product/ux.md UX-11; sync.md "Attachments": "sanitized filenames;
// declared vs sniffed MIME check; size limits; sandboxed preview; no auto-open of executables"; mime-reader rule
// "Never auto-open executables"). Expected:
//   * a preview happens only on click, only for raster images and plain text, only when the bytes really are what the
//     name/type claim (signature check), within the size bound, inside a sandboxed frame under the reader CSP; text is
//     escaped; anything else is refused with a reason and never shown;
//   * the preview is a dialog (P22.04); an executable is marked, has no preview, and is saved only from its warning there; nothing is ever opened — saving
//     hands the cleaned name and the bytes to the saver;
//   * an unavailable backend is stated (EN and TR);
//   * the explorer and the contacts view read the store with the user's filters, show the message each file came with,
//     a contact's history with roles and the files they sent; the reader lists a message's files without inline parts.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AttachmentExplorer } from '../src/features/mail/AttachmentExplorer';
import { AttachmentItem } from '../src/features/mail/Attachments';
import {
  AttachmentUnavailableError, PREVIEW_MAX_IMAGE_BYTES, buildPreview, previewDocument, saveName, sniffImage,
  type AttachmentServices, type AttachmentSource,
} from '../src/features/mail/attachmentFiles';
import { ContactsExplorer } from '../src/features/mail/ContactsExplorer';
import { MessageCard } from '../src/features/mail/MessageReader';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { READER_CSP } from '../src/reader/policy';
import type { AttachmentEntry, AttachmentMeta, Contact } from '../src/store/attachments';
import { pendingImportance } from '../src/store/importance';
import type { ContactHistoryItem, StoredMessage } from '../src/store/localStore';
import type { MailStoreCaller } from '../src/store/mailbox';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const GIF = new TextEncoder().encode('GIF89a....');
const WEBP = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 1, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
const MZ = Uint8Array.from([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0]);
const meta = (partId: string, filename: string, mimeType: string, size = 1200): AttachmentMeta => ({ partId, filename, mimeType, size });
const AT = { accountId: 'acc-a', messageId: 'm1' };

let host: HTMLElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
});
const settle = () => act(async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
});

async function render(node: React.ReactNode, locale: Locale = 'en') {
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<I18nProvider locale={locale}>{node}</I18nProvider>));
  await settle();
  const el = host;
  const click = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`missing ${sel}`);
    await act(async () => b.click());
    await settle();
  };
  const input = (sel: string, value: string) => act(async () => {
    const i = el.querySelector<HTMLInputElement | HTMLSelectElement>(sel);
    if (!i) throw new Error(`missing ${sel}`);
    const proto = i instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(i, value);
    i.dispatchEvent(new Event(i instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
  return { el, click, input, unmount: () => act(() => root.unmount()) };
}

function services(bytes: Record<string, Uint8Array | Error>) {
  const fetched: string[] = [];
  const saved: [string, number][] = [];
  const source = vi.fn<AttachmentSource>(async (ref) => {
    fetched.push(ref.partId);
    const b = bytes[ref.partId];
    if (b instanceof Error) throw b;
    if (!b) throw new Error('no such part');
    return { bytes: b, type: 'application/octet-stream' };
  });
  const s: AttachmentServices = { source, save: (name, b) => {
    saved.push([name, b.length]);
    return 'saved';
  } };
  return { services: s, fetched, saved, source };
}

describe('preview checks (pure)', () => {
  it('sniffs raster images by signature only', () => {
    expect(sniffImage(PNG)).toBe('image/png');
    expect(sniffImage(JPEG)).toBe('image/jpeg');
    expect(sniffImage(GIF)).toBe('image/gif');
    expect(sniffImage(WEBP)).toBe('image/webp');
    expect(sniffImage(MZ)).toBeNull();
    expect(sniffImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
  });

  it('builds a preview only when the bytes check out, and keeps it inside the reader CSP', () => {
    const img = buildPreview(meta('1', 'photo.png', 'image/png'), PNG);
    expect(img).toEqual({ kind: 'image', dataUrl: `data:image/png;base64,${btoa(String.fromCharCode(...PNG))}` });
    // the served type is the sniffed one: a JPEG named .png previews as JPEG, never as what the name says
    expect(buildPreview(meta('1', 'photo.png', 'image/png'), JPEG)).toMatchObject({ kind: 'image', dataUrl: expect.stringMatching(/^data:image\/jpeg;base64,/) });
    expect(buildPreview(meta('1', 'photo.png', 'image/png'), MZ)).toEqual({ kind: 'refused', reason: 'mismatch' });
    expect(buildPreview(meta('1', 'big.png', 'image/png'), new Uint8Array(PREVIEW_MAX_IMAGE_BYTES + 1))).toEqual({ kind: 'refused', reason: 'too_large' });
    expect(buildPreview(meta('1', 'notes.txt', 'text/plain'), MZ)).toEqual({ kind: 'refused', reason: 'mismatch' });
    expect(buildPreview(meta('1', 'setup.exe', 'image/png'), PNG)).toEqual({ kind: 'refused', reason: 'not_previewable' });
    expect(buildPreview(meta('1', 'a.svg', 'image/svg+xml'), PNG)).toEqual({ kind: 'refused', reason: 'not_previewable' });
    const text = buildPreview(meta('1', 'notlar.txt', 'text/plain'), new TextEncoder().encode('<script>alert(1)</script> Şükrü "ı"'));
    expect(text).toEqual({ kind: 'text', text: '<script>alert(1)</script> Şükrü "ı"' });
    const doc = previewDocument(text as { kind: 'text'; text: string }, 'notlar.txt');
    expect(doc).toContain(`content="${READER_CSP}"`);
    expect(doc).not.toContain('<script>');
    expect(doc).toContain('&#60;script&#62;alert(1)&#60;/script&#62; Şükrü &#34;ı&#34;');
    expect(previewDocument(img as { kind: 'image'; dataUrl: string }, '"><script>x</script>')).not.toContain('<script>');
  });

  it('saves under the cleaned name', () => {
    expect(saveName('../../report‮fdp.exe')).toBe('reportfdp.exe');
    expect(saveName('../')).toBe('attachment');
  });
});

describe('an attachment in the UI', () => {
  const DIALOG = '[role="dialog"].file-preview';
  it('previews an image on click inside a sandboxed frame; one fetch serves preview and save', async () => {
    const s = services({ 2: PNG });
    const { el, click } = await render(<AttachmentItem meta={meta('2', 'photo.png', 'image/png', 2048)} at={AT} services={s.services} />);
    expect(s.fetched).toEqual([]);
    expect(el.querySelector('.attachment-name')?.textContent).toBe('photo.png');
    expect(el.querySelector('.attachment-meta')?.textContent).toBe('Image · 2 kB');
    expect(el.querySelector('iframe')).toBeNull();
    await click('[data-action="attachment-preview"]');
    expect(el.querySelector(`${DIALOG} h2`)?.textContent).toBe('photo.png');
    expect(el.querySelector(`${DIALOG} [data-action="file-next"]`)).toBeNull(); // the only one
    const frame = el.querySelector('iframe.attachment-preview');
    expect(frame?.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame?.getAttribute('srcdoc')).toContain('src="data:image/png;base64,');
    expect(frame?.getAttribute('srcdoc')).toContain(READER_CSP);
    expect(frame?.getAttribute('title')).toBe('Preview of photo.png');
    await click(`${DIALOG} [data-action="attachment-save"]`);
    expect(s.saved).toEqual([['photo.png', PNG.length]]);
    expect(el.querySelector(`${DIALOG} [role="status"]`)?.textContent).toBe('Saved. ToWhom does not open saved files.');
    expect(s.fetched).toEqual(['2']);
    await click('[data-action="file-close"]');
    expect(el.querySelector('iframe')).toBeNull();
    expect(el.querySelector('.attachment')?.getAttribute('data-save')).toBe('saved');
  });

  it('refuses a program disguised as an image and never shows it', async () => {
    const s = services({ 3: MZ });
    const { el, click } = await render(<AttachmentItem meta={meta('3', 'photo.png', 'image/png')} at={AT} services={s.services} />);
    await click('[data-action="attachment-preview"]');
    expect(el.querySelector('iframe')).toBeNull();
    expect(el.querySelector('[data-refused]')?.getAttribute('data-refused')).toBe('mismatch');
    expect(el.querySelector('[data-refused] p')?.textContent).toBe("No preview: the file's content does not match its type. You can still save it.");
    await click('[data-refused] [data-action="attachment-save"]');
    expect(s.saved).toEqual([['photo.png', MZ.length]]);
  });

  it('an executable is marked, has no preview and is saved only after a confirmation; nothing opens it', async () => {
    const s = services({ 4: MZ });
    const { el, click } = await render(<AttachmentItem meta={meta('4', 'Fatura.pdf‮exe.scr', 'application/pdf')} at={AT} services={s.services} />);
    expect(el.querySelector('.attachment')?.getAttribute('data-kind')).toBe('executable');
    expect(el.querySelector('.attachment-name')?.textContent).toBe('Fatura.pdfexe.scr');
    // the file and its icon both lead to the warning
    for (const action of ['attachment-preview', 'attachment-save']) {
      await click(`.attachment [data-action="${action}"]`);
      expect(el.querySelector(`${DIALOG} [data-warning="executable"]`)?.textContent).toContain('ToWhom never opens it');
      expect(document.activeElement?.getAttribute('data-action')).toBe('attachment-save-cancel');
      expect(s.fetched).toEqual([]);
      await click('[data-action="attachment-save-cancel"]');
      expect(el.querySelector(DIALOG)).toBeNull();
    }
    expect(s.saved).toEqual([]);
    await click('.attachment [data-action="attachment-save"]');
    await click('[data-action="attachment-save-confirm"]');
    expect(s.saved).toEqual([['Fatura.pdfexe.scr', MZ.length]]);
    expect(el.querySelector('iframe')).toBeNull();
  });

  it('previews text escaped, asks for no PDF, and states an unavailable server in Turkish', async () => {
    const s = services({ 5: new TextEncoder().encode('<b>kalın değil</b>'), 6: new AttachmentUnavailableError() });
    const { el, click } = await render(
      <ul>
        <AttachmentItem meta={meta('5', 'notlar.txt', 'text/plain')} at={AT} services={s.services} />
        <AttachmentItem meta={meta('6', 'görsel.jpg', 'image/jpeg')} at={AT} services={s.services} />
        <AttachmentItem meta={meta('7', 'Kasım.pdf', 'application/pdf')} at={AT} services={s.services} />
      </ul>, 'tr');
    await click('[data-part-id="5"] [data-action="attachment-preview"]');
    expect(el.querySelector(`${DIALOG} iframe`)?.getAttribute('srcdoc')).toContain('&#60;b&#62;kalın değil&#60;/b&#62;');
    expect(el.querySelector(`${DIALOG} iframe`)?.getAttribute('data-preview-kind')).toBe('text');
    await click('[data-action="file-close"]');
    await click('[data-part-id="6"] [data-action="attachment-preview"]');
    expect(el.querySelector(`${DIALOG} [role="alert"] p`)?.textContent).toBe('Bu dosya şu anda sunucudan alınamıyor.');
    await click('[data-action="attachment-retry"]');
    expect(s.fetched).toEqual(['5', '6', '6']);
    await click('[data-action="file-close"]');
    await click('[data-part-id="7"] [data-action="attachment-preview"]');
    expect(el.querySelector(`${DIALOG} h3`)?.textContent).toBe('PDF burada önizlenmez');
    expect(s.fetched).toEqual(['5', '6', '6']);
    expect(el.querySelector('[data-part-id="7"] .attachment-meta')?.textContent).toMatch(/^PDF · /);
  });
});

const stored = (id: string, subject: string, receivedAt: string, attachments?: AttachmentMeta[]): StoredMessage => ({
  messageId: id, accountId: 'acc-a', threadId: `t-${id}`, receivedAt, flags: { seen: true, flagged: false, answered: false, draft: false },
  size: 1, revision: 1, folderIds: [], envelope: { sender: 'Ayşe Yılmaz <ayse@ornek.com.tr>', subject, snippet: '', ...(attachments ? { attachments } : {}) },
  pending: false, importance: pendingImportance(),
});

function fakeStore() {
  const calls: [string, unknown[]][] = [];
  const entry = (messageId: string, partId: string, filename: string, mimeType: string, kind: AttachmentEntry['attachment']['kind']): AttachmentEntry => ({
    messageId, accountId: 'acc-a', threadId: `t-${messageId}`, receivedAt: '2026-11-20T09:00:00Z', sender: 'Ayşe Yılmaz <ayse@ornek.com.tr>',
    subject: 'Kurulum', attachment: { partId, filename, mimeType, size: 4000, kind },
  });
  const contact: Contact = {
    contactId: 'k-ayse', address: 'ayse@ornek.com.tr', name: 'Ayşe Yılmaz', messages: 3, sent: 2, received: 1,
    firstAt: '2026-11-03T09:00:00Z', lastAt: '2026-11-20T09:00:00Z', accountIds: ['acc-a'],
  };
  const history: ContactHistoryItem[] = [
    { message: stored('t3', 'Kurulum', '2026-11-20T09:00:00Z'), roles: ['from'] },
    { message: stored('t2', 'Ölçüm', '2026-11-10T09:00:00Z'), roles: ['to', 'cc'] },
  ];
  const api: Record<string, (...a: never[]) => unknown> = {
    listAttachments: (q: { text?: string; kind?: string; contactId?: string }) => ({
      items: q.text === 'yok' ? [] : [entry('t3', '2', 'kurulum.exe', 'application/octet-stream', 'executable'), entry('t3', '3', 'rapor.txt', 'text/plain', 'text')]
        .filter((e) => q.kind === undefined || e.attachment.kind === q.kind),
      truncated: false,
    }),
    listContacts: (q: { text?: string }) => ({ contacts: q.text === 'kimse' ? [] : [contact], truncated: false }),
    contactHistory: () => history,
  };
  const caller = {
    call: (method: string, ...args: never[]) => {
      calls.push([method, args]);
      const f = api[method];
      return f ? Promise.resolve(f(...args)) : Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as MailStoreCaller;
  return { caller, calls };
}

describe('attachment explorer and contacts', () => {
  it('lists files with the message they came with and searches with the chosen filters', async () => {
    const { caller, calls } = fakeStore();
    const opened: string[] = [];
    const { el, click, input } = await render(<AttachmentExplorer store={caller} onOpenMessage={(e) => opened.push(e.messageId)} />);
    expect([...el.querySelectorAll('.attachment-name')].map((n) => n.textContent)).toEqual(['kurulum.exe', 'rapor.txt']);
    expect(el.querySelector('.attachment-context')?.textContent).toMatch(/^Ayşe Yılmaz · Kurulum · /);
    expect(el.querySelector('.explorer-note')?.textContent).toContain('Files are not copied to the server');
    await input('input[name="attachment-text"]', 'Kurulum');
    await input('select[name="attachment-kind"]', 'executable');
    await click('[data-action="attachment-search"]');
    expect(calls.filter(([m]) => m === 'listAttachments').map(([, a]) => a[0])).toEqual([{}, { text: 'Kurulum', kind: 'executable' }]);
    expect([...el.querySelectorAll('.attachment-name')].map((n) => n.textContent)).toEqual(['kurulum.exe']);
    await click('[data-action="attachment-open-message"]');
    expect(opened).toEqual(['t3']);
    await input('input[name="attachment-text"]', 'yok');
    await input('select[name="attachment-kind"]', '');
    await click('[data-action="attachment-search"]');
    expect(el.querySelector('.explorer-empty')?.textContent).toBe('No attachments found on this device.');
  });

  it('a contact shows their messages with roles and the files they sent (Turkish)', async () => {
    const { caller, calls } = fakeStore();
    const opened: string[] = [];
    const { el, click } = await render(<ContactsExplorer store={caller} onOpenMessage={(m) => opened.push(m.messageId)} />, 'tr');
    expect(el.querySelector('.contact-name')?.textContent).toBe('Ayşe Yılmaz');
    expect(el.querySelector('.contact-summary')?.textContent).toMatch(/^3 ileti · son /);
    await click('[data-action="contact-open"]');
    expect(el.querySelector('#contact-history-title')?.textContent).toBe('Ayşe Yılmaz');
    expect(el.querySelector('.contact-history .explorer-note')?.textContent).toBe('Ondan: 2 · Ona: 1');
    expect([...el.querySelectorAll('.contact-messages li')].map((l) => [l.getAttribute('data-message-id'), l.querySelector('.contact-roles')?.textContent]))
      .toEqual([['t3', 'Ondan'], ['t2', 'Ona, Bilgi']]);
    expect(calls.find(([m]) => m === 'contactHistory')?.[1]).toEqual(['k-ayse', { limit: 50 }]);
    expect(calls.filter(([m]) => m === 'listAttachments').map(([, a]) => a[0])).toEqual([{ contactId: 'k-ayse' }]);
    expect([...el.querySelectorAll('.contact-history .attachment-name')].map((n) => n.textContent)).toEqual(['kurulum.exe', 'rapor.txt']);
    expect(el.querySelector('[data-action="contact-more"]')).toBeNull();
    await click('.contact-messages [data-message-id="t2"] button');
    expect(opened).toEqual(['t2']);
    await click('[data-action="contact-back"]');
    expect(el.querySelector('.contact-list')).not.toBeNull();
  });

  it('the reader lists a message\'s files, without inline parts', async () => {
    const m = stored('m1', 'Fatura', '2026-11-03T09:00:00Z', [
      meta('2', 'Kasım_Faturası.pdf', 'application/pdf', 52_000), { ...meta('3', 'logo.png', 'image/png'), inline: true },
    ]);
    const { el } = await render(<MessageCard message={m} state={{ step: 'skeleton' }} />);
    expect(el.querySelector('.attachments')?.getAttribute('aria-label')).toBe('Attachments (1)');
    expect([...el.querySelectorAll('.attachment-name')].map((n) => n.textContent)).toEqual(['Kasım_Faturası.pdf']);
    const none = stored('m2', 'x', '2026-11-03T09:00:00Z', [{ ...meta('3', 'logo.png', 'image/png'), inline: true }]);
    host?.remove();
    const again = await render(<MessageCard message={none} state={{ step: 'skeleton' }} />);
    expect(again.el.querySelector('.attachments')).toBeNull();
  });
});
