// SPDX-License-Identifier: AGPL-3.0-only
// P6.03 (I-03): in a real browser the page CSP lets the client reach only its backend. A deliberate fetch,
// WebSocket or EventSource to a mail provider host is refused by connect-src (a securitypolicyviolation, not a DNS
// error), while the same-origin /api prefix is allowed. Runs in verify:smoke next to start-page.spec.ts; it does
// not need the backend to be up.
import { expect } from '@playwright/test';
import { test } from './network-change';

test('CSP connect-src refuses a provider host and allows the backend prefix', async ({ page }) => {
  await page.goto('/');
  const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  expect(csp).toMatch(/(^|;\s*)connect-src 'self'(;|$)/);

  const result = await page.evaluate(async () => {
    const violations: { uri: string; directive: string }[] = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      violations.push({ uri: e.blockedURI, directive: e.effectiveDirective });
    });
    const outcomes: Record<string, string> = {};
    const g = globalThis as unknown as {
      fetch: typeof fetch;
      WebSocket: typeof WebSocket;
      EventSource: typeof EventSource;
    };
    try {
      await g.fetch('https://imap.gmail.com/');
      outcomes['fetch'] = 'reached';
    } catch {
      outcomes['fetch'] = 'refused';
    }
    try {
      const ws = new g.WebSocket('wss://imap-mail.outlook.com/');
      ws.close();
    } catch {
      outcomes['ws'] = 'threw';
    }
    const es = new g.EventSource('https://outlook.office365.com/events');
    await new Promise((r) => {
      es.onerror = r;
      setTimeout(r, 2000);
    });
    es.close();
    await g.fetch('/api/health').catch(() => undefined);
    await new Promise((r) => setTimeout(r, 500));
    return { outcomes, violations };
  });

  expect(result.outcomes['fetch']).toBe('refused');
  const blocked = result.violations.filter((v) => v.directive === 'connect-src').map((v) => new URL(v.uri).host);
  expect(blocked).toEqual(expect.arrayContaining(['imap.gmail.com', 'imap-mail.outlook.com', 'outlook.office365.com']));
  expect(result.violations.some((v) => v.uri.includes('/api/health'))).toBe(false);
});
