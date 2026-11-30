const nodeGlobals = {
  process: 'readonly',
  console: 'readonly',
  Buffer: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  fetch: 'readonly',
  AbortController: 'readonly',
  structuredClone: 'readonly',
  TextEncoder: 'readonly',
  TextDecoder: 'readonly',
};

const ignores = [
  'node_modules/**',
  '.asar-src/**',
  '.out/**',
  'bench-scratch/**',
  'temp/**',
  'packages/cli-win32-x64/bin/**',
  'host-guard-hard/.verify/**',
];

export default [
  {
    ignores,
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: nodeGlobals,
    },
    rules: {
      'no-empty': ['error', { allowEmptyCatch: false }],
      'no-unused-vars': [
        'warn',
        { args: 'none', caughtErrors: 'none' },
      ],
      'no-undef': 'error',
      eqeqeq: 'warn',
      'no-var': 'warn',
      'prefer-const': 'warn',
    },
  },
];
