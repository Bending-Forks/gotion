import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeClientMessage, MAX_MESSAGE_BYTES, Replica } from '@gotion/crdt';
import { instanceOf } from '../services/editing/src/app/session.ts';
import { PageBlockTree } from '../services/editing/src/domain/page-block-tree.ts';
import { buildPageOperations, planDataset, REFERENCE_DATASET } from './load/plan.ts';
import { createRng, editingShard } from './load/prng.ts';
import { percentile, summarizeLatencies } from './load/stats.ts';

const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function countBlocks(blocks) {
  return blocks.reduce((total, block) => total + 1 + countBlocks(block.children), 0);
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

test('editingShard agrees with Editing FNV-1a instance assignment across instances and case', () => {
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
