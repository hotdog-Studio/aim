import js from '@eslint/js';
import sonarjs from 'eslint-plugin-sonarjs';
import unicorn from 'eslint-plugin-unicorn';
import tseslint from 'typescript-eslint';

// The Sonar rules that failed the quality gate in releases 1.8 to 1.16. `corepack pnpm lint` catches them in an
// implementer's own run instead of at the end of a 15-minute gate. The Sonar rule key is in the comment on each line.
// Not turned on: S9382 (an `await` in a loop; ESLint's core `no-await-in-loop` is the same check but flags about 500 places, most of them
// sequences that are meant) stays a same-line `// NOSONAR` with the reason, or the owner turns it off in the SonarQube quality profile.
const sonarRules = {
  'sonarjs/cognitive-complexity': ['error', 15], // S3776
  'sonarjs/no-nested-conditional': 'error', // S3358
  'sonarjs/no-nested-template-literals': 'error', // S4624
  'sonarjs/no-misleading-array-reverse': 'error', // S4043
  'sonarjs/no-os-command-from-path': 'error', // S4036
  'sonarjs/os-command': 'error', // S4721 (a shell string)
  'sonarjs/no-redundant-optional': 'error', // S4782
  'sonarjs/slow-regex': 'error', // S5852
  'sonarjs/super-linear-regex': 'error', // S8786
  // eslint-plugin-sonarjs has no S7747 / S7755; unicorn's rules are the same checks.
  'unicorn/no-useless-spread': 'error', // S7747 (a for-of over a copy of a Set or array)
  'unicorn/prefer-at': 'error', // S7755 (arr[arr.length - 1])
  'unicorn/prefer-code-point': 'error', // S7758 (String.fromCharCode)
  'sonarjs/single-char-in-character-classes': 'error', // S6397 (`[\w]`)
  'sonarjs/no-try-promise': 'error', // S4822 (a promise inside a `try` that is neither awaited nor given a `.catch`; `.then(a, b)` does not count)
  'sonarjs/no-inverted-boolean-check': 'error', // S1940 (`!(a === b)`)
  'sonarjs/no-selector-parameter': 'error', // S2301 (a boolean parameter that picks which of two actions a function takes)
  // S7718 (a `catch` parameter named `e` or `error`): eslint-plugin-sonarjs has no such rule; unicorn's is the nearest, and only an approximation of Sonar's (the names the tree
  // uses today are allowed: `e`, `err`, anything ending in `Err` or `Error`, `thrown`, `refused`, and `win`, which is Cypress's `.then(options, (win) => ...)` and no catch at all). If it reports a `.catch()` handler's parameter, extend `ignore`, do not rename.
  'unicorn/catch-error-name': ['error', { name: 'error', ignore: ['^e$', '^err$', 'Err$', 'Error$', '^thrown$', '^refused$', '^win$'] }],
};

// S2871: a `.sort()` / `.toSorted()` with no compare function sorts by UTF-16 code unit, not alphabetically. Sonar fires it in product code and scripts, so
// that is where it is an error. sonarjs's rule reads types (the typed files); in the scripts, which have none, a syntax check stands in for it.
// The test files (88 places at 1.17) sort lists to compare them, where any one order does.
const NO_COMPARE_SORT = "CallExpression[callee.property.name=/^(sort|toSorted)$/][arguments.length=0]";

const testFiles = ['**/*.test.{ts,tsx,mjs}', '**/*.cy.{ts,tsx}', 'apps/worker/test/**', 'apps/desktop/test/**', 'apps/web/test/**', 'apps/web/cypress/**', 'test/**'];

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
      'docs/superpowers/**', // the sprint workflow's records and tools: untracked, never linted
      'scripts/sdd/**',
      'vendor/**', // what `corepack pnpm tools:fetch` unpacks: other projects' files, never linted
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  { files: ['**/*.{ts,tsx,js,mjs}'], plugins: { sonarjs, unicorn }, rules: sonarRules },
  {
    // Type information, for the rules that read types (S4043 `.reverse()` on a value used elsewhere, S5852, S4782): the sources and tests
    // the packages' own tsconfigs cover. Files outside them (scripts, e2e, apps/worker/test) are linted without types.
    files: ['packages/core/src/**/*.{ts,tsx}', 'apps/worker/src/**/*.ts', 'apps/desktop/src/**/*.ts', 'apps/desktop/test/**/*.ts', 'apps/web/src/**/*.{ts,tsx}', 'apps/web/cypress/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: ['packages/core/tsconfig.test.json', 'apps/worker/tsconfig.test.json', 'apps/desktop/tsconfig.test.json', 'apps/web/tsconfig.test.json', 'apps/web/cypress/tsconfig.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    // S9383, a promise neither awaited nor caught. Only where there are types: the untyped scripts are read by eye.
    rules: { '@typescript-eslint/no-floating-promises': 'error' },
  },
  {
    files: ['packages/core/src/**/*.{ts,tsx}', 'apps/worker/src/**/*.ts', 'apps/desktop/src/**/*.ts', 'apps/web/src/**/*.{ts,tsx}'],
    ignores: testFiles,
    rules: { 'sonarjs/no-alphabetical-sort': 'error' }, // S2871
  },
  {
    files: ['**/*.{js,mjs}'],
    ignores: testFiles,
    rules: { 'no-restricted-syntax': ['error', { selector: NO_COMPARE_SORT, message: 'Give .sort() / .toSorted() a compare function, such as (a, b) => a.localeCompare(b) (S2871)' }] },
  },
  {
    // S7503 is an `async` function with no `await` (core `require-await` is the same check and reads no types).
    // S7727 is a function passed straight to an array method, which gets (item, index, array): wrap it, as `.map((x) => f(x))`.
    // The test files are exempt, as from S2871: they use `async` for an interface and pass helpers to `.map`, and Sonar does not flag these shapes in them.
    files: ['**/*.{ts,tsx,js,mjs}'],
    ignores: testFiles,
    rules: {
      'require-await': 'error', // S7503
      // `ticker.every(ms, fn)` (apps/web/src/server/event-guard.ts) is a timer with an `every` method, not an array method; the rule cannot tell.
      'unicorn/no-array-callback-reference': ['error', { ignore: ['ticker'] }], // S7727
      // The 1.18 gate (the test files are exempt: Sonar raised none in them, and the tests spell Windows paths with escaped backslashes).
      'unicorn/prefer-string-raw': 'error', // S7780 (a Windows path, SID or SDDL written with `\`)
      'unicorn/prefer-set-has': 'error', // S7776 (a constant list used only with `.includes()`)
      'sonarjs/regex-complexity': 'error', // S5843 (complexity above 20: split the pattern)
    },
  },
  {
    files: testFiles,
    rules: {
      'sonarjs/assertions-in-tests': 'error', // S2699
      'sonarjs/no-empty-test-file': 'error', // S2187
      'sonarjs/prefer-specific-assertions': 'error', // S5906 (`toHaveLength(n)` and the like, not `expect(x.length).toBe(n)`)
    },
  },
  {
    // Only the shell's main and preload files load `electron` as a value (its program is fetched the first time anything does);
    // every other module takes what it needs as a parameter and may name Electron's types with `import type`. imports.test.ts reads the same rule from the source.
    files: ['apps/desktop/**/*.ts'],
    ignores: ['apps/desktop/src/main.ts', 'apps/desktop/src/preload.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', { paths: [{ name: 'electron', message: 'Only main.ts and preload.ts load electron; take what you need as a parameter', allowTypeImports: true }], patterns: [{ group: ['electron/*'], message: 'Only main.ts and preload.ts load electron', allowTypeImports: true }] }],
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    ignores: ['apps/web/src/components/ui/Link.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'next/link', message: 'Import Link from components/ui/Link.ts' },
            { name: 'next/link.js', message: 'Import Link from components/ui/Link.ts' },
          ],
        },
      ],
    },
  },
);
