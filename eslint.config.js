import js from '@eslint/js';
import ts from 'typescript-eslint';

export default ts.config(
  { ignores: ['**/node_modules/**', '.tooling/**', '**/coverage/**', '**/dist/**', '**/.next/**', '**/next-env.d.ts', '**/public/sw.js', '**/public/workers/**', '.taste-skill/**', '.playwright-cli/**', 'test-results/**', 'playwright-report/**'] },
  js.configs.recommended, ...ts.configs.recommended,
  { files: ['apps/web/scripts/*.mjs', 'scripts/*.mjs', 'benchmarks/*.mjs'], languageOptions: { globals: { process: 'readonly', console: 'readonly', caches: 'readonly', localStorage: 'readonly', URL: 'readonly', fetch: 'readonly', document: 'readonly', innerWidth: 'readonly' } } },
  { files: ['**/*.ts', '**/*.tsx'], rules: { '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }] } }
);
