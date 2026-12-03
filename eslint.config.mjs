import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default [
  { ignores: ['**/node_modules/**', '**/dist/**', '**/generated/**', '**/.next/**', '.tools/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
];
