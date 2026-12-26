// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.04 — attachments in the shipped app (docs/product/ux.md UX-11, docs/development/live-mvp/p21-wiring.md). Expected:
//   * Save asks the backend for a grant of that one part, then for the part, and hands the same bytes, the file name and
//     an opaque type to the platform; nothing is fetched before the click;
//   * a dismissed save dialog is not an error: Save is there again; a platform that cannot save, or fails to, says so;
//   * a PNG is previewed in the sandboxed frame; a program is fetched only after the confirmation;
//   * without a connection Save and Preview say they need one, the message text stays, and a later click works.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAdapter } from '../src/platform/adapter';
import { createWebAdapter } from '../src/platform/web';
import { ACC, ORG, cleanUpApps, mailbox, openApp, type Net } from './app-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => vi.restoreAllMocks());

const TIMEOUT = 30_000;
const MSG = 'm-files';
const PDF = new TextEncoder().encode('%PDF-1.7 Kasım raporu');
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const EXE = Uint8Array.from([0x4d, 0x5a, 0x90, 0, 3]);
const DIALOG = '[role="dialog"].file-preview';
const PARTS: Record<string, Uint8Array> = { 2: PDF, 3: PNG, 4: EXE };
const part = (part_id: string, filename: string, content_type: string) => ({ part_id, filename, content_type, size: 20, inline: false });

type Save = PlatformAdapter['saveFile'];
const bytesOf = (b: Blob) => new Promise<number[]>((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve([...new Uint8Array(r.result as ArrayBuffer)]);
  r.onerror = () => reject(r.error ?? new Error('unreadable'));
  r.readAsArrayBuffer(b);
});

/** The app with the message open. */
async function start(saveFile: Save = async () => 'saved') {
  const net: Net = { online: true };
  mailbox(net, ACC, {
    folders: [folder('f-inbox', 'INBOX', 'inbox')],
    mails: [{
      id: MSG, receivedAt: '2026-12-20T09:00:00Z', folders: ['f-inbox'], from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' },
      subject: 'Dosyalar', snippet: 'Merhaba', seen: true,
      attachments: [part('2', 'Kasım raporu.pdf', 'application/pdf'), part('3', 'ekran.png', 'image/png'), part('4', 'kur.exe', 'application/octet-stream')],
    }],
  });
  net.routes?.push(
    { method: 'GET', path: /\/stream-grant\?/, answer: (s) => {
      const q = new URL(s.path, 'https://x.example').searchParams;
      return { grant: `grant-${q.get('part_id') ?? 'body'}`, url: '/unused', expires_at: '2099-01-01T00:00:00Z' };
    } },
    { method: 'GET', path: /\/body\?/, answer: () => ({ kind: 'text', content: 'Ekte üç dosya var.', simplified: false, remote_images: 0, inline: [] }) },
    { method: 'GET', path: /\/attachments\/[^/?]+\?/, answer: (s) => {
      const id = /\/attachments\/([^/?]+)\?grant=grant-(.+)$/.exec(s.path);
      const bytes = id && id[1] === id[2] ? PARTS[id[1] ?? ''] : undefined;
      return bytes ? new Response(bytes.slice(), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }) : new Response('{}', { status: 404 });
    } },
  );
  const save = vi.fn<Save>(saveFile);
  const app = await openApp(net, { adapter: { saveFile: save } });
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string) => {
    await app.until(() => has(selector));
    expect(has(selector), selector).toBe(true);
  };
  await shown('.tree-item[data-view="all"]');
  await app.press('.tree-item[data-view="all"]');
  await shown(`.inbox-row[data-message-id="${MSG}"]`);
  await app.press(`.inbox-row[data-message-id="${MSG}"]`);
  await shown('article.reader[data-reader="ready"]');
  await shown('[data-part-id="4"]');
  await app.settle();
  const files = () => app.seen.filter((s) => /target=attachment|\/attachments\//.test(s.path));
  const tap = (partId: string, action: string) => app.press(`[data-part-id="${partId}"] [data-action="attachment-${action}"]`);
  const saveIs = (partId: string, step: string) => shown(`[data-part-id="${partId}"][data-save="${step}"]`);
  const inDialog = (action: string) => app.press(`${DIALOG} [data-action="${action}"]`);
  const says = (partId: string) => app.el.querySelector(`[data-part-id="${partId}"] [role="alert"]`)?.textContent ?? null;
  const text = () => app.el.querySelector('.reader-message .reader-body iframe')?.getAttribute('srcdoc') ?? '';
  return Object.assign(app, { save, shown, files, tap, inDialog, saveIs, says, text });
}

describe('attachments in the shipped app (P21.04)', () => {
  it('Save fetches the part through a grant and hands the same bytes to the platform', async () => {
    const app = await start();
    expect(app.files()).toEqual([]);
    await app.tap('2', 'save');
    await app.saveIs('2', 'saved');
    const base = `/v1/accounts/${ACC}/messages/${MSG}`;
    expect(app.files().map((s) => s.path.split('?')[0])).toEqual([`${base}/stream-grant`, `${base}/attachments/2`]);
    const grant = new URL(app.files()[0]?.path ?? '', 'https://x.example').searchParams;
    expect([grant.get('target'), grant.get('part_id')]).toEqual(['attachment', '2']);
    expect(app.files().every((s) => s.org === ORG)).toBe(true);
    expect(app.save).toHaveBeenCalledTimes(1);
    const [name, blob] = app.save.mock.calls[0] ?? [];
    expect(name).toBe('Kasım raporu.pdf');
    expect(blob?.type).toBe('application/octet-stream');
    expect(await bytesOf(blob as Blob)).toEqual([...PDF]);
    expect(app.says('2')).toBeNull();
  }, TIMEOUT);

  it('Preview shows a PNG in the sandboxed frame and saves nothing', async () => {
    const app = await start();
    await app.tap('3', 'preview');
    await app.shown(`${DIALOG} iframe[data-preview-kind="image"]`);
    const frame = app.el.querySelector(`${DIALOG} iframe`);
    expect(frame?.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame?.getAttribute('srcdoc')).toContain(`src="data:image/png;base64,${btoa(String.fromCharCode(...PNG))}"`);
    expect(app.save).not.toHaveBeenCalled();
  }, TIMEOUT);

  it('a dismissed save dialog shows no error and Save is there again', async () => {
    const dismissed = createWebAdapter({
      navigator: {},
      showSaveFilePicker: () => Promise.reject(Object.assign(new Error('dismissed'), { name: 'AbortError' })),
      showOpenFilePicker: async () => [],
    });
    const app = await start((name, data) => dismissed.saveFile(name, data));
    await app.tap('2', 'save');
    await app.until(() => app.save.mock.calls.length === 1);
    await app.saveIs('2', 'idle');
    expect(app.el.querySelectorAll('[data-part-id="2"] .attachment-status')).toHaveLength(0);
    app.save.mockResolvedValueOnce('downloaded');
    await app.tap('2', 'save');
    await app.saveIs('2', 'saved');
  }, TIMEOUT);

  it('a platform that cannot save, or fails to, is an error about saving', async () => {
    const app = await start(async () => 'unsupported');
    await app.tap('2', 'save');
    await app.saveIs('2', 'notSaved');
    expect(app.says('2')).toBe('The file could not be saved.');
    app.save.mockRejectedValueOnce(new Error('disk full'));
    await app.tap('2', 'save');
    await app.until(() => app.save.mock.calls.length === 2);
    await app.saveIs('2', 'notSaved');
    expect(app.says('2')).toBe('The file could not be saved.');
  }, TIMEOUT);

  it('a program is fetched only after the confirmation, and the focus comes back to the file', async () => {
    const app = await start();
    const focused = () => (document.activeElement as HTMLElement | null)?.dataset['action'];
    act(() => app.el.querySelector<HTMLElement>('[data-part-id="4"] [data-action="attachment-save"]')?.focus());
    await app.tap('4', 'save');
    await app.shown(`${DIALOG} [data-warning="executable"]`);
    await app.settle();
    expect(app.files()).toEqual([]);
    expect(focused()).toBe('attachment-save-cancel');
    await app.inDialog('attachment-save-cancel');
    expect(focused()).toBe('attachment-save');
    expect(app.files()).toEqual([]);
    await app.tap('4', 'save');
    await app.inDialog('attachment-save-confirm');
    await app.saveIs('4', 'saved');
    expect(document.activeElement?.closest(DIALOG)).not.toBeNull();
    await app.inDialog('file-close');
    expect(document.activeElement?.closest('[data-part-id="4"]')).not.toBeNull();
    expect(await bytesOf(app.save.mock.calls[0]?.[1] as Blob)).toEqual([...EXE]);
  }, TIMEOUT);

  it('one dialog for all files: only the file on show is asked for, a program not before "Save anyway" (P22.04)', async () => {
    const app = await start();
    const parts = () => app.files().filter((s) => s.path.includes('/attachments/')).map((s) => /attachments\/(\d)/.exec(s.path)?.[1]);
    act(() => app.el.querySelector<HTMLElement>('[data-part-id="2"] [data-action="attachment-preview"]')?.focus());
    await app.tap('2', 'preview');
    expect(app.el.querySelector(`${DIALOG} h3`)?.textContent).toBe('PDF is not previewed here');
    expect(app.el.querySelector('.file-preview-at')?.textContent).toBe('1 / 3');
    await app.settle();
    expect(app.files()).toEqual([]);
    await app.inDialog('file-next');
    await app.shown(`${DIALOG} iframe`);
    await app.settle();
    expect(parts()).toEqual(['3']);
    await app.inDialog('file-next');
    await app.shown(`${DIALOG} [data-warning="executable"]`);
    expect(app.el.querySelector(`${DIALOG} [data-action="file-next"]`)?.getAttribute('aria-disabled')).toBe('true');
    await app.inDialog('file-next');
    await app.settle();
    expect(parts()).toEqual(['3']);
    await app.inDialog('attachment-save-confirm');
    await app.saveIs('4', 'saved');
    expect(parts()).toEqual(['3', '4']);
    await act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(app.el.querySelector(DIALOG)).toBeNull();
    expect(document.activeElement).toBe(app.el.querySelector('[data-part-id="2"] [data-action="attachment-preview"]'));
  }, TIMEOUT);

  it('without a connection Save and Preview say so, the text stays, and a later click works', async () => {
    const app = await start();
    const text = app.text();
    expect(text).toContain('Ekte üç dosya var.');
    app.net.online = false;
    await app.tap('2', 'save');
    await app.saveIs('2', 'offline');
    expect(app.says('2')).toBe('This needs a connection. Try again when you are online.');
    await app.tap('3', 'preview');
    await app.shown('[data-part-id="3"][data-preview="offline"]');
    expect(app.el.querySelector(`${DIALOG} [role="alert"] p`)?.textContent).toBe('This needs a connection. Try again when you are online.');
    expect(app.text()).toBe(text);
    expect(app.save).not.toHaveBeenCalled();
    app.net.online = true;
    await app.inDialog('attachment-retry');
    await app.shown(`${DIALOG} iframe`);
    await app.inDialog('file-close');
    await app.tap('2', 'save');
    await app.saveIs('2', 'saved');
    expect(app.says('2')).toBeNull();
  }, TIMEOUT);
});
