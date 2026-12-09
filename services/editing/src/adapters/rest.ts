import type { FastifyError, FastifyInstance } from 'fastify';
import { RolesUnavailableError, type AccessLookupService } from '../app/access.ts';
import { PageNotFoundError, ReadOnlyError, setPageMetadata } from '../app/page-metadata.ts';
import type { PageRepository } from '../app/page-repository.ts';
import { pageTree } from '../app/page-tree.ts';
import { workspaceOfPage } from '../app/page-workspace.ts';
import { PageError, SubPage, type PageMetadata } from '../domain/page.ts';
import { problem, UUID } from './http.ts';
import { CLIENT_MEASURES, type ClientMeasure } from './metrics.ts';

// The metadata of a body whose fields have the types of the contract; the rules of their values are those of the page.
function metadataOf(body: unknown): PageMetadata | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const { title, icon, cover } = body as Record<string, unknown>;
  if (typeof title !== 'string' || (icon !== undefined && typeof icon !== 'string') || (cover !== undefined && typeof cover !== 'string')) return undefined;
  return { title, icon, cover };
}

type Measure = { measure: ClientMeasure; seconds: number };

// The measures of a body that matches the contract: 1 to 100 of them, each a measure of the client and a time from 0 to 60 seconds.
function measuresOf(body: unknown): Measure[] | undefined {
  const measures = (body as { measures?: unknown } | null)?.measures;
  if (!Array.isArray(measures) || measures.length < 1 || measures.length > 100) return undefined;
  const valid = (m: unknown) => {
    const { measure, seconds } = (m ?? {}) as Record<string, unknown>;
    return CLIENT_MEASURES.includes(measure as ClientMeasure) && typeof seconds === 'number' && seconds >= 0 && seconds <= 60;
  };
  return measures.every(valid) ? (measures as Measure[]) : undefined;
}

/** The REST API of Editing: for the client, which the API gateway forwards with the signed-in user in `X-User-Id`, Set title, icon, cover, the page tree of a workspace, and the measures of the client, which go to `measured`; for Discussion, the workspace of a page; as `services/editing/api/openapi.yaml` describes it. */
export function registerRestApi(
  app: FastifyInstance,
  { pages, access, measured }: { pages: PageRepository; access: AccessLookupService; measured: (measure: ClientMeasure, seconds: number) => void },
) {
  void app.register(async (api) => {
    // A body Fastify refuses, such as malformed JSON, is answered as a Problem too; any other error is logged, and the client is told nothing of it.
    api.setErrorHandler((err: FastifyError, request, reply) => {
      if (err.statusCode !== undefined && err.statusCode < 500) return problem(reply, err.statusCode, err.message);
      request.log.error({ err }, 'the request failed');
      return problem(reply, 500);
    });

    api.put<{ Params: { pageId: string } }>('/v1/pages/:pageId/metadata', async (request, reply) => {
      const user = request.headers['x-user-id'];
      const { pageId } = request.params;
      const metadata = metadataOf(request.body);
      if (typeof user !== 'string' || !UUID.test(user)) return problem(reply, 400, 'X-User-Id must be a UUID');
      if (!UUID.test(pageId)) return problem(reply, 400, 'the page id must be a UUID');
      if (!metadata) return problem(reply, 400, 'the body must have a string title, and a string icon and cover if any');
      try {
        await setPageMetadata(pages, access, user.toLowerCase(), pageId.toLowerCase(), metadata);
        return reply.code(204).send();
      } catch (err) {
        if (err instanceof PageError) return problem(reply, 400, err.message);
        if (err instanceof ReadOnlyError) return problem(reply, 403, 'your role may only read the content of this workspace');
        if (err instanceof PageNotFoundError) return problem(reply, 404);
        if (err instanceof RolesUnavailableError) return problem(reply, 503, 'the role of the user could not be told; try again later');
        throw err;
      }
    });

    // Any role reads the tree; a non-member gets the 404 of a workspace that does not exist, which Editing cannot tell apart anyway.
    api.get<{ Params: { workspaceId: string } }>('/v1/workspaces/:workspaceId/pages', async (request, reply) => {
      const user = request.headers['x-user-id'];
      const { workspaceId } = request.params;
      if (typeof user !== 'string' || !UUID.test(user)) return problem(reply, 400, 'X-User-Id must be a UUID');
      if (!UUID.test(workspaceId)) return problem(reply, 400, 'the workspace id must be a UUID');
      try {
        const tree = await pageTree(pages, access, user.toLowerCase(), workspaceId.toLowerCase());
        if (!tree) return problem(reply, 404);
        return { pages: tree.map((page) => ({ pageId: page.id, ...(page instanceof SubPage && { parentId: page.parent }), ...page.metadata })) };
      } catch (err) {
        if (err instanceof RolesUnavailableError) return problem(reply, 503, 'the role of the user could not be told; try again later');
        throw err;
      }
    });

    // Only for the other services: the gateway forwards no /internal path. Any id that is no page, malformed or not, is answered as one.
    api.get<{ Params: { pageId: string } }>('/internal/v1/pages/:pageId/workspace', async (request, reply) => {
      const { pageId } = request.params;
      const workspaceId = UUID.test(pageId) ? await workspaceOfPage(pages, pageId.toLowerCase()) : undefined;
      if (!workspaceId) return problem(reply, 404);
      return { workspaceId };
    });

    // Any signed-in user may send measures: they change no page and tell nothing of one, so the role is not asked.
    api.post<{ Params: { pageId: string } }>('/v1/pages/:pageId/measures', async (request, reply) => {
      const user = request.headers['x-user-id'];
      const measures = measuresOf(request.body);
      if (typeof user !== 'string' || !UUID.test(user)) return problem(reply, 400, 'X-User-Id must be a UUID');
      if (!UUID.test(request.params.pageId)) return problem(reply, 400, 'the page id must be a UUID');
      if (!measures) return problem(reply, 400, 'the body must have 1 to 100 measures, each a measure of the client and a time from 0 to 60 seconds');
      for (const { measure, seconds } of measures) measured(measure, seconds);
      return reply.code(204).send();
    });
  });
}
