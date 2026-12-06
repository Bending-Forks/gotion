// ESLint on the TypeScript of Editing, of the CRDT package and of the web client: `npm run lint`.
import { readFileSync } from 'node:fs'
import js from '@eslint/js'
import { defineConfig, globalIgnores } from 'eslint/config'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

// The types of block, the members of the union BlockContent in the schema of the CRDT, so that a new one is covered with no change here
const blockTypes = readFileSync(new URL('packages/crdt/src/schema.ts', import.meta.url), 'utf8')
  .match(/export type BlockContent =([^;]+);/)[1]
  .split('|')
  .map((member) => member.trim())
  .filter(Boolean)

export default defineConfig(
  // The output of Vite, and the types generated from api/, never edited by hand
  globalIgnores(['**/dist/', 'client/web/src/api/generated/', 'services/editing/src/adapters/events/', 'services/editing/src/adapters/*-events/*.v*.ts', 'services/editing/src/adapters/membership-api.ts']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    // A name that starts with _ is unused on purpose, such as the parameters of a typed mock
    rules: { '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }] },
  },
  { files: ['client/web/**/*.{ts,tsx}'], extends: [reactHooks.configs.flat.recommended] },
  {
    // Real-time synchronization and persistence import no type of block, so a new type is added without changing them.
    // ponytail: an import type of the form import('...').X is not checked, nor a comparison with the tag of a type (content.type === 'code'), which the CRDT and the session log make for code and pageBlock as the rules of the Page Block Tree ask; move this to a test on the types, with a no-restricted-syntax on the tags, if a third one appears
    files: ['packages/crdt/src/**/*.ts', 'services/editing/src/app/{session-log,page-repository}.ts', 'services/editing/src/adapters/{*-store,postgres}.ts'],
    ignores: ['packages/crdt/src/{schema,index}.ts', '**/*.test.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{
          // The package and the relative paths, through which the schema or a module that re-exports it is reached. ESLint cannot see what a relative module re-exports, so it refuses any import * as from a relative path
          regex: '^(@gotion/crdt$|\\.)',
          importNames: blockTypes,
          message: 'QA-09: the CRDT, the session log and the repositories of Editing import no type of block, so a new type is added without changing them.',
        }],
      }],
    },
  },
)
