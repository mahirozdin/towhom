// SPDX-License-Identifier: AGPL-3.0-only
// P22.04c — the bytes of one attachment (docs/development/live-mvp/p22-design.md; .claude/rules/mime-reader.md). Expected: asked
// for once and only when needed; leaving the file cancels a request that only its preview needed, and a late answer changes
// nothing; a save that runs goes on; the end of the message ends everything.
import { describe, expect, it, vi } from 'vitest';
import type { AttachmentSource } from '../src/features/mail/attachmentFiles';
import { FileTransfer } from '../src/features/mail/fileTransfer';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const tick = () => new Promise((r) => setTimeout(r, 0));

function transfer(filename = 'ekran.png', mimeType = 'image/png') {
  const asked: { signal: AbortSignal | undefined; answer(b?: Uint8Array): void }[] = [];
  const source: AttachmentSource = (_ref, signal) => new Promise((resolve, reject) => {
    asked.push({ signal, answer: (b) => (b ? resolve({ bytes: b, type: 'application/octet-stream' }) : reject(new Error('gone'))) });
  });
  const save = vi.fn(async () => 'saved' as const);
  return { file: new FileTransfer({ partId: '2', filename, mimeType, size: 8 }, { accountId: 'a', messageId: 'm' }, { source, save }), asked, save };
}

describe('the bytes of an attachment (P22.04)', () => {
  it('leaving cancels the request; its late answer shows nothing, and opening again asks again', async () => {
    const { file, asked } = transfer();
    file.open();
    file.open();
    expect(asked).toHaveLength(1);
    file.leave();
    expect(asked[0]?.signal?.aborted).toBe(true);
    file.open();
    expect(asked).toHaveLength(2);
    asked[0]?.answer();
    await tick();
    expect(file.snapshot().preview.step).toBe('loading');
    asked[1]?.answer(PNG);
    await tick();
    expect(file.snapshot().preview).toMatchObject({ step: 'shown', preview: { kind: 'image' } });
    // back to a file that is here already: no third request
    file.leave();
    file.open();
    await tick();
    expect(file.snapshot().preview.step).toBe('shown');
    expect(asked).toHaveLength(2);
  });

  it('a save goes on after the file was left, over the same request', async () => {
    const { file, asked, save } = transfer();
    file.open();
    file.save();
    file.save();
    file.leave();
    expect(asked).toHaveLength(1);
    expect(asked[0]?.signal?.aborted).toBe(false);
    asked[0]?.answer(PNG);
    await tick();
    await tick();
    expect(save).toHaveBeenCalledTimes(1);
    expect(file.snapshot()).toEqual({ preview: { step: 'closed' }, save: 'saved' });
  });

  it('the end of the message cancels it, and a failure can be tried again', async () => {
    const { file, asked, save } = transfer();
    file.save();
    file.stop();
    expect(asked[0]?.signal?.aborted).toBe(true);
    asked[0]?.answer(PNG);
    await tick();
    expect(save).not.toHaveBeenCalled();
    file.open();
    asked[1]?.answer();
    await tick();
    expect(file.snapshot().preview.step).toBe('failed');
    file.open();
    asked[2]?.answer(PNG);
    await tick();
    expect(file.snapshot().preview.step).toBe('shown');
  });

  it.each([['rapor.pdf', 'application/pdf'], ['kur.exe', 'application/octet-stream'], ['cizim.svg', 'image/svg+xml']])('%s is not asked for to be shown', (name, type) => {
    const { file, asked } = transfer(name, type);
    file.open();
    expect(asked).toEqual([]);
    expect(file.snapshot().preview.step).toBe('closed');
  });
});
