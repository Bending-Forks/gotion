// Deterministic reference dataset planner and CRDT page operation builder.
import {
  characterCount,
  keyBetween,
  PROTOCOL_VERSION,
  type BlockContent,
  type BlockId,
  type Id,
  type Operation,
  type PositionKey,
  type ReplicaId,
} from '@gotion/crdt';
import { createRng, editingShard, type SeededRng } from './prng.ts';

/** Default size of the reference workspace dataset. */
export const REFERENCE_DATASET = {
  members: 50,
  pages: 10_000,
  blocks: 1_000_000,
  hotPages: 10,
  hotPageBlocks: 500,
  maxFanout: 10,
  shards: 2,
} as const;

export type MemberRole = 'Admin' | 'Editor' | 'Viewer';

export type MemberPlan = {
  readonly index: number;
  readonly email: string;
  readonly password: string;
  readonly role: MemberRole;
};

export type PagePlan = {
  readonly index: number;
  readonly depth: number;
  readonly parentIndex: number | null;
  /** Lowercase UUID for every sub-page; `null` for the root page, which Editing creates on Workspace Created. */
  readonly pageId: string | null;
  readonly childIndices: readonly number[];
  readonly childPageIds: readonly string[];
  readonly title: string;
  readonly icon?: string;
  /** Number of non-pageBlock blocks to insert in this page. */
  readonly contentBlocks: number;
  /** Total blocks in this page (`contentBlocks + childPageIds.length`). */
  readonly totalBlocks: number;
  /** Whether this page is a designated benchmark/hot page with `hotPageBlocks` blocks. */
  readonly hot: boolean;
  /** Editing shard index (`FNV-1a(pageId) mod shards`) for sub-pages, `null` for the root page. */
  readonly shard: number | null;
};

export type DatasetCounts = {
  readonly members: number;
  readonly pages: number;
  readonly blocks: number;
  readonly hotPages: number;
  readonly hotPageBlocks: number;
  readonly maxFanout: number;
  readonly shards: number;
};

export type DatasetPlan = {
  readonly seed: string;
  readonly workspaceName: string;
  readonly counts: DatasetCounts;
  readonly members: readonly MemberPlan[];
  readonly pages: readonly PagePlan[];
  readonly hotPageIndices: readonly number[];
  /** Page indices grouped by tree depth (0 = root, 1 = children of root, ...). */
  readonly levels: readonly (readonly number[])[];
};

export type DatasetOptions = {
  readonly seed: string | number;
  readonly members?: number;
  readonly pages?: number;
  readonly blocks?: number;
  readonly hotPages?: number;
  readonly hotPageBlocks?: number;
  readonly maxFanout?: number;
  readonly shards?: number;
  readonly emailDomain?: string;
};

const ICONS = ['FileText', 'BookOpen', 'Folder', 'Code', 'CheckSquare', 'Layers', 'Database', 'Compass'] as const;
const CODE_LANGUAGES = ['typescript', 'go', 'sql', 'bash'] as const;
const SECTION_TOPICS = [
  'Architecture',
  'Operations',
  'Onboarding',
  'Runbooks',
  'Design',
  'Roadmap',
  'Notes',
  'Reviews',
  'Testing',
  'Releases',
] as const;

const WORDS = [
  'workspace',
  'page',
  'block',
  'session',
  'replica',
  'snapshot',
  'cursor',
  'outline',
  'section',
  'draft',
  'review',
  'checklist',
  'service',
  'gateway',
  'event',
  'stream',
  'log',
  'index',
  'query',
  'metric',
  'latency',
  'throughput',
  'cluster',
  'volume',
  'backup',
  'member',
  'editor',
  'viewer',
  'comment',
  'thread',
  'mention',
  'summary',
  'target',
  'budget',
  'baseline',
  'pipeline',
  'artifact',
  'manifest',
  'rollback',
  'recovery',
] as const;

function positiveInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
  return value;
}

function nonNegativeInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${value}`);
  }
  return value;
}

/** Builds a deterministic sentence of `wordCount` words with plain ASCII characters. */
export function buildSentence(rng: SeededRng, wordCount: number): string {
  const parts: string[] = [];
  for (let i = 0; i < wordCount; i++) {
    const word = rng.pick(WORDS);
    parts.push(i === 0 ? word[0]!.toUpperCase() + word.slice(1) : word);
  }
  return `${parts.join(' ')}.`;
}

/** Draws a deterministic UUID that maps to `targetShard` under `editingShard(id, shards)`. */
function uuidForShard(rng: SeededRng, shards: number, targetShard: number, used: Set<string>): string {
  for (;;) {
    const candidate = rng.uuid();
    if (!used.has(candidate) && editingShard(candidate, shards) === targetShard) {
      used.add(candidate);
      return candidate;
    }
  }
}

/** Plans the full reference dataset (members, balanced page tree, hot pages across shards and exact block counts). */
export function planDataset(options: DatasetOptions): DatasetPlan {
  const seed = String(options.seed);
  const membersCount = positiveInt('members', options.members ?? REFERENCE_DATASET.members);
  const pagesCount = positiveInt('pages', options.pages ?? REFERENCE_DATASET.pages);
  const maxFanout = positiveInt('maxFanout', options.maxFanout ?? REFERENCE_DATASET.maxFanout);
  const shards = positiveInt('shards', options.shards ?? REFERENCE_DATASET.shards);
  const blocksCount = nonNegativeInt('blocks', options.blocks ?? REFERENCE_DATASET.blocks);
  const minBlocks = pagesCount - 1;
  if (blocksCount < minBlocks) {
    throw new RangeError(`blocks (${blocksCount}) must be at least pages - 1 (${minBlocks}) to hold the page blocks of all sub-pages`);
  }
  const emailDomain = (options.emailDomain ?? 'load.gotion.local').trim().toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(emailDomain)) {
    throw new RangeError(`invalid emailDomain: ${emailDomain}`);
  }

  const rootRng = createRng(seed);
  const seedTag = rootRng.tag(8);
  const workspaceName = `Reference workspace ${seedTag}`;

  // 1. Members: member 0 creates the workspace (Admin); remaining members join via invite + accept.
  const memberRng = rootRng.fork('members');
  const viewersCount = membersCount >= 10 ? Math.floor(membersCount * 0.2) : 0;
  const editorsCount = membersCount - 1 - viewersCount;
  const members: MemberPlan[] = [];
  for (let index = 0; index < membersCount; index++) {
    const role: MemberRole = index === 0 ? 'Admin' : index <= editorsCount ? 'Editor' : 'Viewer';
    const padded = String(index).padStart(String(membersCount - 1).length || 2, '0');
    const secret = memberRng.uuid().replaceAll('-', '').slice(0, 16);
    members.push({
      index,
      email: `member-${padded}-${seedTag}@${emailDomain}`,
      password: `Gotion-${secret}`,
      role,
    });
  }

  // 2. Balanced BFS page tree with bounded fanout so no parent holds thousands of page blocks.
  const parentOf: (number | null)[] = new Array(pagesCount).fill(null);
  const depthOf: number[] = new Array(pagesCount).fill(0);
  const childrenOf: number[][] = Array.from({ length: pagesCount }, () => []);
  const levels: number[][] = [[0]];

  let nextIndex = 1;
  for (let depth = 0; nextIndex < pagesCount; depth++) {
    const parents = levels[depth]!;
    const currentLevel: number[] = [];
    for (const parent of parents) {
      for (let slot = 0; slot < maxFanout && nextIndex < pagesCount; slot++) {
        const child = nextIndex++;
        parentOf[child] = parent;
        depthOf[child] = depth + 1;
        childrenOf[parent]!.push(child);
        currentLevel.push(child);
      }
      if (nextIndex >= pagesCount) {
        break;
      }
    }
    levels.push(currentLevel);
  }

  // 3. Designate hot leaf pages (or the root page if pages === 1), balanced across `shards`.
  const leafIndices: number[] = [];
  for (let i = 0; i < pagesCount; i++) {
    if (childrenOf[i]!.length === 0) {
      leafIndices.push(i);
    }
  }
  const availableContentBlocks = blocksCount - minBlocks;
  const requestedHotBlocks = options.hotPageBlocks !== undefined ? nonNegativeInt('hotPageBlocks', options.hotPageBlocks) : undefined;
  const requestedHotPages = options.hotPages !== undefined ? nonNegativeInt('hotPages', options.hotPages) : undefined;

  const defaultHotPageBlocks =
    pagesCount === 1
      ? availableContentBlocks
      : availableContentBlocks >= REFERENCE_DATASET.hotPageBlocks
        ? REFERENCE_DATASET.hotPageBlocks
        : Math.floor(availableContentBlocks / 2);

  const hotPageBlocks = requestedHotBlocks !== undefined ? requestedHotBlocks : defaultHotPageBlocks;

  const autoMaxHotPages =
    hotPageBlocks === 0
      ? 0
      : pagesCount === 1
        ? 1
        : Math.min(
            REFERENCE_DATASET.hotPages,
            leafIndices.length,
            Math.floor(Math.max(0, availableContentBlocks - (pagesCount - 1)) / hotPageBlocks) ||
              Math.floor(availableContentBlocks / hotPageBlocks),
          );

  const hotPagesCount = requestedHotPages !== undefined ? requestedHotPages : autoMaxHotPages;

  if (hotPagesCount > leafIndices.length) {
    throw new RangeError(`hotPages (${hotPagesCount}) exceeds the number of leaf pages (${leafIndices.length})`);
  }
  const hotContentNeeded = hotPagesCount * hotPageBlocks;
  if (hotContentNeeded > availableContentBlocks) {
    throw new RangeError(
      `hotPages (${hotPagesCount}) * hotPageBlocks (${hotPageBlocks}) requires at least ${hotContentNeeded + minBlocks} total blocks, got ${blocksCount}`,
    );
  }

  // Pick hot pages from the deepest leaves, evenly spaced across leafIndices so they span different subtrees.
  const hotPageIndices: number[] = [];
  const hotSet = new Set<number>();
  if (hotPagesCount > 0) {
    const step = leafIndices.length / hotPagesCount;
    for (let k = 0; k < hotPagesCount; k++) {
      const idx = leafIndices[Math.floor(k * step)]!;
      hotPageIndices.push(idx);
      hotSet.add(idx);
    }
  }

  // 4. Deterministic sub-page UUIDs: hot sub-pages are assigned evenly across Editing shards.
  const idRng = rootRng.fork('page-ids');
  const usedIds = new Set<string>();
  const pageIds: (string | null)[] = new Array(pagesCount).fill(null);
  const hotShardByIndex = new Map<number, number>();
  hotPageIndices.forEach((pageIndex, k) => {
    if (pageIndex !== 0) {
      hotShardByIndex.set(pageIndex, k % shards);
    }
  });
  for (let i = 1; i < pagesCount; i++) {
    const targetShard = hotShardByIndex.get(i);
    if (targetShard !== undefined) {
      pageIds[i] = uuidForShard(idRng, shards, targetShard, usedIds);
    } else {
      let id = idRng.uuid();
      while (usedIds.has(id)) {
        id = idRng.uuid();
      }
      usedIds.add(id);
      pageIds[i] = id;
    }
  }

  // 5. Distribute remaining content blocks across non-hot pages so total blocks equals `blocksCount` exactly.
  const contentBlocks = new Array<number>(pagesCount).fill(0);
  for (const idx of hotPageIndices) {
    contentBlocks[idx] = hotPageBlocks;
  }
  const regularIndices: number[] = [];
  for (let i = 0; i < pagesCount; i++) {
    if (!hotSet.has(i)) {
      regularIndices.push(i);
    }
  }
  const remaining = availableContentBlocks - hotContentNeeded;
  if (regularIndices.length === 0 && remaining > 0) {
    // Every page is hot: place any leftover blocks on the last hot page only if hotPages was not explicitly pinned,
    // otherwise reject because exact hotPageBlocks cannot coexist with leftover blocks.
    if (requestedHotPages !== undefined || requestedHotBlocks !== undefined) {
      throw new RangeError(`all ${pagesCount} pages are hot with ${hotPageBlocks} blocks each, leaving ${remaining} unallocated blocks`);
    }
    contentBlocks[hotPageIndices.at(-1)!]! += remaining;
  } else if (regularIndices.length > 0 && remaining > 0) {
    const weightRng = rootRng.fork('block-weights');
    // Skewed positive weights in [0.4, 1.8] give realistic page size variation around the mean.
    const weights = regularIndices.map(() => 0.4 + weightRng.next() * 1.4);
    const totalWeight = weights.reduce((sum, w) => sum + w, 0);
    let assigned = 0;
    const fractions: { index: number; frac: number }[] = [];
    for (let i = 0; i < regularIndices.length; i++) {
      const exact = (remaining * weights[i]!) / totalWeight;
      const floor = Math.floor(exact);
      contentBlocks[regularIndices[i]!] = floor;
      assigned += floor;
      fractions.push({ index: regularIndices[i]!, frac: exact - floor });
    }
    fractions.sort((a, b) => b.frac - a.frac || a.index - b.index);
    const leftover = remaining - assigned;
    for (let i = 0; i < leftover; i++) {
      contentBlocks[fractions[i]!.index]! += 1;
    }
  }

  // 6. Assemble PagePlan entries with deterministic metadata.
  const metaRng = rootRng.fork('page-metadata');
  const pages: PagePlan[] = [];
  for (let i = 0; i < pagesCount; i++) {
    const childIndices = childrenOf[i]!;
    const childPageIds = childIndices.map((c) => pageIds[c]!);
    const hot = hotSet.has(i);
    const topic = SECTION_TOPICS[i % SECTION_TOPICS.length]!;
    const title =
      i === 0
        ? `Home — ${workspaceName}`
        : hot
          ? `Hot page ${hotPageIndices.indexOf(i) + 1} (${topic})`
          : `${topic} ${i}`;
    const icon = i === 0 ? 'Compass' : metaRng.next() < 0.35 ? metaRng.pick(ICONS) : undefined;
    const id = pageIds[i]!;
    pages.push({
      index: i,
      depth: depthOf[i]!,
      parentIndex: parentOf[i]!,
      pageId: id,
      childIndices,
      childPageIds,
      title,
      ...(icon !== undefined && { icon }),
      contentBlocks: contentBlocks[i]!,
      totalBlocks: contentBlocks[i]! + childPageIds.length,
      hot,
      shard: id === null ? null : editingShard(id, shards),
    });
  }

  return {
    seed,
    workspaceName,
    counts: {
      members: membersCount,
      pages: pagesCount,
      blocks: blocksCount,
      hotPages: hotPagesCount,
      hotPageBlocks,
      maxFanout,
      shards,
    },
    members,
    pages,
    hotPageIndices,
    levels,
  };
}

/**
 * Builds the deterministic CRDT operations that populate `page` on an empty replica assigned `replica`.
 * Produces exact `page.contentBlocks` content blocks plus exact `page.childPageIds.length` page blocks,
 * using valid sequential counters starting from `startCounter`.
 */
export function buildPageOperations(page: PagePlan, replica: ReplicaId, seed: string, startCounter = 1): Operation[] {
  const rng = createRng(seed).fork(`page:${page.index}`);
  const operations: Operation[] = [];
  let counter = startCounter;
  let lastElement: Id | null = null;
  let lastTopKey: PositionKey | null = null;
  let nestParent: BlockId | null = null;
  let lastNestedKey: PositionKey | null = null;

  const allocId = (span = 1): Id => {
    const id: Id = { replica, counter };
    counter += span;
    return id;
  };

  for (let b = 0; b < page.contentBlocks; b++) {
    let content: BlockContent;
    let text: string;
    let nested = false;

    if (b === 0) {
      content = { type: 'heading', level: 1 };
      text = page.title;
    } else {
      const kind = rng.weighted([
        { value: 'text' as const, weight: 55 },
        { value: 'heading' as const, weight: 10 },
        { value: 'bulletedList' as const, weight: 12 },
        { value: 'numberedList' as const, weight: 10 },
        { value: 'toDo' as const, weight: 8 },
        { value: 'code' as const, weight: 5 },
      ]);
      switch (kind) {
        case 'text':
          content = { type: 'text' };
          text = buildSentence(rng, rng.int(6, 14));
          break;
        case 'heading':
          content = { type: 'heading', level: rng.pick([2, 3] as const) };
          text = `Section ${b}: ${rng.pick(SECTION_TOPICS)}`;
          break;
        case 'bulletedList':
          content = { type: 'bulletedList' };
          text = buildSentence(rng, rng.int(4, 10));
          nested = nestParent !== null && rng.next() < 0.25;
          break;
        case 'numberedList':
          content = { type: 'numberedList' };
          text = buildSentence(rng, rng.int(4, 10));
          break;
        case 'toDo':
          content = { type: 'toDo', checked: rng.next() < 0.35 };
          text = buildSentence(rng, rng.int(4, 9));
          break;
        case 'code': {
          const language = rng.pick(CODE_LANGUAGES);
          content = { type: 'code', language };
          text = `const item${b} = "${rng.pick(WORDS)}";\nreturn item${b};`;
          break;
        }
      }
    }

    let parent: BlockId | null = null;
    let key: PositionKey;
    if (nested && nestParent !== null) {
      parent = nestParent;
      lastNestedKey = keyBetween(lastNestedKey, null);
      key = lastNestedKey;
    } else {
      lastTopKey = keyBetween(lastTopKey, null);
      key = lastTopKey;
    }

    const blockId = allocId(1);
    operations.push({
      type: 'insertBlock',
      version: PROTOCOL_VERSION,
      id: blockId,
      at: { parent: lastElement, side: 'right' },
      place: { parent, key },
      content,
    });

    if (!nested) {
      nestParent = content.type === 'bulletedList' || content.type === 'text' ? blockId : null;
      lastNestedKey = null;
    }

    const chars = characterCount(text);
    const textId = allocId(chars);
    operations.push({
      type: 'insertText',
      version: PROTOCOL_VERSION,
      id: textId,
      at: { parent: blockId, side: 'right' },
      text,
    });
    lastElement = { replica, counter: textId.counter + chars - 1 };

    // Apply inline styling on a subset of text blocks, anchored strictly inside the block's text.
    if (content.type === 'text' && chars >= 12 && (page.hot ? rng.next() < 0.15 : rng.next() < 0.05)) {
      const startOffset = rng.int(0, Math.min(4, chars - 6));
      const endOffset = rng.int(startOffset + 3, chars - 2);
      const mark = rng.pick(['bold', 'italic', 'code'] as const);
      const firstChar: Id = { replica, counter: textId.counter + startOffset };
      const lastChar: Id = { replica, counter: textId.counter + endOffset };
      const nextChar: Id = { replica, counter: textId.counter + endOffset + 1 };
      operations.push({
        type: 'setMark',
        version: PROTOCOL_VERSION,
        id: allocId(1),
        mark,
        applied: true,
        start: { element: firstChar, side: 'before' },
        end: mark === 'code' ? { element: lastChar, side: 'after' } : { element: nextChar, side: 'before' },
      });
    }
  }

  for (const subPage of page.childPageIds) {
    lastTopKey = keyBetween(lastTopKey, null);
    const blockId = allocId(1);
    operations.push({
      type: 'insertBlock',
      version: PROTOCOL_VERSION,
      id: blockId,
      at: { parent: lastElement, side: 'right' },
      place: { parent: null, key: lastTopKey },
      content: { type: 'pageBlock', subPage },
    });
    lastElement = blockId;
  }

  return operations;
}
