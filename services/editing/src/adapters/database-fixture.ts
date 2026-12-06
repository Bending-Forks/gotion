import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client, Pool } from 'pg';
import { migrate } from './postgres.ts';

// For the integration tests: creates an empty database on `server`, the TEST_DATABASE_URL, and returns its URL with the function that drops it.
export async function createTestDatabase(server: string): Promise<{ url: string; drop: () => Promise<void> }> {
  const admin = new Client(server);
  await admin.connect();
  const name = `editing_test_${randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(server);
  url.pathname = `/${name}`;
  const drop = async () => {
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  };
  return { url: url.href, drop };
}

// A test database with the migrations of Editing: its URL, its pool, and the function that ends the pool and drops the database.
export async function createMigratedDatabase(server: string): Promise<{ url: string; pool: Pool; close: () => Promise<void> }> {
  const { url, drop } = await createTestDatabase(server);
  const silent = { debug() {}, info() {}, warn() {}, error() {} };
  await migrate(url, fileURLToPath(new URL('../../migrations', import.meta.url)), silent).catch(async (err) => {
    await drop();
    throw err;
  });
  const pool = new Pool({ connectionString: url });
  return { url, pool, close: () => pool.end().finally(drop) };
}
