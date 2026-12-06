import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cruise } from 'dependency-cruiser';
import { ESLint } from 'eslint';
import config from '../.dependency-cruiser.mjs';

// fixtures/fitness/ts/ mirrors the folders of the repository with one violation of each fitness function of
// .dependency-cruiser.mjs, so a rule that no longer matches the paths it governs fails here.
test('every fitness function of the TypeScript packages fails on its violation', async () => {
  const { output } = await cruise(['.'], {
    ...config.options,
    baseDir: fileURLToPath(new URL('fixtures/fitness/ts/', import.meta.url)),
    validate: true,
    ruleSet: { forbidden: config.forbidden },
  });
  const failed = new Set(output.summary.violations.map((v) => v.rule.name));
  assert.deepEqual([...failed].sort(), config.forbidden.map((r) => r.name).sort());
});

// ESLint forbids the types of block to the CRDT, the session log and the repositories of Editing: an import of one in each of them, however written, must fail, or the rule no longer matches the paths or the names it governs.
test('the CRDT, the session log and the repositories of Editing fail on an import of a type of block', async () => {
  const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });
  const imports = {
    'packages/crdt/src/replica.ts': "import type { CodeContent } from './schema.ts';",
    'services/editing/src/app/session-log.ts': "import type { TextContent } from '../domain/document.ts';",
    'services/editing/src/app/page-repository.ts': "export type { HeadingContent } from '@gotion/crdt';",
    'services/editing/src/adapters/log-store.ts': "import { type PageBlockContent } from '@gotion/crdt';",
    'services/editing/src/adapters/page-store.ts': "import * as crdt from '@gotion/crdt';",
    'services/editing/src/adapters/postgres.ts': "import type { ToDoContent } from '@gotion/crdt';",
  };
  for (const [filePath, code] of Object.entries(imports)) {
    const [result] = await eslint.lintText(`${code}\n`, { filePath });
    assert.ok(result.messages.some((m) => m.ruleId === 'no-restricted-imports'), `${filePath}: ${code}`);
  }
  // A package that holds no type of block may still be imported whole
  const [library] = await eslint.lintText("import * as pg from 'pg';\n", { filePath: 'services/editing/src/adapters/page-store.ts' });
  assert.ok(!library.messages.some((m) => m.ruleId === 'no-restricted-imports'), library.messages.map((m) => m.message).join('\n'));
});
