import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { Pool } from 'pg';
import type { Access } from '../app/access.ts';
import { createTestDatabase } from './database-fixture.ts';
import { migrate } from './postgres.ts';
import { accessOf, createAccessCopy, createAccessLookup } from './roles.ts';

const workspace = crypto.randomUUID();
const user = crypto.randomUUID();

describe('the anticorruption layer', () => {
  test('lets an Admin or an Editor change the content and a Viewer only read it', () => {
    assert.equal(accessOf('Admin'), 'change');
    assert.equal(accessOf('Editor'), 'change');
    assert.equal(accessOf('Viewer'), 'read');
  });

  test('gives no access for a role it does not know', () => {
    assert.equal(accessOf('Owner'), undefined);
    assert.equal(accessOf(undefined), undefined);
  });
});

describe('the lookup of the accesses', () => {
  // A copy with one row, and a Membership that answers `answer` and counts the questions.
  function lookup(row: Access | undefined, answer: Access | undefined) {
    const asked: string[] = [];
    const service = createAccessLookup(
      { get: async () => row },
      {
        access: async (u, w) => {
          asked.push(`${w} ${u}`);
          return answer;
        },
      },
    );
    return { service, asked };
  }

  test('answers from the copy without asking Membership when the copy has a row', async () => {
    const { service, asked } = lookup('read', 'change');
    assert.equal(await service.canRead(user, workspace), true);
    assert.equal(await service.canChange(user, workspace), false);
    assert.deepEqual(asked, []);
  });

  test('asks Membership once for each check when the copy has no row', async () => {
    const { service, asked } = lookup(undefined, 'change');
    assert.equal(await service.canChange(user, workspace), true);
    assert.equal(await service.canRead(user, workspace), true);
    assert.deepEqual(asked, [`${workspace} ${user}`, `${workspace} ${user}`]);
  });

  test('denies when neither the copy nor Membership gives an access', async () => {
    const { service } = lookup(undefined, undefined);
    assert.equal(await service.canRead(user, workspace), false);
    assert.equal(await service.canChange(user, workspace), false);
  });
});

// Integration test against a real PostgreSQL, with the migrations of Editing: TEST_DATABASE_URL names a server where the test may create and drop a database.
const server = process.env.TEST_DATABASE_URL;

describe('the copy of the accesses on PostgreSQL', { skip: !server && 'TEST_DATABASE_URL is not set' }, () => {
  let pool: Pool | undefined;
  let drop: (() => Promise<void>) | undefined;

  before(async () => {
    let url: string;
    ({ url, drop } = await createTestDatabase(server!));
    await migrate(url, fileURLToPath(new URL('../../migrations', import.meta.url)), { debug() {}, info() {}, warn() {}, error() {} });
    pool = new Pool({ connectionString: url });
  });
  after(async () => {
    try {
      await pool?.end();
    } finally {
      await drop?.();
    }
  });

  test('keeps the last access granted to a member, whatever the case of the identifiers', async () => {
    const copy = createAccessCopy(pool!);
    const [w, u] = [crypto.randomUUID(), crypto.randomUUID()];
    assert.equal(await copy.get(u, w), undefined);
    await copy.grant(u, w, 'read');
    await copy.grant(u.toUpperCase(), w.toUpperCase(), 'change');
    assert.equal(await copy.get(u, w), 'change');
    assert.equal(await copy.get(u.toUpperCase(), w), 'change');
  });

  test('revokes one member, or every member of one workspace', async () => {
    const copy = createAccessCopy(pool!);
    const [w, other] = [crypto.randomUUID(), crypto.randomUUID()];
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    for (const [u, ws] of [[a, w], [b, w], [a, other]] as const) await copy.grant(u, ws, 'change');

    await copy.revoke(a, w);
    assert.deepEqual([await copy.get(a, w), await copy.get(b, w)], [undefined, 'change']);
    // Revoking what is already gone changes nothing.
    await copy.revoke(a, w);

    await copy.revokeAll(w);
    assert.deepEqual([await copy.get(b, w), await copy.get(a, other)], [undefined, 'change']);
  });
});
