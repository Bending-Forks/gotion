import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { encodeClientMessage, encodeOperation, encodeServerMessage, idKey, MAX_MESSAGE_BYTES, PROTOCOL_VERSION, Replica } from '@gotion/crdt';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';
import { ALICE, BOB, memoryPorts, PAGE } from '../services/editing/src/app/session-fixture.ts';
import { registerSessions } from '../services/editing/src/adapters/websocket.ts';
import { PageBlockTree } from '../services/editing/src/domain/page-block-tree.ts';
import {
  buildPageOperations,
  canonicalPageState,
  createEditorSchedule,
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
const CLI_PATH = fileURLToPath(new URL('./load/cli.ts', import.meta.url));

function countBlocks(blocks) {
  return blocks.reduce((total, block) => total + 1 + countBlocks(block.children), 0);
}

async function startEditingServer(fakes, port = 0, options = {}) {
  const app = Fastify();
  const activeSockets = new Set();
  if (options.onMeasures) {
    app.post('/v1/pages/:pageId/measures', async (request, reply) => {
      options.onMeasures(request.params.pageId, request.body);
      return reply.code(204).send();
    });
  }
  registerSessions(app, fakes.sessions());
  app.addHook('onReady', async () => {
    app.websocketServer.on('connection', (socket) => {
      activeSockets.add(socket);
      socket.on('close', () => activeSockets.delete(socket));
    });
  });
  await app.listen({ host: '127.0.0.1', port });
  const boundPort = app.server.address().port;
  return { app, port: boundPort, httpBase: `http://127.0.0.1:${boundPort}`, wsBase: `ws://127.0.0.1:${boundPort}`, activeSockets };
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

test('editor schedules emit byte-identical operations and converge regardless of remote relay interleaving', () => {
  const plan = planDataset({ seed: 'interleave-init', members: 2, pages: 1, blocks: 1 });
  const initialOps = buildPageOperations(plan.pages[0], 1, plan.seed);

  const simulate = (relayPeerBeforeEachStep, mode) => {
    const repA = new Replica();
    const repB = new Replica();
    const tree = new PageBlockTree(PAGE);
    for (const op of initialOps) {
      repA.apply(op);
      repB.apply(op);
      tree.apply(op);
    }
    const schedA = createEditorSchedule(initialOps, 2, createRng('sched-seed').fork('a'), mode);
    const schedB = createEditorSchedule(initialOps, 3, createRng('sched-seed').fork('b'), mode);
    const emittedA = [];
    const emittedB = [];

    for (let step = 0; step < 25; step++) {
      const opsB = schedB.nextEdit();
      for (const op of opsB) {
        repB.apply(op);
        emittedB.push(op);
      }
      if (relayPeerBeforeEachStep) {
        // Deliver B's operations to A and the server BEFORE A generates its next edit.
        for (const op of opsB) {
          repA.apply(op);
          tree.apply(op);
        }
      }
      const opsA = schedA.nextEdit();
      for (const op of opsA) {
        repA.apply(op);
        tree.apply(op);
        emittedA.push(op);
      }
      if (relayPeerBeforeEachStep) {
        for (const op of opsA) {
          repB.apply(op);
        }
      }
    }

    if (!relayPeerBeforeEachStep) {
      // Deliver all of B's operations AFTER A finished all its edits.
      for (const op of emittedB) {
        repA.apply(op);
        tree.apply(op);
      }
      for (const op of emittedA) {
        repB.apply(op);
      }
    }

    assert.equal(canonicalPageState(repA), canonicalPageState(repB));
    assert.deepEqual(repA.blocks(), tree.blocks());
    return {
      aJson: emittedA.map(encodeOperation),
      bJson: emittedB.map(encodeOperation),
      state: canonicalPageState(repA),
    };
  };

  for (const mode of ['keystroke', 'mixed']) {
    const eager = simulate(true, mode);
    const deferred = simulate(false, mode);
    assert.deepEqual(eager.aJson, deferred.aJson, `${mode}: editor A emits identical operations under both schedules`);
    assert.deepEqual(eager.bJson, deferred.bJson, `${mode}: editor B emits identical operations under both schedules`);
    assert.equal(eager.state, deferred.state, `${mode}: final converged state matches under both schedules`);
  }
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

test('five concurrent collaborators edit a 500-block page over WebSocket, converge, and only forward ack measures', async () => {
  const fakes = memoryPorts();
  const postedMeasures = [];
  const server = await startEditingServer(fakes, 0, {
    onMeasures: (pageId, body) => postedMeasures.push({ pageId, body }),
  });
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
    assert.equal(seeder.droppedCount, 0);
    assert.equal(seeder.acked.length, seedOps.length);
    assert.equal(countBlocks(seeder.replica.blocks()), 500);
    await seeder.leave();

    // Run 5 concurrent collaborators over the seeded 500-block page with sendMeasures enabled.
    const actors = [ALICE, BOB, ALICE, BOB, ALICE].map((userId, index) => ({ index, userId, cookie: 'session=test' }));
    const { report, acknowledgedByPage } = await runWorkload({
      url: server.httpBase,
      connect: connectDirect(server.wsBase),
      pages: [PAGE],
      actors,
      editorsPerPage: 5,
      seed: 'collab-5',
      opsPerEditor: 15,
      ratePerEditor: 0,
      editMode: 'mixed',
      sendMeasures: true,
      timing: FAST_TIMING,
    });

    assert.equal(report.converged, true);
    assert.equal(report.totals.refused, 0);
    assert.equal(report.totals.dropped, 0);
    assert.equal(report.totals.reconnects, 0);
    assert.ok(report.totals.acked >= 75, `expected at least 75 acked ops, got ${report.totals.acked}`);
    assert.equal(report.totals.acked, report.totals.submitted);
    assert.equal(report.joinLatency.count, 5);
    assert.equal(report.ackLatency.count, report.totals.acked);
    assert.ok(report.ackToRemoteApplyDelta.count >= report.totals.acked * 4);
    assert.ok(report.headlessTimings.remoteApplyWithRtt.count >= report.totals.acked * 4);
    assert.equal(acknowledgedByPage.get(PAGE).length, report.totals.acked);
    assert.ok(report.pages[0].finalBlocks >= 500);

    // Only `ack` is forwarded to Editing's Prometheus endpoint; browser paint metrics are excluded.
    const allForwarded = postedMeasures.flatMap((call) => call.body.measures);
    assert.ok(allForwarded.length > 0, 'forwarded ack measures');
    assert.ok(
      allForwarded.every((m) => m.measure === 'ack'),
      `expected only ack measures, got ${[...new Set(allForwarded.map((m) => m.measure))].join(', ')}`,
    );
  } finally {
    await server.app.close();
  }
});

test('partial join failure closes sibling sockets immediately without leaking open connections', async () => {
  const fakes = memoryPorts();
  const server = await startEditingServer(fakes);
  try {
    const outsider = createRng('outsider').uuid();
    const actors = [
      { index: 0, userId: ALICE, cookie: '' },
      { index: 1, userId: outsider, cookie: '' },
      { index: 2, userId: BOB, cookie: '' },
    ];
    await assert.rejects(
      runWorkload({
        connect: connectDirect(server.wsBase),
        pages: [PAGE],
        actors,
        editorsPerPage: 3,
        seed: 'forbidden-join',
        opsPerEditor: 5,
        timing: FAST_TIMING,
      }),
      /forbidden|ended/,
    );
    // Allow close frames to finish processing on the server, then verify zero sockets remain open.
    for (let waited = 0; server.activeSockets.size > 0 && waited < 1000; waited += 20) {
      await sleep(20);
    }
    assert.equal(server.activeSockets.size, 0, 'all sibling WebSockets closed after join failure');
  } finally {
    await server.app.close();
  }
});

test('waitForSeq on a resumed rejoin waits until delayed missed relays are actually applied to Replica', async () => {
  const app = Fastify();
  await app.register(websocket);
  let connections = 0;
  let releaseMissed;
  const missedGate = new Promise((resolve) => (releaseMissed = resolve));
  const remoteBlockOp = {
    type: 'insertBlock',
    version: PROTOCOL_VERSION,
    id: { replica: 2, counter: 1 },
    at: { parent: null, side: 'right' },
    place: { parent: null, key: 'a0' },
    content: { type: 'text' },
  };
  const remoteTextOp = {
    type: 'insertText',
    version: PROTOCOL_VERSION,
    id: { replica: 2, counter: 2 },
    at: { parent: { replica: 2, counter: 1 }, side: 'right' },
    text: 'missed',
  };

  app.get('/ws', { websocket: true }, (socket) => {
    const conn = ++connections;
    socket.on('message', async () => {
      if (conn === 1) {
        socket.send(encodeServerMessage({ type: 'sessionJoined', replica: 1, seq: 0, snapshot: { operations: [] } }));
        // Drop the first connection shortly after join so Session reconnects with `rejoin`.
        setTimeout(() => socket.close(4503), 30);
      } else {
        // Advertise seq 2 on resumed rejoin, then hold back the two missed relays until `missedGate` opens.
        socket.send(encodeServerMessage({ type: 'sessionJoined', replica: 1, seq: 2 }));
        await missedGate;
        socket.send(encodeServerMessage({ type: 'relayed', seq: 1, operation: remoteBlockOp }));
        socket.send(encodeServerMessage({ type: 'relayed', seq: 2, operation: remoteTextOp }));
      }
    });
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = app.server.address().port;
  try {
    const collaborator = await openCollaborator({
      url: `ws://127.0.0.1:${port}/ws`,
      connect: (url) => new WebSocket(url),
      timing: FAST_TIMING,
    });
    // Wait until the resumed `sessionJoined` has arrived while missed relays are still gated.
    for (let waited = 0; collaborator.catchUpSeq < 2 && waited < 3000; waited += 10) {
      await sleep(10);
    }
    assert.equal(collaborator.catchUpSeq, 2);
    assert.equal(collaborator.seq, 0, 'applied seq has not jumped ahead of missed relays');
    assert.equal(collaborator.caughtUp, false);

    let resolvedEarly = false;
    const waitPromise = collaborator.waitForSeq(2, 5_000).then(() => {
      resolvedEarly = true;
    });
    await sleep(60);
    assert.equal(resolvedEarly, false, 'waitForSeq must not resolve before missed relays arrive');
    assert.equal(collaborator.replica.blocks().length, 0);

    releaseMissed();
    await waitPromise;
    assert.equal(collaborator.caughtUp, true);
    assert.equal(collaborator.seq, 2);
    assert.equal(collaborator.replica.blocks().length, 1);
    assert.equal(collaborator.replica.blocks()[0].text.map((s) => s.text).join(''), 'missed');
    await collaborator.leave();
  } finally {
    await app.close();
  }
});

test('non-resumed rejoin records dropped unacknowledged operations instead of silently succeeding', async () => {
  const app = Fastify();
  await app.register(websocket);
  let connections = 0;

  app.get('/ws', { websocket: true }, (socket) => {
    const conn = ++connections;
    socket.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'joinSession') {
        if (conn === 1) {
          socket.send(encodeServerMessage({ type: 'sessionJoined', replica: 1, seq: 0, snapshot: { operations: [] } }));
        } else {
          // Non-resumed rejoin: fresh empty snapshot and a new replica id.
          socket.send(encodeServerMessage({ type: 'sessionJoined', replica: 2, seq: 0, snapshot: { operations: [] } }));
        }
      } else if (msg.type === 'submitEdit' && conn === 1) {
        // Drop before acking the submitted operation.
        socket.close(4503);
      }
    });
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = app.server.address().port;
  try {
    const collaborator = await openCollaborator({
      url: `ws://127.0.0.1:${port}/ws`,
      connect: (url) => new WebSocket(url),
      timing: FAST_TIMING,
    });
    collaborator.submit([
      {
        type: 'insertBlock',
        version: PROTOCOL_VERSION,
        id: { replica: collaborator.replicaId, counter: 1 },
        at: { parent: null, side: 'right' },
        place: { parent: null, key: 'a0' },
        content: { type: 'text' },
      },
    ]);
    await collaborator.drain(5_000);
    assert.equal(collaborator.acked.length, 0);
    assert.equal(collaborator.droppedCount, 1, 'dropped unacknowledged op is explicitly counted');
    await collaborator.leave();
  } finally {
    await app.close();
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
    assert.equal(report.totals.dropped, 0);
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

test('CLI plan prints deterministic summary JSON, flushes >64 KiB over a pipe, and rejects invalid flags', async () => {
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

  // Subprocess pipe test: output exceeds the 64 KiB Linux pipe buffer and must still flush complete valid JSON.
  const piped = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [CLI_PATH, 'plan', '--seed', 'pipe-large', '--pages', '2000', '--blocks', '200000', '--hot-pages', '600', '--hot-page-blocks', '100'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const chunks = [];
    let stderr = '';
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), stderr }));
  });
  assert.equal(piped.code, 0, piped.stderr);
  assert.ok(Buffer.byteLength(piped.stdout) > 65_536, `expected > 64 KiB output, got ${Buffer.byteLength(piped.stdout)} bytes`);
  const parsedPiped = JSON.parse(piped.stdout);
  assert.equal(parsedPiped.hotPages.length, 600);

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
