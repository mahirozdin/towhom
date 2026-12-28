// SPDX-License-Identifier: AGPL-3.0-only
// Which message in the provider's Drafts folder is a copy of which draft of this device (P22.32, P22.38, P22 review r1).
// Nothing in the copy names the draft: the mailbox, the subject, the recipients and the beginning of the text say it.
import { isAttribution, isForwardBanner, textQuoteStart } from '../../reader/quotes';
import { parseMailbox } from '../../reader/sender';
import type { LocalDraft } from '../../store/drafts';
import type { ListQuery, StoredFolder, StoredMessage } from '../../store/localStore';

const addressesOf = (list: readonly string[]) => list.map((a) => parseMailbox(a).address.toLowerCase()).sort().join('\n');

const packed = (text: string) => text.replace(/\s+/g, '');

/** Most characters of a snippet; the server ends it before the word that would not fit (contracts/openapi.yaml, `snippet`). */
const SNIPPET_CHARS = 200;

/** Most lines after its `-- ` line that the server takes for a signature (backend/crates/mime/src/segment.rs). */
const SIGNATURE_LINES = 20;

/** What the server makes a snippet of: the text without its signature and the quoted or forwarded message at its end. */
function ownText(body: string): string {
  let lines = body.trimEnd().split(/\r?\n/);
  const ends = [textQuoteStart(lines), lines.findIndex(isForwardBanner), lines.findIndex(isAttribution)].filter((at) => at >= 0);
  if (ends.length > 0) lines = lines.slice(0, Math.min(...ends));
  const signature = lines.findLastIndex((l) => l.trimEnd() === '--');
  return (signature >= 0 && lines.length - signature <= SIGNATURE_LINES + 1 ? lines.slice(0, signature) : lines).join('\n');
}

/** What follows `begins` (packed) in `text`: '' = nothing; null = the text does not begin with it. */
function after(text: string, begins: string): string | null {
  if (!packed(text).startsWith(begins)) return null;
  let at = 0;
  for (let left = begins.length; left > 0; at++) if (!/\s/.test(text.charAt(at))) left--;
  return text.slice(at).trim();
}

/** How a draft fits a snippet: it is all of its text, it may be its beginning that was cut, only its beginning; null = not at all. */
function fits(d: LocalDraft, snippet: string): 'whole' | 'cut' | 'begins' | null {
  const begins = packed(snippet);
  const rest = after(ownText(d.body), begins) ?? after(d.body, begins);
  if (rest === null) return null;
  const [next = ''] = rest.split(/\s/, 1);
  if (next === '') return 'whole';
  return [...snippet].length + 1 + [...next].length > SNIPPET_CHARS ? 'cut' : 'begins';
}

/** The drafts saved in the same mailbox with the subject and the recipients of `m`. */
function alikeTo(m: StoredMessage, drafts: readonly LocalDraft[]): LocalDraft[] {
  if (!m.envelope || m.recipients === undefined) return [];
  const subject = m.envelope.subject.trim();
  const to = addressesOf(m.recipients);
  return drafts.filter((d) => d.accountId === m.accountId && d.provider?.revision != null && d.subject.trim() === subject
    && addressesOf(d.to.length > 0 ? d.to : [...d.cc, ...(d.bcc ?? [])]) === to);
}

/**
 * The drafts of this device that a message in the provider's Drafts folder can be a copy of (P22.32): one = it is that draft.
 * One that was never saved there has no copy. Where the mailbox, the subject and the recipients fit several drafts the beginning
 * of the text decides; several stay when it cannot, and none is a guess. A text that is all of the snippet counts before a
 * longer one, unless the snippet may be the longer one's, cut (P22.38).
 */
export function draftsOf(m: StoredMessage, drafts: readonly LocalDraft[]): readonly LocalDraft[] {
  const alike = alikeTo(m, drafts);
  const snippet = m.envelope?.snippet ?? '';
  if (alike.length < 2 || packed(snippet) === '') return alike; // an empty snippet may only not be known yet
  const begun = alike.flatMap((d) => {
    const how = fits(d, snippet);
    return how === null ? [] : [{ d, how }];
  });
  const whole = begun.filter((b) => b.how === 'whole');
  if (whole.length === 1 && !begun.some((b) => b.how === 'cut')) return whole.map((b) => b.d);
  return begun.length === 1 ? begun.map((b) => b.d) : alike;
}

/** Messages read at once (the store's largest page). */
const PAGE = 500;

/** What `withoutCopy` reads of the store. */
export interface DraftCopyStore {
  call(method: 'listFolders', accountId: string): Promise<StoredFolder[]>;
  call(method: 'listMessages', q: ListQuery): Promise<StoredMessage[]>;
}

/**
 * Those of `drafts` that no message in the provider's Drafts, as this device last read them, is a copy of (P22 review r1): it
 * was deleted or changed in another mail program, or the last save has not been read back yet. In doubt a draft has no copy, and
 * one message is the copy of one draft.
 */
export async function withoutCopy(store: DraftCopyStore, drafts: readonly LocalDraft[]): Promise<LocalDraft[]> {
  let left = [...drafts];
  for (const accountId of new Set(drafts.map((d) => d.accountId))) {
    for (const folder of await store.call('listFolders', accountId)) {
      if (folder.role !== 'drafts') continue;
      let before: ListQuery['before'];
      while (left.some((d) => d.accountId === accountId)) {
        const page = await store.call('listMessages', { accountId, folderId: folder.folderId, limit: PAGE, ...(before ? { before } : {}) });
        for (const m of page) {
          const snippet = m.envelope?.snippet ?? '';
          if (snippet.trim() === '' && m.envelope?.attachments === undefined) continue; // not known yet
          const own = alikeTo(m, left).find((d) => ['whole', 'cut'].includes(fits(d, snippet) ?? ''));
          if (own) left = left.filter((d) => d !== own);
        }
        const last = page.at(-1);
        if (!last || page.length < PAGE) break;
        before = { receivedAt: last.receivedAt, messageId: last.messageId };
      }
    }
  }
  return left;
}
