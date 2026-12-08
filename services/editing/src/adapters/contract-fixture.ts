import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import formats from 'ajv-formats';
import { UUID } from './http.ts';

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

const rfc3339 = new Ajv();
formats.default(rfc3339, ['date-time']);
const isDateTime = rfc3339.compile<string>({ type: 'string', format: 'date-time' });
// The identities and the times as the Go services read them: a UUID in its canonical form, a date-time of RFC 3339 with a T between the date and the time and an upper-case Z.
const GO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const isUUID = (s: unknown): s is string => typeof s === 'string' && UUID.test(s);
const isTime = (s: unknown): s is string => isDateTime(s) && GO_TIME.test(s);
const ajv = new Ajv({ allErrors: true, formats: { uuid: UUID, 'date-time': isTime } });

// The identities that the scenarios of the providers seed and the examples share, Alice, Bob, Carol, Research, Archive and a page: they match only themselves.
const SEEDED = [
  '0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10',
  '5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81',
  '8e9f0a1b-2c3d-4e5f-9a6b-7c8d9e0f1a2b',
  '7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
  '1f2e3d4c-5b6a-4789-8a0b-c1d2e3f4a5b6',
  '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
];

// Where got does not contain want: an object holds every field of the example and may hold others, an array as many items as the example, each containing the item at its place,
// and any other value equals the one of the example, except for the values the provider draws: a time stands for any date-time, and an identity other than the seeded ones for any UUID,
// the same wherever the example repeats it and another for each other identity of the example.
export function mismatches(want: unknown, got: unknown): string[] {
  const to = new Map(SEEDED.map((id) => [id, id]));
  const from = new Map(to);
  const walk = (want: unknown, got: unknown, path: string): string[] => {
    if (Array.isArray(want)) {
      if (!Array.isArray(got) || got.length !== want.length) return [`${path}: ${JSON.stringify(got)}, want ${want.length} items`];
      return want.flatMap((w, i) => walk(w, got[i], `${path}/${i}`));
    }
    if (typeof want === 'object' && want !== null) {
      if (typeof got !== 'object' || got === null || Array.isArray(got)) return [`${path}: ${JSON.stringify(got)}, want an object`];
      return Object.keys(want)
        .sort()
        .flatMap((k) => (k in got ? walk((want as Record<string, unknown>)[k], (got as Record<string, unknown>)[k], `${path}/${k}`) : [`${path}/${k}: missing`]));
    }
    if (isUUID(want) && isUUID(got)) {
      const [w, g] = [want.toLowerCase(), got.toLowerCase()];
      const bound = to.get(w);
      if (bound !== undefined) return bound === g ? [] : [`${path}: ${JSON.stringify(got)}, want ${JSON.stringify(bound)}`];
      if (from.has(g)) return [`${path}: ${JSON.stringify(got)}, which the example has as another identity`];
      to.set(w, g);
      from.set(g, w);
      return [];
    }
    if (isTime(want) && isTime(got)) return [];
    return want === got ? [] : [`${path}: ${JSON.stringify(got)}, want ${JSON.stringify(want)}`];
  };
  return walk(want, got, '');
}

const schema = (file: URL) => ajv.compile(JSON.parse(readFileSync(file, 'utf8')));
const envelope = schema(new URL('../api/envelope.schema.json', services));

// What makes an envelope of an event of Editing invalid: its envelope against api/envelope.schema.json at the root of the repository, its body against the schema of its type and version in api/events/.
export function invalid(event: EventExample): string[] {
  const body = schema(new URL(`editing/api/events/${event.type.replace(/(?<!^)[A-Z]/g, (c) => `-${c}`).toLowerCase()}.v${event.version}.json`, services));
  return [...(envelope(event) ? [] : (envelope.errors ?? [])), ...(body(event.data) ? [] : (body.errors ?? []))].map((e) => `${e.instancePath} ${e.message}`);
}

// A handler of a stub of the provider that answers the request of the example with its answer, a Problem for an error, and any other request with a 404 that is no Problem.
export const serve =
  ({ request, response }: QueryExample) =>
  (req: IncomingMessage, res: ServerResponse): void => {
    if (req.method !== request.method || req.url !== request.path) return void res.writeHead(404, { 'content-type': 'text/plain' }).end(`no example asks ${req.method} ${req.url}`);
    res.writeHead(response.status, { 'content-type': response.status >= 400 ? 'application/problem+json' : 'application/json' });
    res.end(response.body === undefined ? undefined : JSON.stringify(response.body));
  };
