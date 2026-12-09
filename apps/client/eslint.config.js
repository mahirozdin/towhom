// SPDX-License-Identifier: AGPL-3.0-only
// Baseline lint for the client workspace (P4.02); verify:batch runs it with --max-warnings 0 and
// tests/lint-gate.test.ts proves it rejects planted errors (P4.04); P4.08 extends it.
import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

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
    files: ['*.config.{js,ts}', 'tests/**', 'e2e/**'],
    languageOptions: { globals: { ...globals.node } },
  },
);
