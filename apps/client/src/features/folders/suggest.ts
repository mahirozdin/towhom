// SPDX-License-Identifier: AGPL-3.0-only
// What a new folder can start with, from its name (P25.07; the filter editor shows it, P25.08): the domain of a company whose
// mail is on this device. The first label of the registered domain has to be the typed name, so "Firma" gives `firma.example`,
// also when its mail comes from `mail.firma.example`, and never `firmaplus.example`. A second company is never guessed: the
// user adds it. A domain where anybody gets an address, and an ending many share, is no company.
import type { Translate } from '../../i18n/I18nProvider';
import { canonicalDomain, nameKey } from '../../store/folderFilter';
import { isPublicMailDomain, registrableDomain } from '../../store/mailDomains';

export interface DomainSuggestion {
  readonly domain: string;
  /** Messages from it on this device, its subdomains included. */
  readonly count: number;
  /** More mail is still being read: the count is "at least". */
  readonly partial: boolean;
}

/** The name as the first label of a domain; an international one as such a domain is written, with and without the Turkish i forms made one. */
function labelsOf(name: string): Set<string> {
  const forms = [nameKey(name), name.normalize('NFC').toLowerCase()].map((n) => n.replace(/\s+/g, ''));
  return new Set(forms.flatMap((form) => (form === '' || form.includes('.') ? [] : canonicalDomain(`${form}.example`)?.split('.')[0] ?? [])));
}

/** `senders`: `LocalStore.listSenders`; `complete`: the headers of all mail are here. */
export function suggestDomain(name: string, senders: readonly { readonly address: string; readonly messages: number }[], complete: boolean): DomainSuggestion | null {
  const labels = labelsOf(name);
  if (labels.size === 0) return null;
  const counts = new Map<string, number>();
  for (const { address, messages } of senders) {
    const domain = registrableDomain(address.slice(address.lastIndexOf('@') + 1));
    if (domain === null || isPublicMailDomain(domain) || !labels.has(domain.slice(0, domain.indexOf('.')))) continue;
    counts.set(domain, (counts.get(domain) ?? 0) + messages);
  }
  const [best] = [...counts].sort(([a, n], [b, m]) => m - n || (a < b ? -1 : 1));
  return best ? { domain: best[0], count: best[1], partial: !complete } : null;
}

export const suggestionText = (t: Translate, s: DomainSuggestion): string =>
  t(s.partial ? 'folders.suggest.domainPartial' : 'folders.suggest.domain', { domain: s.domain, count: s.count });
