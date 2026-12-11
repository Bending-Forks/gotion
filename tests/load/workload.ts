// Repeatable collaborative editing workload over WebSocket using the real client Session.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  characterCount,
  insertionKeys,
  PROTOCOL_VERSION,
  Replica,
  type BlockContent,
  type Id,
  type IdRange,
  type Operation,
  type ReplicaId,
  type Seq,
  type ShownBlock,
  type TreeNode,
} from '@gotion/crdt';
import {
  IN_FLIGHT,
  SESSION_TIMING,
  type ClientMeasure,
  type SessionTiming,
} from '../../client/web/src/session.ts';
import {
  openCollaborator,
  type AckRecord,
  type Collaborator,
  type LifecycleEvent,
} from './collaborator.ts';
import { GotionClient } from './http.ts';
import { buildSentence } from './plan.ts';
import { createRng, editingShard, type SeededRng } from './prng.ts';
import { summarizeLatencies, type LatencySummary } from './stats.ts';

export type EditMode = 'mixed' | 'keystroke';

export type WorkloadActor = {
  readonly index: number;
  readonly userId?: string;
  readonly email?: string;
  readonly cookie: string;
};

export type EditorHandle = {
  readonly pageId: string;
  readonly shard: number;
  readonly editorIndex: number;
  readonly actor: WorkloadActor;
  readonly collaborator: Collaborator;
};

/**
 * Headless timings recorded by `Session` without a browser DOM paint cycle:
 * `localApply` and `joinReady` exclude browser rendering; `remoteApplyWithRtt` adds the last measured RTT to
 * receive-to-apply on one clock; `ack` measures submit-to-ack over the network and server commit.
 */
export type HeadlessTimings = {
  readonly localApply: LatencySummary;
  readonly ack: LatencySummary;
  readonly remoteApplyWithRtt: LatencySummary;
  readonly joinReady: LatencySummary;
};

export type WorkloadOptions = {
  /** Base HTTP/HTTPS URL of the gateway; required unless `connect` is provided. */
  readonly url?: string;
  /** Public origin of the gateway, when `url` reaches it at another address, such as a NodePort. */
  readonly origin?: string;
  /** Custom WebSocket connector for in-process or proxied test harnesses. */
  readonly connect?: (actor: WorkloadActor, pageId: string, url: string) => WebSocket;
  readonly pages: readonly string[];
  readonly actors: readonly WorkloadActor[];
  readonly editorsPerPage?: number;
  readonly seed: string | number;
  /** Target edit actions per second per editor; `0` submits as fast as in-flight capacity allows. */
  readonly ratePerEditor?: number;
  /** Wall-clock duration in ms (defaults to 15 000 ms when `opsPerEditor` is not set). */
  readonly durationMs?: number;
  /** Fixed number of edit actions per editor for exact count-based repeatability. */
  readonly opsPerEditor?: number;
  readonly editMode?: EditMode;
  readonly verifyConvergence?: boolean;
  /** When true, forwards only network `ack` measures to Editing `/v1/pages/{pageId}/measures`, keeping browser paint histograms clean. */
  readonly sendMeasures?: boolean;
  readonly timing?: SessionTiming;
  readonly inFlight?: number;
  readonly shards?: number;
  readonly joinTimeoutMs?: number;
  readonly drainTimeoutMs?: number;
  /** Stops edit generation cleanly, drains in-flight operations, and checks convergence. */
  readonly signal?: AbortSignal;
  /** Hook called once all editors have joined, right before edit generation starts. */
  readonly onReady?: (editors: readonly EditorHandle[]) => void | Promise<void>;
};

export type EditorReport = {
  readonly pageId: string;
  readonly shard: number;
  readonly editorIndex: number;
  readonly replicaId: ReplicaId;
  readonly submitted: number;
  readonly acked: number;
  readonly refused: number;
  readonly dropped: number;
  readonly reconnects: number;
  readonly joinMs: number;
  readonly maxAckGapMs: number | null;
  readonly ackLatency: LatencySummary;
  readonly lifecycle: readonly LifecycleEvent[];
};

export type PageWorkloadReport = {
  readonly pageId: string;
  readonly shard: number;
  readonly editors: number;
  readonly submitted: number;
  readonly acked: number;
  readonly refused: number;
  readonly dropped: number;
  readonly reconnects: number;
  readonly converged: boolean | null;
  readonly finalBlocks: number;
  readonly finalSeq: Seq;
  readonly maxAckGapMs: number | null;
  readonly joinLatency: LatencySummary;
  readonly ackLatency: LatencySummary;
  /** Client-side arrival comparison (`max(0, peerApplyAt - authorAckAt)`), informative only; use `headlessTimings.remoteApplyWithRtt` or browser measurements for propagation bounds. */
  readonly ackToRemoteApplyDelta: LatencySummary;
  /** End-to-end duration from author submit to peer CRDT apply on one monotonic clock. */
  readonly sendToRemoteLatency: LatencySummary;
};

export type WorkloadReport = {
  readonly seed: string;
  readonly editMode: EditMode;
  readonly startedAt: string;
  readonly elapsedMs: number;
  readonly config: {
    readonly pages: number;
    readonly editorsPerPage: number;
    readonly ratePerEditor: number;
    readonly durationMs: number | null;
    readonly opsPerEditor: number | null;
  };
  readonly totals: {
    readonly submitted: number;
    readonly acked: number;
    readonly refused: number;
    readonly dropped: number;
    readonly reconnects: number;
    readonly operationsPerSecond: number;
  };
  readonly converged: boolean | null;
  readonly joinLatency: LatencySummary;
  readonly ackLatency: LatencySummary;
  /** Client-side arrival comparison (`max(0, peerApplyAt - authorAckAt)`), informative only. */
  readonly ackToRemoteApplyDelta: LatencySummary;
  readonly sendToRemoteLatency: LatencySummary;
  readonly headlessTimings: HeadlessTimings;
  readonly pages: readonly PageWorkloadReport[];
  readonly editors: readonly EditorReport[];
};

export type WorkloadResult = {
  readonly report: WorkloadReport;
  /** Full acknowledged operation records per page, for post-crash zero-loss verification. */
  readonly acknowledgedByPage: ReadonlyMap<string, readonly AckRecord[]>;
};

export interface EditorSchedule {
  /** Emits the next deterministic edit against the editor's isolated shadow state (invariant to remote relay order). */
  nextEdit(): Operation[];
  /** Withdraws refused operations from the shadow state while keeping its counter high-water mark monotonic. */
  withdraw(operations: readonly Operation[]): void;
}

const KEYSTROKE_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789 ';
const MIXED_WORDS = ['alpha', 'beta', 'delta', 'sync', 'block', 'note', 'edit', 'draft', 'check', 'merge'] as const;
const CODE_LANGUAGES = ['typescript', 'go', 'sql', 'bash'] as const;

function flattenBlocks(blocks: readonly ShownBlock[]): ShownBlock[] {
  const result: ShownBlock[] = [];
  const visit = (nodes: readonly ShownBlock[]) => {
    for (const node of nodes) {
      result.push(node);
      visit(node.children);
    }
  };
  visit(blocks);
  return result;
}

function deepestLastBlock(node: TreeNode): TreeNode {
  let current = node;
  while (current.children.length > 0) {
    current = current.children.at(-1)!;
  }
  return current;
}

function coalesceRanges(ids: readonly Id[]): IdRange[] {
  if (ids.length === 0) {
    return [];
  }
  const ranges: IdRange[] = [];
  let start = ids[0]!;
  let length = 1;
  for (let i = 1; i < ids.length; i++) {
    const cur = ids[i]!;
    if (cur.replica === start.replica && cur.counter === start.counter + length) {
      length++;
    } else {
      ranges.push({ replica: start.replica, counter: start.counter, length });
      start = cur;
      length = 1;
    }
  }
  ranges.push({ replica: start.replica, counter: start.counter, length });
  return ranges;
}

/** Canonical observable document state of a page for cross-replica convergence comparison. */
export function canonicalPageState(replica: Replica): string {
  const serialize = (blocks: readonly ShownBlock[]): unknown[] =>
    blocks.map((block) => ({
      content: block.content,
      text: block.text,
      children: serialize(block.children),
    }));
  return JSON.stringify(serialize(replica.blocks()));
}

function countShownBlocks(blocks: readonly ShownBlock[]): number {
  return blocks.reduce((sum, block) => sum + 1 + countShownBlocks(block.children), 0);
}

/**
 * Generates one deterministic, valid CRDT edit action (1 or 2 operations) against `replica`.
 * Never deletes or modifies page blocks, keeping the workspace's page hierarchy intact across repeated runs.
 */
export function generateEdit(
  replica: Replica,
  replicaId: ReplicaId,
  rng: SeededRng,
  mode: EditMode,
  startCounter = replica.counter + 1,
): Operation[] {
  let nextCounter = startCounter;
  const allocId = (span = 1): Id => {
    const id: Id = { replica: replicaId, counter: nextCounter };
    nextCounter += span;
    return id;
  };

  const shown = flattenBlocks(replica.blocks());
  const editable = shown.filter((block) => block.content.type !== 'pageBlock');

  const insertNewBlock = (): Operation[] => {
    const top = replica.outline();
    const { key } = insertionKeys(
      top.map((node) => node.place.key),
      top.length,
    );
    const after = top.length === 0 ? null : replica.textEnd(deepestLastBlock(top.at(-1)!).block);
    const blockId = allocId(1);
    const content: BlockContent = rng.pick([
      { type: 'text' },
      { type: 'bulletedList' },
      { type: 'numberedList' },
      { type: 'toDo', checked: false },
    ]);
    const text = buildSentence(rng, rng.int(4, 8));
    const textId = allocId(characterCount(text));
    return [
      {
        type: 'insertBlock',
        version: PROTOCOL_VERSION,
        id: blockId,
        at: replica.positionAfter(after),
        place: { parent: null, key },
        content,
      },
      {
        type: 'insertText',
        version: PROTOCOL_VERSION,
        id: textId,
        at: { parent: blockId, side: 'right' },
        text,
      },
    ];
  };

  if (editable.length === 0) {
    return insertNewBlock();
  }

  const insertTextInto = (block: ShownBlock, text: string): Operation[] => {
    const useEnd = mode === 'keystroke' || block.elements.length === 0 || rng.next() < 0.7;
    const after = useEnd ? (block.elements.at(-1)?.id ?? block.block) : block.elements[rng.int(0, block.elements.length)]!.id;
    const id = allocId(characterCount(text));
    return [
      {
        type: 'insertText',
        version: PROTOCOL_VERSION,
        id,
        at: replica.positionAfter(after),
        text,
      },
    ];
  };

  if (mode === 'keystroke') {
    const block = rng.pick(editable);
    const ch = KEYSTROKE_CHARS[rng.int(0, KEYSTROKE_CHARS.length)]!;
    return insertTextInto(block, ch);
  }

  const deletable = editable.filter((block) => block.elements.length >= 4);
  const styleable = editable.filter((block) => block.content.type !== 'code' && block.elements.length >= 6);

  const action = rng.weighted([
    { value: 'insertText' as const, weight: 60 },
    ...(deletable.length > 0 ? [{ value: 'deleteText' as const, weight: 15 }] : []),
    ...(styleable.length > 0 ? [{ value: 'setMark' as const, weight: 10 }] : []),
    { value: 'insertBlock' as const, weight: 10 },
    { value: 'updateBlock' as const, weight: 5 },
  ]);

  switch (action) {
    case 'insertText': {
      const block = rng.pick(editable);
      const text = rng.next() < 0.5 ? KEYSTROKE_CHARS[rng.int(0, KEYSTROKE_CHARS.length)]! : ` ${rng.pick(MIXED_WORDS)}`;
      return insertTextInto(block, text);
    }
    case 'deleteText': {
      const block = rng.pick(deletable);
      const count = rng.int(1, Math.min(4, block.elements.length - 1));
      const start = rng.int(0, block.elements.length - count);
      const ids = block.elements.slice(start, start + count).map((el) => el.id);
      return [
        {
          type: 'deleteText',
          version: PROTOCOL_VERSION,
          id: allocId(1),
          ranges: coalesceRanges(ids),
        },
      ];
    }
    case 'setMark': {
      const block = rng.pick(styleable);
      const start = rng.int(0, block.elements.length - 4);
      const end = rng.int(start + 1, Math.min(start + 5, block.elements.length - 1));
      const first = block.elements[start]!.id;
      const last = block.elements[end]!.id;
      if (!replica.precedes(first, last)) {
        return insertTextInto(block, ` ${rng.pick(MIXED_WORDS)}`);
      }
      const mark = rng.pick(['bold', 'italic', 'strikethrough', 'code'] as const);
      const anchors = replica.anchors(mark, first, last);
      return [
        {
          type: 'setMark',
          version: PROTOCOL_VERSION,
          id: allocId(1),
          mark,
          applied: rng.next() < 0.8,
          start: anchors.start,
          end: anchors.end,
        },
      ];
    }
    case 'insertBlock':
      return insertNewBlock();
    case 'updateBlock': {
      const block = rng.pick(editable);
      let nextContent: BlockContent;
      switch (block.content.type) {
        case 'toDo':
          nextContent = { type: 'toDo', checked: !block.content.checked };
          break;
        case 'heading':
          nextContent = { type: 'heading', level: block.content.level === 1 ? 2 : block.content.level === 2 ? 3 : 1 };
          break;
        case 'text':
          nextContent = { type: 'bulletedList' };
          break;
        case 'bulletedList':
          nextContent = { type: 'numberedList' };
          break;
        case 'numberedList':
          nextContent = { type: 'toDo', checked: false };
          break;
        case 'code':
          nextContent = { type: 'code', language: rng.pick(CODE_LANGUAGES) };
          break;
        default:
          return insertTextInto(block, ` ${rng.pick(MIXED_WORDS)}`);
      }
      return [
        {
          type: 'updateBlock',
          version: PROTOCOL_VERSION,
          id: allocId(1),
          block: block.block,
          content: nextContent,
        },
      ];
    }
  }
}

/**
 * Creates a deterministic edit schedule from `initialSnapshot` alone.
 * Each emitted operation references only elements from `initialSnapshot` or this editor's own earlier operations,
 * so the sequence of operations, anchors, and counters stays identical regardless of when remote relays arrive.
 */
export function createEditorSchedule(
  initialSnapshot: readonly Operation[],
  replicaId: ReplicaId,
  rng: SeededRng,
  mode: EditMode,
): EditorSchedule {
  const shadow = new Replica();
  for (const operation of initialSnapshot) {
    shadow.apply(operation);
  }
  return {
    nextEdit() {
      const operations = generateEdit(shadow, replicaId, rng, mode, shadow.counter + 1);
      for (const operation of operations) {
        shadow.apply(operation);
      }
      return operations;
    },
    withdraw(operations) {
      shadow.withdraw(operations);
    },
  };
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function maxGapMs(timestamps: readonly number[]): number | null {
  if (timestamps.length < 2) {
    return null;
  }
  const sorted = [...timestamps].sort((a, b) => a - b);
  let max = 0;
  for (let i = 1; i < sorted.length; i++) {
    const gap = sorted[i]! - sorted[i - 1]!;
    if (gap > max) {
      max = gap;
    }
  }
  return roundMs(max);
}

/** Runs `editorsPerPage` concurrent collaborators on each page in `options.pages` from `options.seed`. */
export async function runWorkload(options: WorkloadOptions): Promise<WorkloadResult> {
  if (options.pages.length === 0) {
    throw new RangeError('workload requires at least one page');
  }
  const normalizedPages: string[] = [];
  const seenPages = new Set<string>();
  for (const rawPage of options.pages) {
    const pageId = rawPage.trim().toLowerCase();
    if (!pageId) {
      throw new RangeError('target page id must not be empty');
    }
    if (seenPages.has(pageId)) {
      throw new RangeError(`duplicate target page: ${pageId}`);
    }
    seenPages.add(pageId);
    normalizedPages.push(pageId);
  }
  if (options.actors.length === 0) {
    throw new RangeError('workload requires at least one actor');
  }
  const editorsPerPage = options.editorsPerPage ?? 5;
  if (!Number.isInteger(editorsPerPage) || editorsPerPage < 1) {
    throw new RangeError(`editorsPerPage must be a positive integer, got ${editorsPerPage}`);
  }
  const ratePerEditor = options.ratePerEditor ?? 2;
  if (!Number.isFinite(ratePerEditor) || ratePerEditor < 0) {
    throw new RangeError(`ratePerEditor must be non-negative, got ${ratePerEditor}`);
  }
  const opsPerEditor = options.opsPerEditor ?? null;
  if (opsPerEditor !== null && (!Number.isInteger(opsPerEditor) || opsPerEditor < 1)) {
    throw new RangeError(`opsPerEditor must be a positive integer, got ${opsPerEditor}`);
  }
  const durationMs = options.durationMs ?? (opsPerEditor === null ? 15_000 : null);
  if (durationMs !== null && (!Number.isFinite(durationMs) || durationMs <= 0)) {
    throw new RangeError(`durationMs must be positive, got ${durationMs}`);
  }

  const seed = String(options.seed);
  const editMode: EditMode = options.editMode ?? 'mixed';
  const verifyConvergence = options.verifyConvergence ?? true;
  const sendMeasures = options.sendMeasures ?? false;
  const timing = options.timing ?? SESSION_TIMING;
  const inFlight = options.inFlight ?? IN_FLIGHT;
  const shards = options.shards ?? 2;
  const joinTimeoutMs = options.joinTimeoutMs ?? 30_000;
  const drainTimeoutMs = options.drainTimeoutMs ?? 30_000;

  const client = options.url !== undefined ? new GotionClient({ baseUrl: options.url, origin: options.origin }) : null;
  if (client === null && options.connect === undefined) {
    throw new Error('runWorkload requires either url or a custom connect function');
  }

  const rootRng = createRng(seed).fork('workload');
  const startedAtIso = new Date().toISOString();
  const startedAt = performance.now();

  type PageTracker = {
    readonly pageId: string;
    readonly shard: number;
    readonly ackedAtByOp: Map<string, number>;
    readonly sentAtByOp: Map<string, number>;
    readonly remoteApplies: { readonly opKey: string; readonly appliedAt: number }[];
    readonly editors: {
      readonly editorIndex: number;
      readonly actor: WorkloadActor;
      readonly collaborator: Collaborator;
      readonly scheduleRng: SeededRng;
      readonly delayRng: SeededRng;
      schedule: EditorSchedule;
      scheduleGeneration: number;
      submitted: number;
      ackOffset: number;
      refusedOffset: number;
      droppedOffset: number;
      reconnectOffset: number;
    }[];
  };

  const headlessByKind: Record<ClientMeasure, number[]> = {
    render: [],
    ack: [],
    remoteRender: [],
    interactive: [],
  };
  const pendingAckMeasuresByPage = new Map<string, { readonly actor: WorkloadActor; readonly list: { measure: 'ack'; seconds: number }[] }>();
  let measuring = false;

  const pageTrackers: PageTracker[] = [];
  const openedCollaborators: Collaborator[] = [];
  const allHandles: EditorHandle[] = [];
  let completed = false;

  try {
    // 1. Open all collaborator sessions; register each immediately so a sibling failure never leaks an open socket.
    const joinController = new AbortController();
    const joinSignal = options.signal ? AbortSignal.any([options.signal, joinController.signal]) : joinController.signal;
    let firstJoinError: unknown;

    for (let pagePos = 0; pagePos < normalizedPages.length; pagePos++) {
      const pageId = normalizedPages[pagePos]!;
      const shard = editingShard(pageId, shards);
      const tracker: PageTracker = {
        pageId,
        shard,
        ackedAtByOp: new Map(),
        sentAtByOp: new Map(),
        remoteApplies: [],
        editors: [],
      };
      pageTrackers.push(tracker);

      const joinResults = await Promise.allSettled(
        Array.from({ length: editorsPerPage }, async (_, editorIndex) => {
          const actor = options.actors[(pagePos * editorsPerPage + editorIndex) % options.actors.length]!;
          const editorRng = rootRng.fork(`page:${pageId}:editor:${editorIndex}`);
          const backoffRng = editorRng.fork('backoff');
          const delayRng = editorRng.fork('delay');
          const wsUrl = client !== null ? client.sessionUrl(pageId) : `ws://local/v1/pages/${pageId}/session`;
          let entryRef: PageTracker['editors'][number] | undefined;
          try {
            const collaborator = await openCollaborator({
              url: wsUrl,
              connect: (url) => (options.connect ? options.connect(actor, pageId, url) : client!.openWebSocket(actor.cookie, pageId, url)),
              timing,
              inFlight,
              random: () => backoffRng.next(),
              joinTimeoutMs,
              signal: joinSignal,
              onAck: (record) => {
                if (!measuring) {
                  return;
                }
                tracker.ackedAtByOp.set(record.idKey, record.ackedAt);
                tracker.sentAtByOp.set(record.idKey, record.sentAt);
              },
              onRelayed: (record) => {
                if (!measuring) {
                  return;
                }
                tracker.remoteApplies.push({ opKey: record.idKey, appliedAt: record.appliedAt });
              },
              onWithdraw: (withdrawn) => {
                if (entryRef !== undefined && entryRef.scheduleGeneration === entryRef.collaborator.snapshotGeneration) {
                  entryRef.schedule.withdraw(withdrawn);
                }
              },
              onMeasure: (measure, seconds) => {
                // `interactive` fires once on initial join before `measuring` starts; edit-time measures only count during the measured workload.
                if (measure !== 'interactive' && !measuring) {
                  return;
                }
                headlessByKind[measure].push(seconds * 1000);
                // Forward only `ack` from headless runs: `render`, `remoteRender` and `interactive` require browser paint.
                if (sendMeasures && client !== null && measure === 'ack') {
                  let bucket = pendingAckMeasuresByPage.get(pageId);
                  if (bucket === undefined) {
                    bucket = { actor, list: [] };
                    pendingAckMeasuresByPage.set(pageId, bucket);
                  }
                  bucket.list.push({ measure: 'ack', seconds });
                }
              },
            });
            openedCollaborators.push(collaborator);
            const schedule = createEditorSchedule(collaborator.latestSnapshot, collaborator.replicaId, editorRng, editMode);
            entryRef = {
              editorIndex,
              actor,
              collaborator,
              scheduleRng: editorRng,
              delayRng,
              schedule,
              scheduleGeneration: collaborator.snapshotGeneration,
              submitted: 0,
              ackOffset: 0,
              refusedOffset: 0,
              droppedOffset: 0,
              reconnectOffset: 0,
            };
            return entryRef;
          } catch (err) {
            if (firstJoinError === undefined) {
              firstJoinError = err;
            }
            joinController.abort(err);
            throw err;
          }
        }),
      );

      if (firstJoinError !== undefined) {
        throw firstJoinError;
      }

      for (const result of joinResults) {
        if (result.status === 'rejected') {
          throw result.reason;
        }
        const entry = result.value;
        tracker.editors.push(entry);
        allHandles.push({
          pageId,
          shard,
          editorIndex: entry.editorIndex,
          actor: entry.actor,
          collaborator: entry.collaborator,
        });
      }
    }

    if (options.onReady !== undefined) {
      const seqBeforeReady = new Map<string, Seq>(
        pageTrackers.map((tracker) => [tracker.pageId, Math.max(0, ...tracker.editors.map((e) => e.collaborator.seq))]),
      );
      await options.onReady(allHandles);
      // If onReady mutated any page, wait for every editor on that page to apply those edits and align its schedule baseline.
      for (const tracker of pageTrackers) {
        await Promise.all(tracker.editors.map((e) => e.collaborator.drain(drainTimeoutMs)));
        const before = seqBeforeReady.get(tracker.pageId) ?? 0;
        const after = Math.max(0, ...tracker.editors.map((e) => e.collaborator.seq));
        if (after <= before) {
          continue;
        }
        await Promise.all(tracker.editors.map((e) => e.collaborator.waitForSeq(after, drainTimeoutMs)));
        const readyOps = tracker.editors
          .flatMap((e) => e.collaborator.acked)
          .filter((record) => record.seq > before)
          .sort((a, b) => a.seq - b.seq)
          .map((record) => record.operation);
        for (const entry of tracker.editors) {
          const freshRng = rootRng.fork(`page:${tracker.pageId}:editor:${entry.editorIndex}`);
          entry.schedule = createEditorSchedule(
            [...entry.collaborator.latestSnapshot, ...readyOps],
            entry.collaborator.replicaId,
            freshRng,
            editMode,
          );
          entry.scheduleGeneration = entry.collaborator.snapshotGeneration;
        }
      }
    }

    // Ensure every collaborator is joined and caught up before snapshotting baseline offsets and starting measurement.
    for (const tracker of pageTrackers) {
      await Promise.all(tracker.editors.map((entry) => entry.collaborator.waitForJoined(joinTimeoutMs, options.signal)));
    }

    // Snapshot baseline offsets after setup so onReady edits never enter workload totals or latency samples.
    for (const tracker of pageTrackers) {
      for (const entry of tracker.editors) {
        entry.ackOffset = entry.collaborator.acked.length;
        entry.refusedOffset = entry.collaborator.refusedCount;
        entry.droppedOffset = entry.collaborator.droppedCount;
        entry.reconnectOffset = entry.collaborator.reconnects;
      }
    }
    measuring = true;

    // 2. Run all collaborator edit loops concurrently until opsPerEditor, durationMs or AbortSignal triggers.
    const loopEndAt = durationMs !== null ? performance.now() + durationMs : Infinity;
    const meanIntervalMs = ratePerEditor > 0 ? 1000 / ratePerEditor : 0;

    const loopAbort = new AbortController();
    const loopSignal = options.signal ? AbortSignal.any([options.signal, loopAbort.signal]) : loopAbort.signal;

    const runEditorLoop = async (pageId: string, entry: PageTracker['editors'][number]): Promise<void> => {
      let actionsDone = 0;
      let lastSettled = entry.collaborator.acked.length + entry.collaborator.refusedCount + entry.collaborator.droppedCount;
      let lastProgressAt = performance.now();
      const checkStall = (reason: string) => {
        const settled = entry.collaborator.acked.length + entry.collaborator.refusedCount + entry.collaborator.droppedCount;
        if (settled !== lastSettled) {
          lastSettled = settled;
          lastProgressAt = performance.now();
          return;
        }
        if (performance.now() - lastProgressAt >= drainTimeoutMs) {
          throw new Error(
            `editor ${entry.editorIndex} on page ${pageId} stalled without write progress for ${drainTimeoutMs} ms (${reason}, status=${entry.collaborator.status}, pending=${entry.collaborator.pendingCount})`,
          );
        }
      };

      for (;;) {
        if (loopSignal.aborted) {
          return;
        }
        if (opsPerEditor !== null && actionsDone >= opsPerEditor) {
          return;
        }
        if (performance.now() >= loopEndAt) {
          return;
        }
        const status = entry.collaborator.status;
        if (status === 'ended') {
          return;
        }
        if (status !== 'joined' || !entry.collaborator.caughtUp) {
          checkStall('waiting to rejoin');
          // Read-only while reconnecting or catching up on missed relays: pause edit generation until caught up.
          await sleep(Math.min(50, Math.max(1, loopEndAt - performance.now())), undefined, { signal: loopSignal }).catch(() => {});
          continue;
        }
        if (entry.collaborator.pendingCount >= inFlight) {
          checkStall('in-flight window full');
          await sleep(5, undefined, { signal: loopSignal }).catch(() => {});
          continue;
        }
        if (entry.scheduleGeneration !== entry.collaborator.snapshotGeneration) {
          // Non-resumed rejoin replaced the Replica with a fresh snapshot and new replica id: rebuild the shadow schedule.
          const freshRng = entry.scheduleRng.fork(`rejoin:${entry.collaborator.snapshotGeneration}`);
          entry.schedule = createEditorSchedule(entry.collaborator.latestSnapshot, entry.collaborator.replicaId, freshRng, editMode);
          entry.scheduleGeneration = entry.collaborator.snapshotGeneration;
        }

        const operations = entry.schedule.nextEdit();
        entry.collaborator.submit(operations, { typedAt: performance.now() });
        entry.submitted += operations.length;
        actionsDone++;
        lastSettled = entry.collaborator.acked.length + entry.collaborator.refusedCount + entry.collaborator.droppedCount;
        lastProgressAt = performance.now();

        if (opsPerEditor !== null && actionsDone >= opsPerEditor) {
          return;
        }
        if (meanIntervalMs > 0) {
          const waitMs = meanIntervalMs * (0.5 + entry.delayRng.next());
          const remainingMs = loopEndAt - performance.now();
          if (remainingMs <= 0) {
            return;
          }
          try {
            await sleep(Math.min(waitMs, remainingMs), undefined, { signal: loopSignal });
          } catch {
            return;
          }
        } else {
          await sleep(0);
        }
      }
    };

    const loopResults = await Promise.allSettled(
      pageTrackers.flatMap((tracker) =>
        tracker.editors.map(async (entry) => {
          try {
            await runEditorLoop(tracker.pageId, entry);
          } catch (err) {
            loopAbort.abort(err);
            throw err;
          }
        }),
      ),
    );
    const loopFailure = loopResults.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (loopFailure !== undefined) {
      throw loopFailure.reason;
    }

    // 3. Wait for rejoin catch-up, drain all submitted operations, and verify cross-replica convergence per page.
    const pageReports: PageWorkloadReport[] = [];
    const editorReports: EditorReport[] = [];
    const acknowledgedByPage = new Map<string, readonly AckRecord[]>();
    const allJoinSamples: number[] = [];
    const allAckSamples: number[] = [];
    const allAckToRemoteSamples: number[] = [];
    const allSendToRemoteSamples: number[] = [];

    for (const tracker of pageTrackers) {
      await Promise.all(
        tracker.editors.map(async (entry) => {
          await entry.collaborator.waitForJoined(drainTimeoutMs);
          await entry.collaborator.drain(drainTimeoutMs);
        }),
      );
      const maxSeq = Math.max(...tracker.editors.map((entry) => entry.collaborator.seq));
      if (verifyConvergence) {
        await Promise.all(tracker.editors.map((entry) => entry.collaborator.waitForSeq(maxSeq, drainTimeoutMs)));
      }

      const pageJoinSamples: number[] = [];
      const pageAckSamples: number[] = [];
      const pageAckTimes: number[] = [];
      const pageAckRecords: AckRecord[] = [];
      let pageSubmitted = 0;
      let pageAcked = 0;
      let pageRefused = 0;
      let pageDropped = 0;
      let pageReconnects = 0;

      for (const entry of tracker.editors) {
        const measuredAcked = entry.collaborator.acked.slice(entry.ackOffset);
        const measuredRefused = entry.collaborator.refusedCount - entry.refusedOffset;
        const measuredDropped = entry.collaborator.droppedCount - entry.droppedOffset;
        const measuredReconnects = entry.collaborator.reconnects - entry.reconnectOffset;
        const ackSamples = measuredAcked.map((r) => r.latencyMs);
        const ackTimes = measuredAcked.map((r) => r.ackedAt);
        pageJoinSamples.push(entry.collaborator.joinMs);
        allJoinSamples.push(entry.collaborator.joinMs);
        pageAckSamples.push(...ackSamples);
        allAckSamples.push(...ackSamples);
        pageAckTimes.push(...ackTimes);
        pageAckRecords.push(...measuredAcked);
        pageSubmitted += entry.submitted;
        pageAcked += measuredAcked.length;
        pageRefused += measuredRefused;
        pageDropped += measuredDropped;
        pageReconnects += measuredReconnects;

        editorReports.push({
          pageId: tracker.pageId,
          shard: tracker.shard,
          editorIndex: entry.editorIndex,
          replicaId: entry.collaborator.replicaId,
          submitted: entry.submitted,
          acked: measuredAcked.length,
          refused: measuredRefused,
          dropped: measuredDropped,
          reconnects: measuredReconnects,
          joinMs: roundMs(entry.collaborator.joinMs),
          maxAckGapMs: maxGapMs(ackTimes),
          ackLatency: summarizeLatencies(ackSamples),
          lifecycle: [...entry.collaborator.lifecycle],
        });
      }
      acknowledgedByPage.set(tracker.pageId, pageAckRecords);

      const pageAckToRemoteSamples: number[] = [];
      const pageSendToRemoteSamples: number[] = [];
      for (const relay of tracker.remoteApplies) {
        const ackedAt = tracker.ackedAtByOp.get(relay.opKey);
        if (ackedAt !== undefined) {
          const delta = Math.max(0, relay.appliedAt - ackedAt);
          pageAckToRemoteSamples.push(delta);
          allAckToRemoteSamples.push(delta);
        }
        const sentAt = tracker.sentAtByOp.get(relay.opKey);
        if (sentAt !== undefined) {
          const e2e = Math.max(0, relay.appliedAt - sentAt);
          pageSendToRemoteSamples.push(e2e);
          allSendToRemoteSamples.push(e2e);
        }
      }

      let pageConverged: boolean | null = null;
      if (verifyConvergence) {
        const states = tracker.editors.map((entry) => canonicalPageState(entry.collaborator.replica));
        pageConverged = states.every((state) => state === states[0]);
      }

      const finalBlocks = countShownBlocks(tracker.editors[0]!.collaborator.replica.blocks());
      const finalSeq = Math.max(...tracker.editors.map((entry) => entry.collaborator.seq));

      pageReports.push({
        pageId: tracker.pageId,
        shard: tracker.shard,
        editors: tracker.editors.length,
        submitted: pageSubmitted,
        acked: pageAcked,
        refused: pageRefused,
        dropped: pageDropped,
        reconnects: pageReconnects,
        converged: pageConverged,
        finalBlocks,
        finalSeq,
        maxAckGapMs: maxGapMs(pageAckTimes),
        joinLatency: summarizeLatencies(pageJoinSamples),
        ackLatency: summarizeLatencies(pageAckSamples),
        ackToRemoteApplyDelta: summarizeLatencies(pageAckToRemoteSamples),
        sendToRemoteLatency: summarizeLatencies(pageSendToRemoteSamples),
      });
    }

    if (sendMeasures && client !== null) {
      await Promise.all(
        [...pendingAckMeasuresByPage.entries()].map(([pageId, { actor, list }]) =>
          list.length > 0 ? client.sendMeasures(actor.cookie, pageId, list) : Promise.resolve(),
        ),
      );
    }

    const elapsedMs = Math.round(performance.now() - startedAt);
    const totalSubmitted = pageReports.reduce((sum, p) => sum + p.submitted, 0);
    const totalAcked = pageReports.reduce((sum, p) => sum + p.acked, 0);
    const totalRefused = pageReports.reduce((sum, p) => sum + p.refused, 0);
    const totalDropped = pageReports.reduce((sum, p) => sum + p.dropped, 0);
    const totalReconnects = pageReports.reduce((sum, p) => sum + p.reconnects, 0);
    const converged = verifyConvergence ? pageReports.every((p) => p.converged === true) : null;

    const report: WorkloadReport = {
      seed,
      editMode,
      startedAt: startedAtIso,
      elapsedMs,
      config: {
        pages: normalizedPages.length,
        editorsPerPage,
        ratePerEditor,
        durationMs,
        opsPerEditor,
      },
      totals: {
        submitted: totalSubmitted,
        acked: totalAcked,
        refused: totalRefused,
        dropped: totalDropped,
        reconnects: totalReconnects,
        operationsPerSecond: elapsedMs > 0 ? Math.round((totalAcked / (elapsedMs / 1000)) * 10) / 10 : 0,
      },
      converged,
      joinLatency: summarizeLatencies(allJoinSamples),
      ackLatency: summarizeLatencies(allAckSamples),
      ackToRemoteApplyDelta: summarizeLatencies(allAckToRemoteSamples),
      sendToRemoteLatency: summarizeLatencies(allSendToRemoteSamples),
      headlessTimings: {
        localApply: summarizeLatencies(headlessByKind.render),
        ack: summarizeLatencies(headlessByKind.ack),
        remoteApplyWithRtt: summarizeLatencies(headlessByKind.remoteRender),
        joinReady: summarizeLatencies(headlessByKind.interactive),
      },
      pages: pageReports,
      editors: editorReports,
    };

    completed = true;
    return { report, acknowledgedByPage };
  } finally {
    await Promise.allSettled(openedCollaborators.map((collaborator) => (completed ? collaborator.leave() : collaborator.abort())));
  }
}
