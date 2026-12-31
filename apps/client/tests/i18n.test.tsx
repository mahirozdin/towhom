// SPDX-License-Identifier: AGPL-3.0-only
// P4.08 acceptance (I-14): English and Turkish catalogues with identical keys, a typed translate function
// with English fallback, and a client lint that rejects literal user-facing strings in JSX.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider, useT } from '../src/i18n/I18nProvider';
import { LOCALES, catalogues, resolveLocale, translate } from '../src/i18n';

describe('i18n catalogues (P4.08)', () => {
  it('ships English and Turkish', () => {
    expect([...LOCALES]).toEqual(['en', 'tr']);
  });

  it('has the same keys in English and Turkish', () => {
    expect(Object.keys(catalogues.tr).sort()).toEqual(Object.keys(catalogues.en).sort());
  });
});

describe('one word per thing (P26.20)', () => {
  it('no text calls a domain an address, or has an old word for sorting or for all accounts', () => {
    const old = { tr: /\{domain\} adres|alt adres|otomatik sıralama|tüm posta kutuları(?!nız)|bütün hesaplar(?!ın)/i, en: /all mailboxes/i };
    for (const locale of LOCALES) {
      expect(Object.entries(catalogues[locale]).filter(([, text]) => old[locale].test(text)), locale).toEqual([]);
    }
  });

  it.each([['en', 'All accounts', 'Account', 'Show all accounts'], ['tr', 'Tüm hesaplar', 'Hesap', 'Tüm hesapları göster']] as const)('all accounts are called the same everywhere (%s)', (locale, all, one, show) => {
    expect([translate(locale, 'mail.unified.allAccounts'), translate(locale, 'settings.allAccounts')]).toEqual([all, all]);
    expect([translate(locale, 'mail.unified.accountFilter'), translate(locale, 'commands.cmd.allAccounts')]).toEqual([one, show]);
  });
});

describe('translate (P4.08)', () => {
  it('returns the Turkish text with Turkish characters intact', () => {
    expect(translate('tr', 'app.backend.ok')).toBe('Sunucuya bağlanıldı');
    expect(translate('en', 'app.backend.ok')).toBe('Connected to the server');
  });

  it('fills {placeholders} and leaves unknown ones visible', () => {
    const cats = { en: { 'x.hi': 'Hi {name}, {n} new' }, tr: { 'x.hi': 'Merhaba {name}, {n} yeni' } };
    expect(translate('tr', 'x.hi', { name: 'Ayşe', n: 3 }, cats)).toBe('Merhaba Ayşe, 3 yeni');
    expect(translate('en', 'x.hi', { name: 'Ann' }, cats)).toBe('Hi Ann, {n} new');
  });

  it('falls back to English when a Turkish entry is missing at runtime', () => {
    const cats = { en: { 'x.only': 'Only English' }, tr: {} };
    expect(translate('tr', 'x.only', undefined, cats)).toBe('Only English');
  });

  it('returns the key itself when no catalogue has it', () => {
    expect(translate('tr', 'x.none', undefined, { en: {}, tr: {} })).toBe('x.none');
  });
});

describe('resolveLocale (P4.08)', () => {
  it.each([
    [['tr-TR', 'en-US'], 'tr'],
    [['TR'], 'tr'],
    [['de-DE', 'tr'], 'tr'],
    [['en-GB'], 'en'],
    [['de-DE', 'fr'], 'en'],
    [[], 'en'],
    [['', 'xx'], 'en'],
  ] as const)('%j -> %s', (langs, expected) => {
    expect(resolveLocale(langs)).toBe(expected);
  });
});

describe('I18nProvider (P4.08)', () => {
  function Probe() {
    const t = useT();
    return <p>{t('app.backend.ok')}</p>;
  }

  it('renders the chosen locale', () => {
    expect(renderToStaticMarkup(<I18nProvider locale="tr"><Probe /></I18nProvider>)).toBe('<p>Sunucuya bağlanıldı</p>');
  });

  it('defaults to English without a provider', () => {
    expect(renderToStaticMarkup(<Probe />)).toBe('<p>Connected to the server</p>');
  });
});

const clientRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const eslint = new ESLint({ cwd: clientRoot });

async function lintRules(code: string, file = 'src/app/Planted.tsx') {
  const [result] = await eslint.lintText(code, { filePath: join(clientRoot, file) });
  if (!result) throw new Error('eslint returned no result');
  return result.messages.map((m) => m.ruleId);
}

const NO_LITERAL = 'no-restricted-syntax';

describe('no literal UI strings lint (P4.08)', { timeout: 30_000 }, () => {
  it('fails a literal JSX text', async () => {
    expect(await lintRules('export const A = () => <p>Inbox</p>;\n')).toContain(NO_LITERAL);
  });

  it('fails a literal string in a JSX expression', async () => {
    expect(await lintRules("export const A = () => <p>{'Inbox'}</p>;\n")).toContain(NO_LITERAL);
  });

  it('fails a template literal in JSX', async () => {
    expect(await lintRules('export const A = ({ n }: { n: number }) => <p>{`${n} unread`}</p>;\n')).toContain(NO_LITERAL);
  });

  it.each(['aria-label', 'title', 'alt', 'placeholder'])('fails a literal %s attribute', async (attr) => {
    expect(await lintRules(`export const A = () => <input ${attr}="Search" />;\n`)).toContain(NO_LITERAL);
    expect(await lintRules(`export const A = () => <input ${attr}={'Search'} />;\n`)).toContain(NO_LITERAL);
  });

  it('passes translated text, whitespace and non-UI attributes', async () => {
    const code =
      "import { useT } from '../i18n/I18nProvider';\n" +
      'export function A() {\n' +
      '  const t = useT();\n' +
      '  return (\n' +
      '    <main id="root" className="x" data-backend="ok" aria-label={t(\'app.name\')}>\n' +
      "      <p>{t('app.backend.ok')}</p>\n" +
      '    </main>\n' +
      '  );\n' +
      '}\n';
    expect(await lintRules(code)).toEqual([]);
  });
});

describe('a language is a chunk of its own (P22.06)', () => {
  it('only English is there at first; loading adds Turkish, and until then the texts are English', async () => {
    vi.resetModules();
    const fresh = await import('../src/i18n');
    expect([fresh.hasLocale('en'), fresh.hasLocale('tr')]).toEqual([true, false]);
    expect(fresh.translate('tr', 'signin.title')).toBe('Sign in to ToWhom');
    await fresh.loadLocale('en');
    expect(fresh.hasLocale('tr')).toBe(false);
    await fresh.loadLocale('tr');
    expect(fresh.translate('tr', 'signin.title')).toBe("ToWhom'a giriş yap");
  });
});
