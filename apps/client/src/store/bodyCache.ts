// SPDX-License-Identifier: AGPL-3.0-only
// What the local store keeps of a message body (P21.08, ADR-0034): its text (the only source for search and reply
// quoting) and, for HTML mail, the HTML exactly as the backend's sanitizer returned it, each sealed on its own. A cached
// body is as untrusted as a fetched one: every render runs the client pass and the sandboxed frame again. Images are not
// kept: of `cid:` parts only the descriptors, so that they can be asked for again. The bounded header fields (P21.12) are
// kept beside it, so that the message details and the unsubscribe offer survive a cached open.

/** One inline part a `cid:` image of the body points at, without its bytes. */
export interface InlinePart {
  /** Without the angle brackets and without "cid:". */
  contentId: string;
  partId: string;
  type: string;
  size: number;
}

/** One header field, unfolded; the value is untrusted text as it was sent. */
export interface MessageHeader {
  name: string;
  value: string;
}

/** The header fields of a message as the server listed them (bounded there). */
export interface HeaderList {
  fields: readonly MessageHeader[];
  /** Fields were left out or a value was cut. */
  cut: boolean;
  /**
   * The authentication result the server vouches for; '' = none (P21.14). Absent in a copy from before: its fields alone
   * say nothing about trust.
   */
  checks?: string;
}

/** A body to cache; without `html` an HTML mail keeps only its text. */
export interface BodyInput {
  kind: 'html' | 'text';
  text: string;
  html?: string;
  parts?: readonly InlinePart[];
  /** P21.12; absent = the server sent none. */
  headers?: HeaderList;
}

/** A cached body. `kind: null` = stored before the kind was; `kind: 'html'` without `html` = it was over the limit. */
export interface CachedBody extends Omit<BodyInput, 'kind'> {
  kind: BodyInput['kind'] | null;
}

/**
 * Largest HTML kept on the device (UTF-8 bytes) [PROPOSED]; larger mail keeps its text and is fetched again. The
 * measurement behind it: docs/architecture/client.md "Local storage and offline".
 */
export const MAX_CACHED_HTML_BYTES = 512 * 1024;
