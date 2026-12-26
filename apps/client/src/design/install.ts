// SPDX-License-Identifier: AGPL-3.0-only

/** Adds a stylesheet to the page, once per `id`; later calls and a page without a document change nothing. */
export function installStyles(id: string, css: string, doc: Document | undefined = globalThis.document): void {
  if (!doc || doc.head.querySelector(`style[data-styles="${id}"]`)) return;
  const style = doc.createElement('style');
  style.dataset['styles'] = id;
  style.textContent = css;
  doc.head.append(style);
}
