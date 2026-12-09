import type { Page, WorkspaceId } from '../domain/page.ts';
import type { AccessLookupService, UserId } from './access.ts';
import type { PageRepository } from './page-repository.ts';

/**
 * The query of the page tree of a workspace: every page of it, for a member whatever the role.
 * Undefined when the user is no member, as when the workspace does not exist, so the answer reveals
 * no workspace. Rejects with the `RolesUnavailableError` of the lookup when the role cannot be told.
 */
export async function pageTree(pages: PageRepository, access: AccessLookupService, user: UserId, workspace: WorkspaceId): Promise<Page[] | undefined> {
  return (await access.access(user, workspace)) ? pages.inWorkspace(workspace) : undefined;
}
