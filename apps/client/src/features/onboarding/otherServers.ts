// SPDX-License-Identifier: AGPL-3.0-only
// The "Other (IMAP/JMAP)" server settings form (P12.12, blueprint §7.2 "manual host, port and security settings with
// autodiscovery"; ADR-0021). The backend proposes settings (POST /v1/accounts/discovery); the user checks or edits
// them; the result goes as `servers` of POST /v1/accounts with preset `other`. TLS only: implicit TLS or STARTTLS,
// never a plaintext mode, never SMTP port 25 (relay). The backend validates again (and its SSRF guard checks every
// host when it connects); these checks only explain a mistake before the password is sent.
import type { AccountDiscovery, AccountServers, MailProtocol, TlsMode } from '../../generated/api';

export interface ServerForm {
  protocol: MailProtocol;
  imapHost: string;
  imapPort: string;
  imapSecurity: TlsMode;
  smtpHost: string;
  smtpPort: string;
  smtpSecurity: TlsMode;
  jmapHost: string;
  /** Empty = 443. */
  jmapPort: string;
}

/** An empty form: the TLS defaults (IMAPS 993, submission over TLS 465), no host. */
export function blankForm(): ServerForm {
  return {
    protocol: 'imap',
    imapHost: '',
    imapPort: '993',
    imapSecurity: 'implicit_tls',
    smtpHost: '',
    smtpPort: '465',
    smtpSecurity: 'implicit_tls',
    jmapHost: '',
    jmapPort: '',
  };
}

/** The form filled with the backend's proposal (an IMAP result without submission keeps the SMTP defaults). */
export function formFromDiscovery(d: AccountDiscovery): ServerForm {
  const f = blankForm();
  const s = d.servers;
  if (d.result === 'jmap' && s?.jmap) {
    return {
      ...f,
      protocol: 'jmap',
      jmapHost: s.jmap.host ?? '',
      jmapPort: s.jmap.port === undefined || s.jmap.port === 443 ? '' : String(s.jmap.port),
    };
  }
  if (s?.imap) {
    f.imapHost = s.imap.host;
    f.imapPort = String(s.imap.port);
    f.imapSecurity = s.imap.security;
  }
  if (s?.smtp) {
    f.smtpHost = s.smtp.host;
    f.smtpPort = String(s.smtp.port);
    f.smtpSecurity = s.smtp.security;
  }
  return f;
}

export type FormField = 'imapHost' | 'imapPort' | 'smtpHost' | 'smtpPort' | 'jmapHost' | 'jmapPort';
export type FormError = 'host' | 'port' | 'relay';

export type FormResult =
  | { ok: true; protocol: MailProtocol; servers: AccountServers }
  | { ok: false; field: FormField; error: FormError };

/** A host as the user typed it, trimmed and without a trailing dot; null when it cannot be a host name or address. */
function host(raw: string): string | null {
  const h = raw.trim().replace(/\.$/, '').toLowerCase();
  if (!h || h.length > 253 || /[\s/@?#]/.test(h)) return null;
  return h;
}

function port(raw: string): number | null {
  const t = raw.trim();
  if (!/^\d{1,5}$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= 65535 ? n : null;
}

/** The connect's `servers` from the form, or the first field to fix. */
export function serversOf(f: ServerForm): FormResult {
  if (f.protocol === 'jmap') {
    const h = host(f.jmapHost);
    if (!h) return { ok: false, field: 'jmapHost', error: 'host' };
    if (f.jmapPort.trim() === '') return { ok: true, protocol: 'jmap', servers: { jmap: { host: h } } };
    const p = port(f.jmapPort);
    if (p === null) return { ok: false, field: 'jmapPort', error: 'port' };
    return { ok: true, protocol: 'jmap', servers: { jmap: { host: h, port: p } } };
  }
  const ih = host(f.imapHost);
  if (!ih) return { ok: false, field: 'imapHost', error: 'host' };
  const ip = port(f.imapPort);
  if (ip === null) return { ok: false, field: 'imapPort', error: 'port' };
  const sh = host(f.smtpHost);
  if (!sh) return { ok: false, field: 'smtpHost', error: 'host' };
  const sp = port(f.smtpPort);
  if (sp === null) return { ok: false, field: 'smtpPort', error: 'port' };
  if (sp === 25) return { ok: false, field: 'smtpPort', error: 'relay' };
  return {
    ok: true,
    protocol: 'imap',
    servers: {
      imap: { host: ih, port: ip, security: f.imapSecurity },
      smtp: { host: sh, port: sp, security: f.smtpSecurity },
    },
  };
}
