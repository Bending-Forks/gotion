import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { encodeClientMessage, idKey, MAX_MESSAGE_BYTES, Replica } from '@gotion/crdt';
import Fastify from 'fastify';
import { ALICE, BOB, memoryPorts, PAGE } from '../services/editing/src/app/session-fixture.ts';
import { registerSessions } from '../services/editing/src/adapters/websocket.ts';
import { PageBlockTree } from '../services/editing/src/domain/page-block-tree.ts';
import {
  buildPageOperations,
  canonicalPageState,
  createRng,
  editingShard,
  generateEdit,
  openCollaborator,
  percentile,
  planDataset,
  REFERENCE_DATASET,
  runCli,
  runWorkload,
  summarizeLatencies,
} from './load/index.ts';

const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FAST_TIMING = { ping: 50, deadline: 150, retry: 20, maxRetry: 100 };

function countBlocks(blocks) {
  return blocks.reduce((total, block) => total + 1 + countBlocks(block.children), 0);
}

async function startEditingServer(fakes, port = 0) {
  const app = Fastify();
  registerSessions(app, fakes.sessions());
  await app.listen({ host: '127.0.0.1', port });
  const boundPort = app.server.address().port;
  return { app, port: boundPort, wsBase: `ws://127.0.0.1:${boundPort}` };
}

function connectDirect(wsBase) {
  return (actor, pageId) => new WebSocket(`${wsBase}/v1/pages/${pageId}/session`, { headers: { 'x-user-id': actor.userId } });
}

test('seeded PRNG is repeatable, produces valid v4 UUIDs and isolates forked streams', () => {
  const a = createRng('seed-42');
  const b = createRng('seed-42');
  const other = createRng('seed-43');

  const uuidsA = Array.from({ length: 20 }, () => a.uuid());
  const uuidsB = Array.from({ length: 20 }, () => b.uuid());
  const uuidsOther = Array.from({ length: 20 }, () => other.uuid());

  assert.deepEqual(uuidsA, uuidsB);
  assert.notDeepEqual(uuidsA, uuidsOther);
  for (const id of uuidsA) {
    assert.match(id, LOWERCASE_UUID);
  }

  // Forked stream is independent of how many draws happened on the parent stream before forking.
  assert.equal(a.fork('page:7').uuid(), createRng('seed-42').fork('page:7').uuid());
  assert.notEqual(a.fork('page:7').uuid(), a.fork('page:8').uuid());
});

test('editingShard agrees with Editing FNV-1a instance assignment across instances and case', async () => {
  const { instanceOf } = await import('../services/editing/src/app/session.ts');
  const rng = createRng('shards');
  for (let i = 0; i < 50; i++) {
    const id = rng.uuid();
    for (const instances of [1, 2, 3, 5]) {
      assert.equal(editingShard(id, instances), instanceOf(id, instances));
      assert.equal(editingShard(id.toUpperCase(), instances), instanceOf(id, instances));
    }
  }
});

test('reference dataset plan meets exact scale, tree connectivity, hot page size and shard balance', () => {
  const plan = planDataset({ seed: 'ref-1' });
  const again = planDataset({ seed: 'ref-1' });
  assert.deepEqual(plan, again);

  assert.equal(plan.members.length, REFERENCE_DATASET.members);
  assert.equal(plan.members[0].role, 'Admin');
  assert.equal(new Set(plan.members.map((m) => m.email)).size, REFERENCE_DATASET.members);
  assert.ok(plan.members.filter((m) => m.role === 'Editor').length >= 30);
  assert.ok(plan.members.every((m) => m.password.length >= 8 && m.password.length <= 128));

  assert.equal(plan.pages.length, REFERENCE_DATASET.pages);
  assert.equal(plan.pages[0].parentIndex, null);
  assert.equal(plan.pages[0].pageId, null);

  let totalBlocks = 0;
  let totalPageBlocks = 0;
  const subPageIds = new Set();
  for (const page of plan.pages) {
    totalBlocks += page.totalBlocks;
    totalPageBlocks += page.childPageIds.length;
    assert.equal(page.totalBlocks, page.contentBlocks + page.childPageIds.length);
    assert.ok(page.childPageIds.length <= REFERENCE_DATASET.maxFanout);
    if (page.index > 0) {
      assert.match(page.pageId, LOWERCASE_UUID);
      assert.ok(!subPageIds.has(page.pageId), 'unique sub-page UUIDs');
      subPageIds.add(page.pageId);
      assert.ok(page.parentIndex !== null && page.parentIndex < page.index);
    }
  }
  assert.equal(totalBlocks, REFERENCE_DATASET.blocks);
  assert.equal(totalPageBlocks, REFERENCE_DATASET.pages - 1);
  assert.equal(plan.levels.flat().length, REFERENCE_DATASET.pages);

  // Hot pages: 10 leaf pages of 500 blocks each, split 5/5 across the two Editing shards.
  assert.equal(plan.hotPageIndices.length, REFERENCE_DATASET.hotPages);
  const shardCounts = [0, 0];
  for (const idx of plan.hotPageIndices) {
    const page = plan.pages[idx];
    assert.equal(page.hot, true);
    assert.equal(page.childPageIds.length, 0);
    assert.equal(page.totalBlocks, REFERENCE_DATASET.hotPageBlocks);
    assert.equal(page.contentBlocks, REFERENCE_DATASET.hotPageBlocks);
    shardCounts[page.shard] += 1;
  }
  assert.deepEqual(shardCounts, [5, 5]);
});

test('planDataset supports small scales and rejects impossible block or hot page configurations', () => {
  const single = planDataset({ seed: 'single', members: 3, pages: 1, blocks: 500 });
  assert.equal(single.pages.length, 1);
  assert.equal(single.pages[0].totalBlocks, 500);
  assert.equal(single.hotPageIndices.length, 1);
  assert.equal(single.members.filter((m) => m.role === 'Admin' || m.role === 'Editor').length, 3);

  const small = planDataset({ seed: 'small', members: 5, pages: 25, blocks: 2_500 });
  assert.equal(small.pages.reduce((sum, p) => sum + p.totalBlocks, 0), 2_500);
  assert.ok(small.hotPageIndices.length >= 2);

  assert.throws(() => planDataset({ seed: 'bad', pages: 10, blocks: 5 }), /at least pages - 1/);
  assert.throws(() => planDataset({ seed: 'bad', pages: 10, blocks: 1000, hotPages: 4, hotPageBlocks: 500 }), /total blocks/);
  assert.throws(() => planDataset({ seed: 'bad', pages: 3, blocks: 1000, hotPages: 3, hotPageBlocks: 100 }), /leaf pages/);
});

test('buildPageOperations produces valid CRDT operations accepted by Replica and PageBlockTree with exact block counts', () => {
  const plan = planDataset({ seed: 'ops-check', members: 5, pages: 25, blocks: 2_500 });
  const sampled = [plan.pages[0], plan.pages[1], plan.pages[plan.hotPageIndices[0]], plan.pages.at(-1)];

  for (const page of sampled) {
    const pageId = page.pageId ?? createRng('root-id').uuid();
    const ops = buildPageOperations(page, 1, plan.seed);
    const replica = new Replica();
    const tree = new PageBlockTree(pageId);

    for (const op of ops) {
      assert.ok(Buffer.byteLength(encodeClientMessage({ type: 'submitEdit', operation: op })) <= MAX_MESSAGE_BYTES);
      replica.apply(op);
      tree.apply(op);
    }

    assert.equal(countBlocks(replica.blocks()), page.totalBlocks, `exact blocks on page ${page.index}`);
    assert.equal(countBlocks(tree.blocks()), page.totalBlocks, `PageBlockTree blocks on page ${page.index}`);
    assert.deepEqual(
      tree.pageBlocks().map((pb) => pb.subPage),
      page.childPageIds,
      `sub-pages on page ${page.index}`,
    );
  }
});

test('generateEdit is deterministic from a seed and preserves page blocks', () => {
  const plan = planDataset({ seed: 'gen-seed', members: 3, pages: 5, blocks: 120 });
  const rootOps = buildPageOperations(plan.pages[0], 1, plan.seed);

  const runSequence = (mode) => {
    const replica = new Replica();
    for (const op of rootOps) {
      replica.apply(op);
    }
    const rng = createRng('edit-seed');
    const emitted = [];
    for (let i = 0; i < 40; i++) {
      const ops = generateEdit(replica, 2, rng, mode);
      for (const op of ops) {
        replica.apply(op);
        emitted.push(op);
      }
    }
    const pageBlocks = replica.blocks().filter((b) => b.content.type === 'pageBlock');
    return { emitted, pageBlocks: pageBlocks.length, state: canonicalPageState(replica) };
  };

  const mixedA = runSequence('mixed');
  const mixedB = runSequence('mixed');
  assert.deepEqual(mixedA, mixedB);
  assert.equal(mixedA.pageBlocks, plan.pages[0].childPageIds.length, 'page blocks stay intact');

  const keystrokeA = runSequence('keystroke');
  const keystrokeB = runSequence('keystroke');
  assert.deepEqual(keystrokeA, keystrokeB);
  assert.ok(keystrokeA.emitted.every((op) => op.type === 'insertText' && op.text.length === 1));
});

test('summarizeLatencies computes min, mean, p50, p95, p99 and max accurately', () => {
  assert.deepEqual(summarizeLatencies([]), {
    count: 0,
    minMs: null,
    meanMs: null,
    p50Ms: null,
    p95Ms: null,
    p99Ms: null,
    maxMs: null,
  });

  const samples = Array.from({ length: 100 }, (_, i) => i + 1);
  const summary = summarizeLatencies([...samples].reverse());
  assert.deepEqual(summary, {
    count: 100,
    minMs: 1,
    meanMs: 50.5,
    p50Ms: 50,
    p95Ms: 95,
    p99Ms: 99,
    maxMs: 100,
  });

  assert.equal(percentile([42], 0.99), 42);
  assert.throws(() => percentile([], 0.95));
  assert.throws(() => percentile([1, 2], 0));
});

test('five concurrent collaborators edit a 500-block page over WebSocket and converge with zero refused edits', async () => {
  const fakes = memoryPorts();
  const server = await startEditingServer(fakes);
  try {
    // Seed a 500-block page first using the collaborator helper.
    const plan = planDataset({ seed: 'hot-500', members: 5, pages: 1, blocks: 500 });
    const seeder = await openCollaborator({
      url: `${server.wsBase}/v1/pages/${PAGE}/session`,
      connect: (url) => new WebSocket(url, { headers: { 'x-user-id': ALICE } }),
      timing: FAST_TIMING,
    });
    const seedOps = buildPageOperations(plan.pages[0], seeder.replicaId, plan.seed);
    seeder.submit(seedOps);
    await seeder.drain(15_000);
    assert.equal(seeder.refusedCount, 0);
    assert.equal(countBlocks(seeder.replica.blocks()), 500);
    await seeder.leave();

    // Run 5 concurrent collaborators over the seeded 500-block page.
    const actors = [ALICE, BOB, ALICE, BOB, ALICE].map((userId, index) => ({ index, userId, cookie: '' }));
    const { report, acknowledgedByPage } = await runWorkload({
      connect: connectDirect(server.wsBase),
      pages: [PAGE],
      actors,
      editorsPerPage: 5,
      seed: 'collab-5',
      opsPerEditor: 15,
      ratePerEditor: 0,
      editMode: 'mixed',
      timing: FAST_TIMING,
    });

    assert.equal(report.converged, true);
    assert.equal(report.totals.refused, 0);
    assert.equal(report.totals.reconnects, 0);
    assert.ok(report.totals.acked >= 75, `expected at least 75 acked ops, got ${report.totals.acked}`);
    assert.equal(report.totals.acked, report.totals.submitted);
    assert.equal(report.joinLatency.count, 5);
    assert.equal(report.ackLatency.count, report.totals.acked);
    assert.ok(report.propagationLatency.count >= report.totals.acked * 4);
    assert.equal(acknowledgedByPage.get(PAGE).length, report.totals.acked);
    assert.ok(report.pages[0].finalBlocks >= 500);
  } finally {
    await server.app.close();
  }
});

test('collaborative workload recovers from an Editing restart with zero loss of acknowledged edits', async () => {
  const fakes = memoryPorts();
  let server = await startEditingServer(fakes);
  const controller = new AbortController();
  const actors = [ALICE, BOB].map((userId, index) => ({ index, userId, cookie: '' }));

  try {
    const workloadPromise = runWorkload({
      connect: connectDirect(server.wsBase),
      pages: [PAGE],
      actors,
      editorsPerPage: 2,
      seed: 'restart-seed',
      ratePerEditor: 40,
      durationMs: 15_000,
      editMode: 'keystroke',
      timing: FAST_TIMING,
      signal: controller.signal,
      onReady: async (handles) => {
        // Seed one block so keystrokes land on a block immediately.
        const first = handles[0].collaborator;
        const blockOp = buildPageOperations(planDataset({ seed: 'one', members: 2, pages: 1, blocks: 1 }).pages[0], first.replicaId, 'one');
        first.submit(blockOp);
        await first.drain(5_000);
      },
    });

    // Let steady edits accumulate, restart Editing on the same port, wait for more edits, then stop cleanly.
    await sleep(250);
    const savedPort = server.port;
    await server.app.close();
    await sleep(120);
    server = await startEditingServer(fakes, savedPort);
    await sleep(450);
    controller.abort();

    const { report, acknowledgedByPage } = await workloadPromise;
    assert.equal(report.converged, true);
    assert.ok(report.totals.reconnects >= 2, `expected reconnects on both editors, got ${report.totals.reconnects}`);
    assert.ok(report.totals.acked > 0, 'acknowledged operations recorded');

    // Every acknowledged operation must be present in Editing's session log once.
    const logIds = new Set(fakes.entries.map((entry) => idKey(entry.operation.id)));
    assert.equal(logIds.size, fakes.entries.length, 'no duplicate operation in the log');
    for (const ack of acknowledgedByPage.get(PAGE)) {
      assert.ok(logIds.has(ack.idKey), `acknowledged operation ${ack.idKey} survived restart`);
    }
  } finally {
    await server.app.close();
  }
});

test('CLI plan prints deterministic summary JSON and rejects invalid flags', async () => {
  const run = async (args) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = '';
    let err = '';
    stdout.on('data', (chunk) => (out += chunk));
    stderr.on('data', (chunk) => (err += chunk));
    const code = await runCli(args, { stdout, stderr });
    return { code, out, err };
  };

  const planRes = await run(['plan', '--seed', 'cli-1', '--members', '50', '--pages', '10000', '--blocks', '1000000']);
  assert.equal(planRes.code, 0, planRes.err);
  const summary = JSON.parse(planRes.out);
  assert.equal(summary.counts.members, 50);
  assert.equal(summary.counts.pages, 10_000);
  assert.equal(summary.counts.blocks, 1_000_000);
  assert.equal(summary.hotPages.length, 10);

  const helpRes = await run(['--help']);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.out, /Usage:/);

  const badCmd = await run(['unknown']);
  assert.equal(badCmd.code, 2);
  assert.match(badCmd.err, /unknown command/);

  const badFlag = await run(['plan', '--pages', '0']);
  assert.equal(badFlag.code, 2);
  assert.match(badFlag.err, /--pages/);

  const missingManifest = await run(['load']);
  assert.equal(missingManifest.code, 2);
  assert.match(missingManifest.err, /--manifest/);
});
