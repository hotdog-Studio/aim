import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      '**/coverage/**',
      '**/results/**',
      '.claude/**',
      '.superpowers/**',
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    ignores: ['apps/web/src/components/ui/Link.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'next/link', message: 'Import Link from components/ui/Link.ts (R81)' },
            { name: 'next/link.js', message: 'Import Link from components/ui/Link.ts (R81)' },
          ],
        },
      ],
    },
  },
);
