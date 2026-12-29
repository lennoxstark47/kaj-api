// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

/** One place asks OpenRouter, so that every request has its limits. See docs/11-ai.md. */
const onlyAi = {
  group: ['**/ai/openrouter', '**/ai/openrouter.js'],
  message: 'Use askModel in services/ai/ask.ts. Only services/ai/ may call OpenRouter.',
};

export default tseslint.config(
  { ignores: ['dist/', 'coverage/', 'node_modules/', 'src/db/migrations/'] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      eqeqeq: ['error', 'always'],
      'no-console': 'error',
    },
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['src/services/ai/**', 'src/config.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [onlyAi] }],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            ":matches(Literal[value=/openrouter\\.ai/i], TemplateElement[value.raw=/openrouter\\.ai/i], Identifier[name='OPENROUTER_URL'])",
          message: onlyAi.message,
        },
      ],
    },
  },
  {
    // Routes and tools translate input and output. Only services and db/ may touch the database.
    files: ['src/**/*.ts'],
    ignores: ['src/services/**', 'src/db/**', 'src/server.ts', 'src/cli.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'pg', message: 'Use a service. Only services/ and db/ use the database.' },
          ],
          patterns: [
            onlyAi,
            {
              group: ['drizzle-orm', 'drizzle-orm/*', '**/db/*', '**/db'],
              message: 'Use a service. Only services/ and db/ use the database.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/cli.ts', 'src/db/bootstrap.ts', 'scripts/**/*.ts'],
    rules: { 'no-console': 'off' },
  },
  {
    files: ['tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },
  { files: ['eslint.config.js'], ...tseslint.configs.disableTypeChecked },
  prettier,
);
