// SPDX-License-Identifier: AGPL-3.0-only
// Baseline lint for the client workspace (P4.02); verify:batch runs it with --max-warnings 0 and
// tests/lint-gate.test.ts proves it rejects planted errors (P4.04). P4.08 (I-14) adds the no-literal-UI-string
// rule below; tests/i18n.test.tsx proves it rejects planted JSX text, string/template expressions and attributes.
import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// I-14: user-facing text comes from the EN/TR catalogues (src/i18n) through useT(), never from a literal.
const UI_ATTRS = '/^(alt|title|placeholder|label|aria-label|aria-description|aria-placeholder|aria-roledescription|aria-valuetext)$/';
const LITERAL_MSG = 'User-facing text must come from the EN/TR catalogues via useT() (I-14), not a literal.';
const noLiteralUiStrings = [
  { selector: 'JSXText[value=/\\S/]', message: LITERAL_MSG },
  { selector: 'JSXExpressionContainer[parent.type=/^JSX(Element|Fragment)$/] > Literal[value=/\\S/]', message: LITERAL_MSG },
  { selector: 'JSXExpressionContainer[parent.type=/^JSX(Element|Fragment)$/] > TemplateLiteral', message: LITERAL_MSG },
  { selector: `JSXAttribute[name.name=${UI_ATTRS}] > Literal`, message: LITERAL_MSG },
  { selector: `JSXAttribute[name.name=${UI_ATTRS}] > JSXExpressionContainer > Literal`, message: LITERAL_MSG },
  { selector: `JSXAttribute[name.name=${UI_ATTRS}] > JSXExpressionContainer > TemplateLiteral`, message: LITERAL_MSG },
];

export default tseslint.config(
  { ignores: ['dist/**', 'src/generated/**', 'test-results/**', 'playwright-report/**'] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: { ...reactHooks.configs.recommended.rules },
  },
  {
    files: ['src/**/*.tsx'],
    rules: { 'no-restricted-syntax': ['error', ...noLiteralUiStrings] },
  },
  {
    files: ['*.config.{js,ts}', 'tests/**', 'e2e/**'],
    languageOptions: { globals: { ...globals.node } },
  },
);
