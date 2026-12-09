// Latency summary statistics for load and benchmark runs.

export type LatencySummary = {
  readonly count: number;
  readonly minMs: number | null;
  readonly meanMs: number | null;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly p99Ms: number | null;
  readonly maxMs: number | null;
};

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Nearest-rank percentile on an already sorted non-empty array of numbers, with `p` in (0, 1]. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    throw new RangeError('cannot compute percentile of an empty array');
  }
  if (!(p > 0 && p <= 1)) {
    throw new RangeError(`percentile must be in (0, 1], got ${p}`);
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index]!;
}

/** Summarizes a list of millisecond latency samples into min, mean, p50, p95, p99 and max. */
export function summarizeLatencies(samplesMs: readonly number[]): LatencySummary {
  if (samplesMs.length === 0) {
    return { count: 0, minMs: null, meanMs: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  let sum = 0;
  for (const sample of sorted) {
    sum += sample;
  }
  return {
    count: sorted.length,
    minMs: roundMs(sorted[0]!),
    meanMs: roundMs(sum / sorted.length),
    p50Ms: roundMs(percentile(sorted, 0.5)),
    p95Ms: roundMs(percentile(sorted, 0.95)),
    p99Ms: roundMs(percentile(sorted, 0.99)),
    maxMs: roundMs(sorted.at(-1)!),
  };
}
