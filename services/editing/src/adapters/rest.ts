import { STATUS_CODES } from 'node:http';
import type { FastifyError, FastifyInstance, FastifyReply } from 'fastify';
import { RolesUnavailableError, type AccessLookupService } from '../app/access.ts';
import { PageNotFoundError, ReadOnlyError, setPageMetadata } from '../app/page-metadata.ts';
import type { PageRepository } from '../app/page-repository.ts';
import { PageError, type PageMetadata } from '../domain/page.ts';

// Any case: the ids are then read in lower case, the one spelling the pages are stored with.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// An error as in RFC 9457, the Problem of the contract.
function problem(reply: FastifyReply, status: number, title: string, detail?: string) {
  return reply
    .code(status)
    .type('application/problem+json')
    .send({ title, status, ...(detail === undefined ? {} : { detail }) });
}

// The metadata of a body whose fields have the types of the contract; the rules of their values are those of the page.
function metadataOf(body: unknown): PageMetadata | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const { title, icon, cover } = body as Record<string, unknown>;
  if (typeof title !== 'string' || (icon !== undefined && typeof icon !== 'string') || (cover !== undefined && typeof cover !== 'string')) return undefined;
  return { title, ...(icon === undefined ? {} : { icon }), ...(cover === undefined ? {} : { cover }) };
}

/**
 * The REST API of Editing for the client, which the API gateway forwards with the signed-in user
 * in `X-User-Id`: Set title, icon, cover, as `services/editing/api/openapi.yaml` describes it.
 */
export function registerRestApi(app: FastifyInstance, { pages, access }: { pages: PageRepository; access: AccessLookupService }) {
  void app.register(async (api) => {
    // A body Fastify refuses, such as malformed JSON, is answered as a Problem too; any other error is logged, and the client is told nothing of it.
    api.setErrorHandler((err: FastifyError, request, reply) => {
      if (err.statusCode !== undefined && err.statusCode < 500) return problem(reply, err.statusCode, STATUS_CODES[err.statusCode] ?? 'Bad Request', err.message);
      request.log.error({ err }, 'the request failed');
      return problem(reply, 500, 'Internal Server Error');
    });

    api.put<{ Params: { pageId: string } }>('/v1/pages/:pageId/metadata', async (request, reply) => {
      const user = request.headers['x-user-id'];
      const { pageId } = request.params;
      const metadata = metadataOf(request.body);
      if (typeof user !== 'string' || !UUID.test(user)) return problem(reply, 400, 'Bad Request', 'X-User-Id must be a UUID');
      if (!UUID.test(pageId)) return problem(reply, 400, 'Bad Request', 'the page id must be a UUID');
      if (!metadata) return problem(reply, 400, 'Bad Request', 'the body must have a string title, and a string icon and cover if any');
      try {
        await setPageMetadata(pages, access, user.toLowerCase(), pageId.toLowerCase(), metadata);
        return reply.code(204).send();
      } catch (err) {
        if (err instanceof PageError) return problem(reply, 400, 'Bad Request', err.message);
        if (err instanceof ReadOnlyError) return problem(reply, 403, 'Forbidden', 'your role may only read the content of this workspace');
        if (err instanceof PageNotFoundError) return problem(reply, 404, 'Not Found');
        if (err instanceof RolesUnavailableError) return problem(reply, 503, 'Service Unavailable', 'the role of the user could not be told; try again later');
        throw err;
      }
    });
  });
}
