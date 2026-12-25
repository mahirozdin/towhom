// SPDX-License-Identifier: AGPL-3.0-only
// Attachment metadata and correspondents (P11.08, UX-11; docs/architecture/sync.md#attachments). Pure rules, no SQL:
//   - the metadata of a message's attachments (part ID, file name, declared type, size, inline flag) arrives with its
//     envelope; names are untrusted mail data: `displayFilename` drops directories, control and bidi characters
//     (a right-to-left override can make "x\u202Egpj.exe" look like "xexe.jpg") and bounds the length;
//   - `attachmentKind` sorts an attachment into the explorer's kinds by extension and declared type; an executable
//     (programs, installers, scripts, macro-enabled Office files: the same families the backend stream refuses to
//     preview) is `executable` whatever else it claims;
//   - `previewKind` allows a preview only for raster images (PNG, JPEG, GIF, WebP) and plain text; never executables,
//     HTML or SVG. The bytes are checked again before they are shown (features/mail/attachmentFiles.ts);
//   - correspondents are keyed by their normalized address (`normalizeAddress`).
// Nothing here stores or fetches bytes: the explorer lists metadata only (I-06: no attachment copies on the server).

export interface AttachmentMeta {
  /** Provider part / section ID the backend stream addresses the attachment by. */
  partId: string;
  /** File name as the sender declared it (untrusted). */
  filename: string;
  /** Declared MIME type (untrusted). */
  mimeType: string;
  /** Size in bytes as declared by the provider. */
  size: number;
  /** An inline part (a `cid:` image of the body), not shown as a file. */
  inline?: boolean;
}

export const ATTACHMENT_KINDS = [
  'image', 'pdf', 'document', 'spreadsheet', 'presentation', 'text', 'archive', 'audio', 'video', 'calendar', 'executable', 'other',
] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

export type PreviewKind = 'image' | 'text' | 'none';

/** At most this many attachments of one message are kept (metadata). */
export const MAX_ATTACHMENTS = 200;
const MAX_NAME = 255;
const MAX_TYPE = 255;

const EXECUTABLE_EXT = new Set([
  'exe', 'com', 'scr', 'pif', 'cpl', 'msi', 'msp', 'mst', 'msc', 'bat', 'cmd', 'ps1', 'psm1', 'vbs', 'vbe', 'js', 'jse',
  'mjs', 'wsf', 'wsh', 'hta', 'lnk', 'reg', 'inf', 'jar', 'apk', 'aab', 'ipa', 'app', 'dmg', 'pkg', 'deb', 'rpm', 'sh',
  'bash', 'zsh', 'csh', 'ksh', 'command', 'run', 'bin', 'elf', 'dll', 'sys', 'drv', 'ocx', 'so', 'dylib', 'appx',
  'appxbundle', 'msix', 'msixbundle', 'gadget', 'application', 'xbap', 'scf', 'url', 'iso', 'img', 'vhd', 'vhdx',
  'docm', 'dotm', 'xlsm', 'xltm', 'xlam', 'pptm', 'potm', 'ppam', 'ppsm', 'sldm',
]);
const EXECUTABLE_TYPES = new Set([
  'application/x-msdownload', 'application/x-msdos-program', 'application/x-dosexec', 'application/x-executable',
  'application/vnd.microsoft.portable-executable', 'application/x-msi', 'application/x-ms-installer', 'application/x-sh',
  'application/x-shellscript', 'application/x-bat', 'application/x-mach-binary', 'application/x-elf', 'application/hta',
  'application/java-archive', 'application/x-java-archive', 'application/vnd.android.package-archive',
  'application/x-apple-diskimage', 'application/javascript', 'text/javascript', 'application/x-javascript',
  'application/vbscript', 'text/vbscript', 'application/x-ms-shortcut',
  'application/vnd.ms-word.document.macroenabled.12', 'application/vnd.ms-excel.sheet.macroenabled.12',
  'application/vnd.ms-powerpoint.presentation.macroenabled.12',
]);
const BY_EXT: Record<string, AttachmentKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', heic: 'image', heif: 'image', bmp: 'image',
  tif: 'image', tiff: 'image', svg: 'image', avif: 'image',
  pdf: 'pdf',
  doc: 'document', docx: 'document', odt: 'document', rtf: 'document', pages: 'document',
  xls: 'spreadsheet', xlsx: 'spreadsheet', ods: 'spreadsheet', numbers: 'spreadsheet', csv: 'spreadsheet',
  ppt: 'presentation', pptx: 'presentation', odp: 'presentation', key: 'presentation',
  txt: 'text', log: 'text', md: 'text',
  zip: 'archive', rar: 'archive', '7z': 'archive', gz: 'archive', tgz: 'archive', tar: 'archive', bz2: 'archive', xz: 'archive',
  mp3: 'audio', m4a: 'audio', wav: 'audio', ogg: 'audio', flac: 'audio', aac: 'audio', opus: 'audio',
  mp4: 'video', mov: 'video', m4v: 'video', webm: 'video', mkv: 'video', avi: 'video',
  ics: 'calendar', vcs: 'calendar',
};
const BY_TYPE: [RegExp, AttachmentKind][] = [
  [/^image\//, 'image'], [/^application\/pdf$/, 'pdf'], [/^text\/calendar$/, 'calendar'], [/^text\/csv$/, 'spreadsheet'],
  [/^text\/plain$/, 'text'], [/^audio\//, 'audio'], [/^video\//, 'video'],
  [/^application\/(zip|x-zip-compressed|gzip|x-gzip|x-tar|x-7z-compressed|vnd\.rar|x-rar-compressed|x-bzip2|x-xz)$/, 'archive'],
  [/^application\/(msword|rtf|vnd\.openxmlformats-officedocument\.wordprocessingml\.document|vnd\.oasis\.opendocument\.text)$/, 'document'],
  [/^application\/(vnd\.ms-excel|vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet|vnd\.oasis\.opendocument\.spreadsheet)$/, 'spreadsheet'],
  [/^application\/(vnd\.ms-powerpoint|vnd\.openxmlformats-officedocument\.presentationml\.presentation|vnd\.oasis\.opendocument\.presentation)$/, 'presentation'],
];
const PREVIEW_IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
const PREVIEW_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const PREVIEW_TEXT_EXT = new Set(['txt', 'log', 'csv', 'md']);

// C0/C1 controls, bidi embeddings/overrides/isolates and marks, zero-width characters, BOM.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** The declared type, lower-case without parameters ("" when unusable). */
export function baseType(mimeType: string): string {
  const t = String(mimeType ?? '').slice(0, MAX_TYPE).split(';')[0]?.trim().toLowerCase() ?? '';
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(t) ? t : '';
}

/**
 * The file name as shown and saved: no directories (a "../../x" or "C:\\x" name keeps only "x"), no control, bidi or
 * zero-width characters, no trailing dots or spaces (Windows drops them, "x.exe." runs as "x.exe"), at most 255
 * characters keeping the extension. Empty when nothing usable is left.
 */
export function displayFilename(filename: string): string {
  let s = String(filename ?? '').normalize('NFC').replace(UNSAFE_CHARS, '');
  s = s.split(/[\\/]/).pop() ?? '';
  s = s.trim().replace(/[. ]+$/u, '').replace(/^\.+/u, '').trim();
  if ([...s].length > MAX_NAME) {
    const ext = extensionOf(s);
    const keep = ext && ext.length < 16 ? `.${ext}` : '';
    s = [...s].slice(0, MAX_NAME - keep.length).join('') + keep;
  }
  return s;
}

/** Lower-case extension of a (display) file name, '' when none. */
export function extensionOf(name: string): string {
  const s = name.trim().replace(/[. ]+$/u, '');
  const dot = s.lastIndexOf('.');
  return dot > 0 && dot < s.length - 1 ? s.slice(dot + 1).toLowerCase() : '';
}

/** Programs, installers, scripts and macro-enabled Office files, by name (after display cleaning) or declared type. */
export function isExecutable(meta: Pick<AttachmentMeta, 'filename' | 'mimeType'>): boolean {
  return EXECUTABLE_EXT.has(extensionOf(displayFilename(meta.filename))) || EXECUTABLE_TYPES.has(baseType(meta.mimeType));
}

/** The explorer kind of an attachment; `executable` wins over anything the name or type also claims. */
export function attachmentKind(meta: Pick<AttachmentMeta, 'filename' | 'mimeType'>): AttachmentKind {
  if (isExecutable(meta)) return 'executable';
  const byExt = BY_EXT[extensionOf(displayFilename(meta.filename))];
  if (byExt) return byExt;
  const t = baseType(meta.mimeType);
  return BY_TYPE.find(([re]) => re.test(t))?.[1] ?? 'other';
}

/**
 * What the sandboxed preview may show: a raster image (by name and declared type both, never SVG) or plain text;
 * nothing for executables, HTML, SVG, PDF, archives or anything else (those can only be saved).
 */
export function previewKind(meta: Pick<AttachmentMeta, 'filename' | 'mimeType'>): PreviewKind {
  if (isExecutable(meta)) return 'none';
  const ext = extensionOf(displayFilename(meta.filename));
  const t = baseType(meta.mimeType);
  if (PREVIEW_IMAGE_TYPES.has(t) && (ext === '' || PREVIEW_IMAGE_EXT.has(ext))) return 'image';
  if ((t === 'text/plain' && (ext === '' || PREVIEW_TEXT_EXT.has(ext))) || (t === 'text/csv' && ext === 'csv')) return 'text';
  return 'none';
}

export class AttachmentMetaInvalid extends Error {
  constructor(readonly field: string) {
    super(`attachment metadata: ${field}`);
    this.name = 'AttachmentMetaInvalid';
  }
}

/** Validates envelope attachment metadata (untrusted): shape, bounded strings, non-negative sizes, unique part IDs. */
export function checkAttachments(list: unknown): AttachmentMeta[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new AttachmentMetaInvalid('attachments');
  if (list.length > MAX_ATTACHMENTS) throw new AttachmentMetaInvalid('too_many');
  const seen = new Set<string>();
  return list.map((raw: unknown) => {
    const a = raw as Partial<AttachmentMeta> | null;
    if (!a || typeof a !== 'object') throw new AttachmentMetaInvalid('attachment');
    if (typeof a.partId !== 'string' || a.partId === '' || a.partId.length > 128 || seen.has(a.partId)) throw new AttachmentMetaInvalid('partId');
    seen.add(a.partId);
    if (typeof a.filename !== 'string' || a.filename.length > 4 * MAX_NAME) throw new AttachmentMetaInvalid('filename');
    if (typeof a.mimeType !== 'string' || a.mimeType.length > MAX_TYPE) throw new AttachmentMetaInvalid('mimeType');
    if (typeof a.size !== 'number' || !Number.isSafeInteger(a.size) || a.size < 0) throw new AttachmentMetaInvalid('size');
    const out: AttachmentMeta = { partId: a.partId, filename: a.filename, mimeType: a.mimeType, size: a.size };
    if (a.inline === true) out.inline = true;
    return out;
  });
}

// ── Correspondents ──────────────────────────────────────────────────────────────────────────────────────────────

/** Correspondent identity: the address trimmed and lower-cased (ASCII rules for the domain, NFC). '' when not an address. */
export function normalizeAddress(address: string): string {
  const a = String(address ?? '').normalize('NFC').trim().toLocaleLowerCase('en-US');
  return /^[^\s@<>]+@[^\s@<>]+$/u.test(a) && a.length <= 320 ? a : '';
}

export type CorrespondentRole = 'from' | 'to' | 'cc' | 'bcc';
export const CORRESPONDENT_ROLES: readonly CorrespondentRole[] = ['from', 'to', 'cc', 'bcc'];

// ── Explorer queries ────────────────────────────────────────────────────────────────────────────────────────────

export interface AttachmentQuery {
  /** Words of the file name (every word must match, Turkish/CJK folding as in search). */
  text?: string;
  kind?: AttachmentKind;
  /** One mailbox; omitted = every active mailbox. */
  accountId?: string;
  /** Only attachments this correspondent sent (`Contact.contactId`). */
  contactId?: string;
  limit?: number;
}

export interface StoredAttachment {
  partId: string;
  filename: string;
  mimeType: string;
  size: number;
  kind: AttachmentKind;
}

/** One attachment with the message it came with (newest message first). */
export interface AttachmentEntry {
  messageId: string;
  accountId: string;
  threadId: string;
  receivedAt: string;
  sender: string;
  subject: string;
  attachment: StoredAttachment;
}

export interface AttachmentList {
  items: AttachmentEntry[];
  truncated: boolean;
}

export interface ContactQuery {
  /** Words of the name or address. */
  text?: string;
  accountId?: string;
  limit?: number;
}

/** A correspondent: everyone who appears as sender or recipient of a locally known message. */
export interface Contact {
  /** Opaque, stable local ID (a keyed hash of the address). */
  contactId: string;
  address: string;
  /** The most recent display name seen for the address ('' when none). */
  name: string;
  /** Messages the contact appears in (any role). */
  messages: number;
  /** Messages the contact sent. */
  sent: number;
  /** Messages the contact received (To, Cc, Bcc). */
  received: number;
  firstAt: string;
  lastAt: string;
  /** Mailboxes the messages are in. */
  accountIds: string[];
}

export interface ContactList {
  contacts: Contact[];
  truncated: boolean;
}

/** A person to suggest as a recipient (P21.12). */
export type KnownRecipient = Pick<Contact, 'address' | 'name'>;

/** Most people `recipientBook` answers [PROPOSED]. */
export const MAX_RECIPIENT_BOOK = 5000;

export const EXPLORER_LIMIT = 50;
export const MAX_EXPLORER_LIMIT = 500;

export const explorerLimit = (n: number | undefined): number => Math.min(Math.max(1, Math.floor(n ?? EXPLORER_LIMIT)), MAX_EXPLORER_LIMIT);
