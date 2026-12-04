import type { Pool, PoolClient } from 'pg';
import type { Access, AccessCopy, AccessLookupService, UserId } from '../app/access.ts';
import type { WorkspaceId } from '../domain/page.ts';

/** Reads the access of a user to a workspace: undefined when there is none; it rejects when it cannot tell. */
type AccessSource = { access(user: UserId, workspace: WorkspaceId): Promise<Access | undefined> };

/**
 * The anticorruption layer between the roles of Membership, in its events and in its query, and
 * Editing: an Admin or an Editor may change the content, a Viewer only read it. A role it does not
 * know gives no access, so a role Membership adds is denied until Editing learns it.
 */
export function accessOf(role: string | undefined): Access | undefined {
  if (role === 'Admin' || role === 'Editor') return 'change';
  if (role === 'Viewer') return 'read';
  return undefined;
}

/**
 * The local copy of the roles, as accesses, in the table `accesses`: `db` is the pool, or the
 * connection of the transaction of an event, so the copy changes in the transaction that records
 * the event as applied.
 */
export function createAccessCopy(db: Pool | PoolClient): AccessCopy & { get(user: UserId, workspace: WorkspaceId): Promise<Access | undefined> } {
  return {
    async get(user, workspace) {
      const { rows } = await db.query<{ access: Access }>('SELECT access FROM accesses WHERE workspace_id = $1 AND user_id = $2', [workspace, user]);
      return rows[0]?.access;
    },
    async grant(user, workspace, access) {
      await db.query('INSERT INTO accesses (workspace_id, user_id, access) VALUES ($1, $2, $3) ON CONFLICT (workspace_id, user_id) DO UPDATE SET access = EXCLUDED.access', [workspace, user, access]);
    },
    async revoke(user, workspace) {
      await db.query('DELETE FROM accesses WHERE workspace_id = $1 AND user_id = $2', [workspace, user]);
    },
    async revokeAll(workspace) {
      await db.query('DELETE FROM accesses WHERE workspace_id = $1', [workspace]);
    },
  };
}

/**
 * `AccessLookupService` on the copy of the roles: when the copy has no row for the user and the
 * workspace, it asks Membership once for that check, and keeps the answer nowhere, so an answer
 * that arrives after a later Member Removed cannot bring the access back. When Membership does not
 * tell the role, the check rejects as the query does.
 */
export function createAccessLookup(copy: Pick<ReturnType<typeof createAccessCopy>, 'get'>, membership: AccessSource): AccessLookupService {
  const access = async (user: UserId, workspace: WorkspaceId) => (await copy.get(user, workspace)) ?? (await membership.access(user, workspace));
  return {
    access,
    canRead: async (user, workspace) => (await access(user, workspace)) !== undefined,
    canChange: async (user, workspace) => (await access(user, workspace)) === 'change',
  };
}
