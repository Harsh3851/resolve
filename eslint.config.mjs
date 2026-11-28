// @ts-check
import js from '@eslint/js';
import angular from 'angular-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/out-tsc/**',
      '**/coverage/**',
      '**/.angular/**',
      '.data/**',
      'e2e/playwright-report/**',
      'e2e/test-results/**',
    ],
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [js.configs.recommended],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    files: ['**/*.ts'],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.strictTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      'no-console': 'error',
      eqeqeq: ['error', 'always'],
    },
  },
  {
    // Tenancy (ADR-0007): raw driver access bypasses the Mongoose tenancy plugin, so it is
    // confined to the audited infra layer.
    files: ['apps/api/src/**/*.ts'],
    ignores: ['apps/api/src/infra/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'mongodb',
              message: 'Raw driver access is only allowed in src/infra (ADR-0007).',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[property.name='collection']",
          message: 'Model.collection bypasses tenancy guards; use a tenant repository (ADR-0007).',
        },
        {
          selector: "MemberExpression[property.name='db']",
          message: 'connection.db bypasses tenancy guards; use a tenant repository (ADR-0007).',
        },
      ],
    },
  },
  {
    files: ['apps/web/**/*.ts'],
    extends: [...angular.configs.tsRecommended],
    processor: angular.processInlineTemplates,
    rules: {
      '@angular-eslint/directive-selector': [
        'error',
        { type: 'attribute', prefix: 'rs', style: 'camelCase' },
      ],
      '@angular-eslint/component-selector': [
        'error',
        { type: 'element', prefix: 'rs', style: 'kebab-case' },
      ],
      '@angular-eslint/prefer-standalone': 'error',
      '@angular-eslint/prefer-on-push-component-change-detection': 'error',
      // ADR-0015: compensating controls for unpatched Angular 19 advisories + generic XSS sinks.
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@angular/common',
              importNames: ['formatDate'],
              message:
                'formatDate has an unpatched DoS advisory on 19.x; use DatePipe with a constant format (ADR-0015).',
            },
            {
              name: '@angular/common/http',
              importNames: ['withXsrfConfiguration', 'HttpClientXsrfModule'],
              message:
                'Angular XSRF config is affected by GHSA-jfgx-762w-99vr; CSRF uses the refresh-route header (ADR-0006, ADR-0015).',
            },
            {
              name: '@angular/platform-browser',
              importNames: [
                'provideClientHydration',
                'withHttpTransferCacheOptions',
                'withI18nSupport',
              ],
              message:
                'Hydration/transfer cache are affected by unpatched advisories; the app is CSR-only (ADR-0015).',
            },
          ],
          patterns: [
            {
              group: [
                '@angular/ssr',
                '@angular/ssr/*',
                '@angular/platform-server',
                '@angular/platform-server/*',
              ],
              message: 'SSR is out of scope on Angular 19 (unpatched SSR advisories, ADR-0015).',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'MemberExpression[property.name=/^bypassSecurityTrust/]',
          message: 'Sanitizer bypasses are banned (ADR-0015).',
        },
        {
          selector:
            'AssignmentExpression > MemberExpression.left[property.name=/^(innerHTML|outerHTML)$/]',
          message: 'Direct HTML sinks are banned; use Angular bindings (ADR-0015).',
        },
        {
          selector: "CallExpression[callee.property.name='insertAdjacentHTML']",
          message: 'Direct HTML sinks are banned; use Angular bindings (ADR-0015).',
        },
        {
          selector: "MemberExpression[object.name='document'][property.name=/^write(ln)?$/]",
          message: 'document.write is banned (ADR-0015).',
        },
      ],
      // Angular DI relies on runtime class references; inline type-only imports break it.
      '@typescript-eslint/consistent-type-imports': 'off',
      '@typescript-eslint/no-extraneous-class': 'off',
    },
  },
  {
    files: ['apps/web/**/*.html'],
    extends: [...angular.configs.templateRecommended, ...angular.configs.templateAccessibility],
  },
  prettier,
);
