#!/usr/bin/env node
// CLI for seeding the reference workspace and running repeatable WebSocket collaborative workloads.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { GotionClient } from './http.ts';
import { planDataset, REFERENCE_DATASET } from './plan.ts';
import { seedDataset, type DatasetManifest, type SeedProgress } from './seeder.ts';
import { runWorkload, type EditMode, type WorkloadActor, type WorkloadReport } from './workload.ts';

const USAGE = `Usage: node tests/load/cli.ts <command> [options]

Commands:
  plan    Print the deterministic dataset plan for a seed without contacting a server
  seed    Populate a clean deployment with the reference workspace and emit its manifest JSON
  load    Run repeatable WebSocket collaborators against a seeded deployment
  run     Populate a clean deployment and run the collaborative workload in one command

Common options:
  --url <url>                 Gateway base URL (default: $GOTION_URL or http://localhost:8080)
  --seed <value>              Deterministic seed (default: 1)
  --out <file>                Write JSON output to <file> instead of stdout
  --quiet                     Suppress progress output on stderr
  -h, --help                  Show this help message

Dataset options (plan, seed, run):
  --members <n>               Workspace members (default: ${REFERENCE_DATASET.members})
  --pages <n>                 Total pages including root (default: ${REFERENCE_DATASET.pages})
  --blocks <n>                Total blocks across all pages (default: ${REFERENCE_DATASET.blocks})
  --hot-pages <n>             Designated benchmark pages (default: ${REFERENCE_DATASET.hotPages}, clamped for smaller datasets)
  --hot-page-blocks <n>       Blocks per hot page (default: ${REFERENCE_DATASET.hotPageBlocks}, clamped for smaller datasets)
  --max-fanout <n>            Maximum sub-pages per parent page (default: ${REFERENCE_DATASET.maxFanout})
  --shards <n>                Editing instances for hot-page shard balancing; match deployment (1 for Compose, 2 for Kubernetes; default: ${REFERENCE_DATASET.shards})
  --concurrency <n>           Concurrent page sessions while seeding (default: 8)
  --auth-concurrency <n>      Concurrent register/sign-in calls (default: 2)
  --invite-concurrency <n>    Concurrent invite/accept pairs (default: 4)
  --manifest-out <file>       Save dataset manifest to <file> during 'run'

Workload options (load, run):
  --manifest <file>           Dataset manifest produced by 'seed' (required for 'load', including when --page-ids selects targets)
  --editors <n>               Concurrent editors per target page (default: 5)
  --page-count <n>            Number of hot pages to target from the manifest (default: 1)
  --page-ids <id1,id2,...>    Explicit target page UUIDs (overrides --page-count)
  --shard <n>                 Filter manifest hot pages to a specific Editing shard ordinal
  --rate <n>                  Target edit actions/s per editor, 0 for unthrottled (default: 2)
  --duration <seconds>        Wall-clock workload duration in seconds (default: 15 when --ops is unset)
  --ops <n>                   Exact edit actions per editor (overrides default duration)
  --edit-mode <mode>          'mixed' or 'keystroke' (default: mixed)
  --send-measures             Forward headless server 'ack' measures to Editing /v1/pages/{pageId}/measures (excludes browser paint metrics)
  --no-verify-convergence     Skip post-run cross-replica convergence check
`;

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

function intOption(name: string, raw: string | undefined, min: number): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new CliUsageError(`--${name} must be an integer >= ${min}, got ${raw}`);
  }
  return value;
}

function numberOption(name: string, raw: string | undefined, min: number): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) {
    throw new CliUsageError(`--${name} must be a number >= ${min}, got ${raw}`);
  }
  return value;
}

async function writeJsonOutput(path: string | undefined, payload: unknown, stdout: NodeJS.WritableStream): Promise<void> {
  const json = `${JSON.stringify(payload, null, 2)}\n`;
  if (path !== undefined) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, json, 'utf8');
    return;
  }
  await new Promise<void>((resolve, reject) => {
    stdout.write(json, (err) => (err ? reject(err) : resolve()));
  });
}

function makeProgressLogger(stderr: NodeJS.WritableStream, quiet: boolean): (progress: SeedProgress) => void {
  if (quiet) {
    return () => {};
  }
  let lastLoggedAt = 0;
  let lastPhase = '';
  return (progress) => {
    const now = performance.now();
    const finished = progress.done === progress.total;
    if (!finished && progress.phase === lastPhase && now - lastLoggedAt < 1_000) {
      return;
    }
    lastLoggedAt = now;
    lastPhase = progress.phase;
    const secs = (progress.elapsedMs / 1000).toFixed(1);
    const extra =
      progress.phase === 'pages' ? ` (${progress.blocksDone}/${progress.blocksTotal} blocks)` : '';
    stderr.write(`[seed ${secs}s] ${progress.phase}: ${progress.done}/${progress.total}${extra}\n`);
  };
}

async function signInWritableActors(
  url: string,
  manifest: DatasetManifest,
  needed: number,
  authConcurrency: number,
  existingCookies?: Map<string, string>,
): Promise<WorkloadActor[]> {
  const writable = manifest.members.filter((m) => m.role === 'Admin' || m.role === 'Editor');
  if (writable.length === 0) {
    throw new Error('manifest contains no Admin or Editor members');
  }
  const selected = writable.slice(0, Math.min(needed, writable.length));
  const client = new GotionClient({ baseUrl: url });
  const actors: WorkloadActor[] = new Array(selected.length);
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= selected.length) {
        return;
      }
      const member = selected[i]!;
      let cookie = existingCookies?.get(member.email);
      if (cookie === undefined) {
        ({ cookie } = await client.signIn(member.email, member.password));
      }
      actors[i] = { index: member.index, userId: member.userId, email: member.email, cookie };
    }
  };
  await Promise.all(Array.from({ length: Math.min(authConcurrency, selected.length) }, () => worker()));
  return actors;
}

function workloadCompleted(report: WorkloadReport, verifyConvergence: boolean): boolean {
  if (report.totals.acked === 0 || report.totals.refused > 0 || report.totals.dropped > 0) {
    return false;
  }
  if (report.config.opsPerEditor !== null) {
    const minOps = report.config.pages * report.config.editorsPerPage * report.config.opsPerEditor;
    if (report.totals.acked < minOps || report.totals.acked !== report.totals.submitted) {
      return false;
    }
  }
  if (verifyConvergence && report.converged !== true) {
    return false;
  }
  return true;
}

function pickTargetPages(
  manifest: DatasetManifest,
  explicitPageIds: string | undefined,
  pageCount: number,
  shardFilter: number | undefined,
): string[] {
  if (explicitPageIds !== undefined) {
    const ids = explicitPageIds
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0) {
      throw new CliUsageError('--page-ids must list at least one UUID');
    }
    return ids;
  }
  let candidates = manifest.hotPages.length > 0 ? manifest.hotPages : manifest.pages;
  if (shardFilter !== undefined) {
    candidates = candidates.filter((p) => p.shard === shardFilter);
    if (candidates.length === 0) {
      candidates = manifest.pages.filter((p) => p.shard === shardFilter);
    }
  }
  if (candidates.length < pageCount) {
    throw new CliUsageError(`requested ${pageCount} target page(s), but manifest only has ${candidates.length} matching candidate(s)`);
  }
  return candidates.slice(0, pageCount).map((p) => p.pageId);
}

/** Runs the CLI with `argv` (without node/script prefix) and returns the exit code. */
export async function runCli(
  argv: readonly string[],
  io: { readonly stdout: NodeJS.WritableStream; readonly stderr: NodeJS.WritableStream } = {
    stdout: process.stdout,
    stderr: process.stderr,
  },
): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h', default: false },
        quiet: { type: 'boolean', default: false },
        url: { type: 'string' },
        seed: { type: 'string', default: '1' },
        out: { type: 'string' },
        members: { type: 'string' },
        pages: { type: 'string' },
        blocks: { type: 'string' },
        'hot-pages': { type: 'string' },
        'hot-page-blocks': { type: 'string' },
        'max-fanout': { type: 'string' },
        shards: { type: 'string' },
        concurrency: { type: 'string' },
        'auth-concurrency': { type: 'string' },
        'invite-concurrency': { type: 'string' },
        'manifest-out': { type: 'string' },
        manifest: { type: 'string' },
        editors: { type: 'string' },
        'page-count': { type: 'string' },
        'page-ids': { type: 'string' },
        shard: { type: 'string' },
        rate: { type: 'string' },
        duration: { type: 'string' },
        ops: { type: 'string' },
        'edit-mode': { type: 'string', default: 'mixed' },
        'send-measures': { type: 'boolean', default: false },
        'no-verify-convergence': { type: 'boolean', default: false },
      },
    });
  } catch (err) {
    io.stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }

  const values = parsed.values as Record<string, string | boolean | undefined>;
  const command = parsed.positionals[0];
  if (values['help'] || command === undefined) {
    io.stdout.write(USAGE);
    return command === undefined && !values['help'] ? 2 : 0;
  }

  try {
    const seed = String(values['seed'] ?? '1');
    const outPath = values['out'] as string | undefined;
    const quiet = Boolean(values['quiet']);
    const url = (values['url'] as string | undefined) ?? process.env['GOTION_URL'] ?? 'http://localhost:8080';
    const authConcurrency = intOption('auth-concurrency', values['auth-concurrency'] as string | undefined, 1) ?? 2;

    const buildPlan = () =>
      planDataset({
        seed,
        members: intOption('members', values['members'] as string | undefined, 1),
        pages: intOption('pages', values['pages'] as string | undefined, 1),
        blocks: intOption('blocks', values['blocks'] as string | undefined, 0),
        hotPages: intOption('hot-pages', values['hot-pages'] as string | undefined, 0),
        hotPageBlocks: intOption('hot-page-blocks', values['hot-page-blocks'] as string | undefined, 0),
        maxFanout: intOption('max-fanout', values['max-fanout'] as string | undefined, 1),
        shards: intOption('shards', values['shards'] as string | undefined, 1),
      });

    if (command === 'plan') {
      const plan = buildPlan();
      const summary = {
        seed: plan.seed,
        workspaceName: plan.workspaceName,
        counts: plan.counts,
        roles: {
          Admin: plan.members.filter((m) => m.role === 'Admin').length,
          Editor: plan.members.filter((m) => m.role === 'Editor').length,
          Viewer: plan.members.filter((m) => m.role === 'Viewer').length,
        },
        levels: plan.levels.map((level, depth) => ({ depth, pages: level.length })),
        hotPages: plan.hotPageIndices.map((idx) => {
          const p = plan.pages[idx]!;
          return { index: p.index, pageId: p.pageId, blocks: p.totalBlocks, shard: p.shard, title: p.title };
        }),
      };
      await writeJsonOutput(outPath, summary, io.stdout);
      return 0;
    }

    if (command === 'seed') {
      const plan = buildPlan();
      const { manifest } = await seedDataset({
        url,
        plan,
        concurrency: intOption('concurrency', values['concurrency'] as string | undefined, 1) ?? 8,
        authConcurrency,
        inviteConcurrency: intOption('invite-concurrency', values['invite-concurrency'] as string | undefined, 1) ?? 4,
        onProgress: makeProgressLogger(io.stderr, quiet),
      });
      await writeJsonOutput(outPath, manifest, io.stdout);
      return 0;
    }

    const parseWorkloadFlags = () => {
      const editModeRaw = String(values['edit-mode'] ?? 'mixed');
      if (editModeRaw !== 'mixed' && editModeRaw !== 'keystroke') {
        throw new CliUsageError(`--edit-mode must be 'mixed' or 'keystroke', got ${editModeRaw}`);
      }
      const editors = intOption('editors', values['editors'] as string | undefined, 1) ?? 5;
      const pageCount = intOption('page-count', values['page-count'] as string | undefined, 1) ?? 1;
      const shardFilter = intOption('shard', values['shard'] as string | undefined, 0);
      const rate = numberOption('rate', values['rate'] as string | undefined, 0) ?? 2;
      const durationSec = numberOption('duration', values['duration'] as string | undefined, 0.1);
      const ops = intOption('ops', values['ops'] as string | undefined, 1);
      return {
        editMode: editModeRaw as EditMode,
        editors,
        pageCount,
        shardFilter,
        rate,
        durationMs: durationSec !== undefined ? Math.round(durationSec * 1000) : undefined,
        opsPerEditor: ops,
        sendMeasures: Boolean(values['send-measures']),
        verifyConvergence: !values['no-verify-convergence'],
        explicitPageIds: values['page-ids'] as string | undefined,
      };
    };

    if (command === 'load') {
      const manifestPath = values['manifest'] as string | undefined;
      if (manifestPath === undefined) {
        throw new CliUsageError("'load' requires --manifest <file> produced by 'seed'");
      }
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as DatasetManifest;
      const targetUrl = (values['url'] as string | undefined) ?? process.env['GOTION_URL'] ?? manifest.url;
      const flags = parseWorkloadFlags();
      const targetPages = pickTargetPages(manifest, flags.explicitPageIds, flags.pageCount, flags.shardFilter);
      const actors = await signInWritableActors(targetUrl, manifest, targetPages.length * flags.editors, authConcurrency);
      const { report } = await runWorkload({
        url: targetUrl,
        pages: targetPages,
        actors,
        editorsPerPage: flags.editors,
        seed,
        ratePerEditor: flags.rate,
        durationMs: flags.durationMs,
        opsPerEditor: flags.opsPerEditor,
        editMode: flags.editMode,
        sendMeasures: flags.sendMeasures,
        verifyConvergence: flags.verifyConvergence,
        shards: manifest.counts.shards,
      });
      await writeJsonOutput(outPath, report, io.stdout);
      return workloadCompleted(report, flags.verifyConvergence) ? 0 : 1;
    }

    if (command === 'run') {
      const plan = buildPlan();
      const flags = parseWorkloadFlags();
      const { manifest, cookies } = await seedDataset({
        url,
        plan,
        concurrency: intOption('concurrency', values['concurrency'] as string | undefined, 1) ?? 8,
        authConcurrency,
        inviteConcurrency: intOption('invite-concurrency', values['invite-concurrency'] as string | undefined, 1) ?? 4,
        onProgress: makeProgressLogger(io.stderr, quiet),
      });
      const manifestOut = values['manifest-out'] as string | undefined;
      if (manifestOut !== undefined) {
        await writeJsonOutput(manifestOut, manifest, io.stdout);
      }
      const targetPages = pickTargetPages(manifest, flags.explicitPageIds, flags.pageCount, flags.shardFilter);
      const actors = await signInWritableActors(url, manifest, targetPages.length * flags.editors, authConcurrency, cookies);
      const { report } = await runWorkload({
        url,
        pages: targetPages,
        actors,
        editorsPerPage: flags.editors,
        seed,
        ratePerEditor: flags.rate,
        durationMs: flags.durationMs,
        opsPerEditor: flags.opsPerEditor,
        editMode: flags.editMode,
        sendMeasures: flags.sendMeasures,
        verifyConvergence: flags.verifyConvergence,
        shards: manifest.counts.shards,
      });
      await writeJsonOutput(outPath, { dataset: { workspace: manifest.workspace, counts: manifest.counts, elapsedMs: manifest.elapsedMs, hotPages: manifest.hotPages }, workload: report }, io.stdout);
      return workloadCompleted(report, flags.verifyConvergence) ? 0 : 1;
    }

    throw new CliUsageError(`unknown command: ${command}`);
  } catch (err) {
    if (err instanceof CliUsageError || err instanceof RangeError) {
      io.stderr.write(`error: ${err.message}\n`);
      return 2;
    }
    io.stderr.write(`error: ${(err as Error).message}\n`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2));
}
