import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { UUID } from './http.ts';
import { DATE_TIME } from './kafka.ts';

// For the contract tests: each consumer keeps the examples of what it reads in the api/contracts/<consumer>/ folder of its provider, an event as it reads it or a query with the answer it expects.

const services = new URL('../../../', import.meta.url);

export type QueryExample = { request: { method: string; path: string }; response: { status: number; body?: unknown } };
export type EventExample = { eventId: string; type: string; version: number; aggregateId: string; occurredAt: string; data: Record<string, unknown> };
export type Example = { name: string; event?: EventExample; query?: QueryExample };

// The examples in the files that match pattern under services/, such as 'account/api/contracts/editing/*.json'; none fails the test, so a folder moved or misspelt does not pass with nothing to check.
export function examples(pattern: string): Example[] {
  const files = globSync(pattern, { cwd: fileURLToPath(services) }).sort();
  assert.ok(files.length > 0, `no example in ${pattern}`);
  return files.map((name) => {
    const value = JSON.parse(readFileSync(new URL(name, services), 'utf8'));
    return 'request' in value ? { name, query: value } : { name, event: value };
  });
}

// Where got does not contain want: an object holds every field of the example and may hold others, an array as many items as the example, each containing the item at its place, and any other value equals the one of the example, except that an identity or a time stands for any UUID or any date-time, since the provider draws them.
export function mismatches(want: unknown, got: unknown, path = ''): string[] {
  if (Array.isArray(want)) {
    if (!Array.isArray(got) || got.length !== want.length) return [`${path}: ${JSON.stringify(got)}, want ${want.length} items`];
    return want.flatMap((w, i) => mismatches(w, got[i], `${path}/${i}`));
  }
  if (typeof want === 'object' && want !== null) {
    if (typeof got !== 'object' || got === null || Array.isArray(got)) return [`${path}: ${JSON.stringify(got)}, want an object`];
    return Object.entries(want)
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([k, w]) => (k in got ? mismatches(w, (got as Record<string, unknown>)[k], `${path}/${k}`) : [`${path}/${k}: missing`]));
  }
  const kind = (s: unknown) => (typeof s !== 'string' ? undefined : UUID.test(s) ? 'uuid' : DATE_TIME.test(s) ? 'date-time' : undefined);
  if (kind(want) && kind(want) === kind(got)) return [];
  return want === got ? [] : [`${path}: ${JSON.stringify(got)}, want ${JSON.stringify(want)}`];
}

const ajv = new Ajv({ allErrors: true, formats: { uuid: UUID, 'date-time': DATE_TIME } });
const schema = (file: URL) => ajv.compile(JSON.parse(readFileSync(file, 'utf8')));
const envelope = schema(new URL('../api/envelope.schema.json', services));

// What makes an envelope of an event of Editing invalid: its envelope against api/envelope.schema.json at the root of the repository, its body against the schema of its type and version in api/events/.
export function invalid(event: EventExample): string[] {
  const body = schema(new URL(`editing/api/events/${event.type.replace(/(?<!^)[A-Z]/g, (c) => `-${c}`).toLowerCase()}.v${event.version}.json`, services));
  return [...(envelope(event) ? [] : (envelope.errors ?? [])), ...(body(event.data) ? [] : (body.errors ?? []))].map((e) => `${e.instancePath} ${e.message}`);
}
