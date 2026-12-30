// SPDX-License-Identifier: AGPL-3.0-only
// Domains that name nobody (P25.02; contracts/folder-schema/public-mail-domains.v1.json, docs/product/folders.md "Public mail
// domains"): where everybody can get an address (`gmail.com`), and endings many owners share (`com.tr`). The server has the same
// functions over the same file (`domain::folder`). A module of its own, because the list is large and the filter needs none of it.
import lists from '../../../../contracts/folder-schema/public-mail-domains.v1.json';
import { canonicalDomain } from './folderFilter';

const publicDomains = new Set<string>(lists.public_mail_domains.domains);
/** As in the Public Suffix List: `*.x` is every single label before x, `!a.x` takes a.x out of such a rule. */
const endings = new Set<string>(lists.shared_endings.domains);

/** Whether anybody can get an address at exactly this domain. */
export function isPublicMailDomain(host: string): boolean {
  const d = canonicalDomain(host);
  return d !== null && publicDomains.has(d);
}

const isEnding = (d: string) =>
  !d.includes('.') || endings.has(d) || (endings.has(`*.${d.slice(d.indexOf('.') + 1)}`) && !endings.has(`!${d}`));

/** Whether many owners share this ending; every last label alone is one. */
export function isSharedEnding(host: string): boolean {
  if (!host.includes('.')) return true;
  const d = canonicalDomain(host);
  return d !== null && isEnding(d);
}

/** The part somebody registered: one label more than the shared ending. Null for an ending alone and for what is no domain. */
export function registrableDomain(host: string): string | null {
  const domain = canonicalDomain(host);
  if (domain === null || isEnding(domain)) return null;
  let own = domain;
  for (;;) {
    const parent = own.slice(own.indexOf('.') + 1);
    if (endings.has(`!${own}`) || isEnding(parent)) return own;
    own = parent;
  }
}
