// SPDX-License-Identifier: AGPL-3.0-only
// P12.12 — the "Other (IMAP/JMAP)" settings form (blueprint §7.2 "manual host, port and security settings with
// autodiscovery"; contracts/openapi.yaml AccountServers). Expected values from the contract: TLS only (implicit TLS /
// STARTTLS), never SMTP port 25, ports 1–65535, an IMAP account names imap + smtp, a JMAP account jmap only (port
// default 443); the backend's proposal fills the form unchanged.
import { describe, expect, it, vi } from 'vitest';
import { connectMailbox, discoverServers, discoveryProblem, type OnboardingApi } from '../src/features/onboarding/mailboxConnect';
import { blankForm, formFromDiscovery, serversOf } from '../src/features/onboarding/otherServers';
import { presetOption } from '../src/features/onboarding/presets';
import { ApiError } from '../src/generated/api';

const err = (status: number) =>
  new ApiError({ status, code: 'bad_request', message: 'x', retryable: false, requestId: undefined, retryAfterSeconds: undefined });

describe('the settings form', () => {
  it('starts with the TLS defaults and no host', () => {
    expect(blankForm()).toEqual({
      protocol: 'imap', imapHost: '', imapPort: '993', imapSecurity: 'implicit_tls',
      smtpHost: '', smtpPort: '465', smtpSecurity: 'implicit_tls', jmapHost: '', jmapPort: '',
    });
    expect(serversOf(blankForm())).toEqual({ ok: false, field: 'imapHost', error: 'host' });
  });

  it('takes the backend proposal as it is', () => {
    const imap = formFromDiscovery({
      result: 'imap', provider_preset: 'other', source: 'srv', confirm: false,
      servers: { imap: { host: 'mail.ev.example', port: 143, security: 'starttls' }, smtp: { host: 'mail.ev.example', port: 587, security: 'starttls' } },
    });
    expect(serversOf(imap)).toEqual({
      ok: true, protocol: 'imap',
      servers: { imap: { host: 'mail.ev.example', port: 143, security: 'starttls' }, smtp: { host: 'mail.ev.example', port: 587, security: 'starttls' } },
    });
    // IMAP found without submission: the SMTP host is still to be entered.
    const noSmtp = formFromDiscovery({
      result: 'imap', provider_preset: 'other', source: 'srv', confirm: false,
      servers: { imap: { host: 'imap.ev.example', port: 993, security: 'implicit_tls' } },
    });
    expect(serversOf(noSmtp)).toEqual({ ok: false, field: 'smtpHost', error: 'host' });
    const jmap = formFromDiscovery({ result: 'jmap', provider_preset: 'other', source: 'srv', confirm: false, servers: { jmap: { host: 'jmap.ev.example', port: 443 } } });
    expect(jmap.protocol).toBe('jmap');
    expect(serversOf(jmap)).toEqual({ ok: true, protocol: 'jmap', servers: { jmap: { host: 'jmap.ev.example' } } });
    const odd = formFromDiscovery({ result: 'jmap', provider_preset: 'other', source: 'srv', confirm: true, servers: { jmap: { host: 'jmap.ev.example', port: 8443 } } });
    expect(serversOf(odd)).toEqual({ ok: true, protocol: 'jmap', servers: { jmap: { host: 'jmap.ev.example', port: 8443 } } });
  });

  it('cleans hosts and refuses bad hosts, ports and the relay port', () => {
    const f = { ...blankForm(), imapHost: '  IMAP.Posta.Example.  ', smtpHost: 'smtp.posta.example', smtpPort: ' 587 ', smtpSecurity: 'starttls' as const };
    expect(serversOf(f)).toEqual({
      ok: true, protocol: 'imap',
      servers: { imap: { host: 'imap.posta.example', port: 993, security: 'implicit_tls' }, smtp: { host: 'smtp.posta.example', port: 587, security: 'starttls' } },
    });
    for (const [patch, field, error] of [
      [{ imapHost: '   ' }, 'imapHost', 'host'],
      [{ imapHost: 'imap posta.example' }, 'imapHost', 'host'],
      [{ imapHost: 'https://imap.posta.example/' }, 'imapHost', 'host'],
      [{ imapHost: 'ali@posta.example' }, 'imapHost', 'host'],
      [{ imapPort: '0' }, 'imapPort', 'port'],
      [{ imapPort: '65536' }, 'imapPort', 'port'],
      [{ imapPort: '99a' }, 'imapPort', 'port'],
      [{ imapPort: '' }, 'imapPort', 'port'],
      [{ smtpPort: '25' }, 'smtpPort', 'relay'],
      [{ smtpPort: '-465' }, 'smtpPort', 'port'],
    ] as const) {
      expect(serversOf({ ...f, ...patch })).toEqual({ ok: false, field, error });
    }
    expect(serversOf({ ...blankForm(), protocol: 'jmap', jmapHost: 'jmap.posta.example', jmapPort: '70000' })).toEqual({ ok: false, field: 'jmapPort', error: 'port' });
    expect(serversOf({ ...blankForm(), protocol: 'jmap' })).toEqual({ ok: false, field: 'jmapHost', error: 'host' });
  });
});

describe('discovery and connect over the generated client', () => {
  it('sends only the trimmed address to discovery and the chosen servers with the connect', async () => {
    const api = {
      discoverAccountSettings: vi.fn(async () => ({ result: 'imap', source: 'guess', confirm: true }) as never),
      connectAccount: vi.fn(async () => ({}) as never),
    } as unknown as OnboardingApi;
    await discoverServers(api, '  b@kucuk.example ', 'k-1');
    expect(api.discoverAccountSettings).toHaveBeenCalledWith({ idempotencyKey: 'k-1', body: { email: 'b@kucuk.example' } });
    await connectMailbox(api, {
      preset: presetOption('other'), email: 'b@kucuk.example', secret: 'p',
      servers: { protocol: 'jmap', servers: { jmap: { host: 'jmap.kucuk.example' } } },
    }, 'k-2');
    expect(api.connectAccount).toHaveBeenCalledWith({
      idempotencyKey: 'k-2',
      body: { provider_preset: 'other', protocol: 'jmap', email: 'b@kucuk.example', auth_method: 'password', secret: 'p', servers: { jmap: { host: 'jmap.kucuk.example' } } },
    });
    // A preset connect carries no servers.
    await connectMailbox(api, { preset: presetOption('icloud'), email: 'z@icloud.com', secret: 'abcd' }, 'k-3');
    expect((api.connectAccount as ReturnType<typeof vi.fn>).mock.calls[1]?.[0].body).not.toHaveProperty('servers');
  });

  it('explains why discovery gave nothing', () => {
    expect(discoveryProblem(err(400))).toBe('address');
    expect(discoveryProblem(err(401))).toBe('signed_out');
    expect(discoveryProblem(err(429))).toBe('busy');
    expect(discoveryProblem(err(503))).toBe('unavailable');
    expect(discoveryProblem(new Error('network'))).toBe('unavailable');
  });
});
