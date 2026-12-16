import { Readable } from 'node:stream';
import type { FastifyError, FastifyInstance } from 'fastify';
import { Zip, ZipPassThrough } from 'fflate';
import { RolesUnavailableError } from '../app/access.ts';
import { exportWorkspace, IncompleteWorkspaceError, type ExportSource } from '../app/export-workspace.ts';
import { problem, UUID } from './http.ts';
import { markdown } from './markdown.ts';

type Archive = Exclude<Awaited<ReturnType<typeof exportWorkspace>>, false | undefined>;

// ZipPassThrough emits synchronously. Yield each page before requesting another, so a slow or
// disconnected reader holds no database connection. Only a complete traversal gets a ZIP directory.
async function* archive({ pages, documents }: Archive) {
  const chunks: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    chunks.push(chunk);
  });
  for await (const { page, blocks } of documents) {
    const entry = new ZipPassThrough(page.id + '.md');
    zip.add(entry);
    entry.push(Buffer.from(markdown(page, blocks, pages)), true);
    yield* chunks;
    chunks.length = 0;
  }
  zip.end();
  yield* chunks;
}

export function registerExport(app: FastifyInstance, source: ExportSource) {
  app.get<{ Params: { workspaceId: string } }>('/v1/workspaces/:workspaceId/export', {
    exposeHeadRoute: false,
    errorHandler(err: FastifyError, request, reply) {
      reply.removeHeader('content-disposition');
      if (err instanceof RolesUnavailableError || err instanceof IncompleteWorkspaceError) return problem(reply, 503, 'the workspace cannot be exported yet, try again later');
      request.log.error({ err }, 'the workspace export failed');
      return problem(reply, 500);
    },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const user = request.headers['x-user-id'];
    const { workspaceId } = request.params;
    if (typeof user !== 'string' || !UUID.test(user)) return problem(reply, 400, 'X-User-Id must be a UUID');
    if (!UUID.test(workspaceId)) return problem(reply, 400, 'the workspace id must be a UUID');
    const workspace = workspaceId.toLowerCase();
    const result = await exportWorkspace(source, user.toLowerCase(), workspace);
    if (result === undefined) return problem(reply, 404);
    if (!result) return problem(reply, 403, 'only an Admin may export the workspace');
    return reply.type('application/zip')
      .header('Content-Disposition', `attachment; filename="workspace-${workspace}.zip"`)
      .header('X-Accel-Buffering', 'no')
      .send(Readable.from(archive(result), { objectMode: false }));
  });
}
