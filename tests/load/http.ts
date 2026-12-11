// HTTP and WebSocket client for Gotion's API gateway.
import { setTimeout as sleep } from 'node:timers/promises';
import type { ClientMeasure } from '../../client/web/src/session.ts';
import type { MemberRole } from './plan.ts';

export type PageTreeEntry = {
  readonly pageId: string;
  readonly parentId?: string;
  readonly title: string;
  readonly icon?: string;
  readonly cover?: string;
};

export type WorkspaceMember = {
  readonly userId: string;
  readonly role: MemberRole;
};

export type HttpClientOptions = {
  readonly baseUrl: string;
  /** Origin header of the WebSocket upgrade, which the gateway checks against its public origin; defaults to the origin of `baseUrl`. */
  readonly origin?: string;
  readonly timeoutMs?: number;
  readonly retries?: number;
};

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const PRECOMMIT_RETRYABLE_STATUSES = new Set([429, 503]);

type RetryMode = 'all' | 'precommit-only' | 'none';

export class HttpError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly body: string;

  constructor(method: string, path: string, status: number, body: string) {
    super(`${method} ${path} failed with ${status}: ${body.slice(0, 300)}`);
    this.name = 'HttpError';
    this.status = status;
    this.method = method;
    this.path = path;
    this.body = body;
  }
}

export class GotionClient {
  readonly baseUrl: string;
  readonly origin: string;
  readonly wsOrigin: string;
  readonly #timeoutMs: number;
  readonly #retries: number;

  constructor(options: HttpClientOptions) {
    const parsed = new URL(options.baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new RangeError(`baseUrl must use http or https, got ${options.baseUrl}`);
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.origin = options.origin ?? parsed.origin;
    this.wsOrigin = parsed.origin.replace(/^http/, 'ws');
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#retries = options.retries ?? 5;
  }

  /** Registers a new user on Account. Does not retry ambiguous failures to avoid duplicate creation. */
  async register(email: string, password: string, signal?: AbortSignal): Promise<{ userId: string }> {
    const res = await this.#request('POST', '/v1/users', { body: { email, password }, expected: [201], retryMode: 'none', signal });
    const data = JSON.parse(res.body) as { userId: string };
    return { userId: data.userId };
  }

  /** Signs in a registered user and returns the sign-in Cookie header value. */
  async signIn(email: string, password: string, signal?: AbortSignal): Promise<{ cookie: string }> {
    const res = await this.#request('POST', '/v1/sessions', { body: { email, password }, expected: [204], retryMode: 'all', signal });
    const cookie = res.setCookies
      .map((header) => header.split(';')[0]?.trim() ?? '')
      .filter(Boolean)
      .join('; ');
    if (!cookie) {
      throw new Error(`POST /v1/sessions returned 204 without Set-Cookie for ${email}`);
    }
    return { cookie };
  }

  /** Creates a new workspace owned by the signed-in user. Does not retry ambiguous failures to avoid duplicate workspaces. */
  async createWorkspace(cookie: string, name: string, signal?: AbortSignal): Promise<{ workspaceId: string; name: string }> {
    const res = await this.#request('POST', '/v1/workspaces', { cookie, body: { name }, expected: [201], retryMode: 'none', signal });
    return JSON.parse(res.body) as { workspaceId: string; name: string };
  }

  /** Lists the members of `workspaceId`, or returns `undefined` if Membership answers 404. */
  async listMembers(cookie: string, workspaceId: string, signal?: AbortSignal): Promise<WorkspaceMember[] | undefined> {
    const res = await this.#request('GET', `/v1/workspaces/${workspaceId}/members`, { cookie, expected: [200, 404], retryMode: 'all', signal });
    if (res.status === 404) {
      return undefined;
    }
    const data = JSON.parse(res.body) as { members: WorkspaceMember[] };
    return data.members;
  }

  /** Invites a registered user by email with `role` into `workspaceId`. Retries only pre-commit 429/503 responses. */
  async inviteMember(
    cookie: string,
    workspaceId: string,
    email: string,
    role: MemberRole,
    signal?: AbortSignal,
  ): Promise<{ inviteeId: string; role: MemberRole; invitedBy: string }> {
    const res = await this.#request('POST', `/v1/workspaces/${workspaceId}/invitations`, {
      cookie,
      body: { email, role },
      expected: [201],
      retryMode: 'precommit-only',
      signal,
    });
    return JSON.parse(res.body) as { inviteeId: string; role: MemberRole; invitedBy: string };
  }

  /** Accepts the pending invitation of `inviteeId` to `workspaceId`. Retries only pre-commit 429/503 responses. */
  async acceptInvitation(cookie: string, workspaceId: string, inviteeId: string, signal?: AbortSignal): Promise<void> {
    await this.#request('POST', `/v1/workspaces/${workspaceId}/invitations/${inviteeId}/accept`, {
      cookie,
      expected: [204],
      retryMode: 'precommit-only',
      signal,
    });
  }

  /** Reads the page tree of `workspaceId`, or returns `undefined` if Editing answers 404. */
  async getPageTree(cookie: string, workspaceId: string, signal?: AbortSignal): Promise<PageTreeEntry[] | undefined> {
    const res = await this.#request('GET', `/v1/workspaces/${workspaceId}/pages`, { cookie, expected: [200, 404], retryMode: 'all', signal });
    if (res.status === 404) {
      return undefined;
    }
    const data = JSON.parse(res.body) as { pages: PageTreeEntry[] };
    return data.pages;
  }

  /** Replaces the metadata (title, icon, cover) of `pageId`. */
  async setPageMetadata(
    cookie: string,
    pageId: string,
    metadata: { readonly title: string; readonly icon?: string; readonly cover?: string },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#request('PUT', `/v1/pages/${pageId}/metadata`, { cookie, body: metadata, expected: [204], retryMode: 'all', signal });
  }

  /** Sends up to 100 client timing measures per call to Editing's `/v1/pages/{pageId}/measures`. Does not retry ambiguous failures to avoid double-counting samples. */
  async sendMeasures(
    cookie: string,
    pageId: string,
    measures: readonly { readonly measure: ClientMeasure; readonly seconds: number }[],
    signal?: AbortSignal,
  ): Promise<void> {
    for (let offset = 0; offset < measures.length; offset += 100) {
      const batch = measures.slice(offset, offset + 100).map((item) => ({
        measure: item.measure,
        seconds: Math.min(60, Math.max(0, item.seconds)),
      }));
      await this.#request('POST', `/v1/pages/${pageId}/measures`, { cookie, body: { measures: batch }, expected: [204], retryMode: 'none', signal });
    }
  }

  /** WebSocket session URL for `pageId`. */
  sessionUrl(pageId: string): string {
    return `${this.wsOrigin}/v1/pages/${pageId}/session`;
  }

  /** Opens a WebSocket to `pageId`'s session through the gateway with the required Cookie and Origin headers. */
  openWebSocket(cookie: string, pageId: string, url = this.sessionUrl(pageId)): WebSocket {
    return new WebSocket(url, { headers: { Cookie: cookie, Origin: this.origin } } as unknown as string[]);
  }

  async #request(
    method: string,
    path: string,
    options: {
      readonly cookie?: string;
      readonly body?: unknown;
      readonly expected: readonly number[];
      readonly retryMode: RetryMode;
      readonly signal?: AbortSignal;
    },
  ): Promise<{ status: number; body: string; setCookies: string[] }> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {};
    if (options.cookie !== undefined) {
      headers['Cookie'] = options.cookie;
    }
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const maxAttempts = options.retryMode === 'none' ? 0 : this.#retries;
    const retryStatuses = options.retryMode === 'all' ? RETRYABLE_STATUSES : PRECOMMIT_RETRYABLE_STATUSES;
    const retryNetworkErrors = options.retryMode === 'all';

    let lastError: unknown;
    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      options.signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(this.#timeoutMs);
      const combined = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      try {
        const response = await fetch(url, { method, headers, body: payload, signal: combined });
        const text = await response.text();
        if (options.expected.includes(response.status)) {
          return { status: response.status, body: text, setCookies: response.headers.getSetCookie() };
        }
        const error = new HttpError(method, path, response.status, text);
        if (!retryStatuses.has(response.status) || attempt === maxAttempts) {
          throw error;
        }
        const retryAfter = Number(response.headers.get('Retry-After'));
        const delayMs =
          response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : Math.min(2_000, 100 * 2 ** attempt);
        lastError = error;
        await sleep(delayMs, undefined, { signal: options.signal });
      } catch (err) {
        if (options.signal?.aborted) {
          throw err;
        }
        if (err instanceof HttpError && !retryStatuses.has(err.status)) {
          throw err;
        }
        if (!(err instanceof HttpError) && !retryNetworkErrors) {
          throw err;
        }
        lastError = err;
        if (attempt === maxAttempts) {
          throw err;
        }
        await sleep(Math.min(2_000, 100 * 2 ** attempt), undefined, { signal: options.signal });
      }
    }
    throw lastError;
  }
}

/** Polls `check` until it returns a non-undefined value or `timeoutMs` elapses. */
export async function poll<T>(
  what: string,
  check: () => Promise<T | undefined>,
  options: { readonly timeoutMs?: number; readonly intervalMs?: number; readonly signal?: AbortSignal } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 100;
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    options.signal?.throwIfAborted();
    const found = await check();
    if (found !== undefined) {
      return found;
    }
    if (performance.now() >= deadline) {
      throw new Error(`timed out waiting for ${what} after ${timeoutMs} ms`);
    }
    await sleep(intervalMs, undefined, { signal: options.signal });
  }
}
