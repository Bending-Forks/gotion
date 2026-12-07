import type { WorkspaceId } from '../domain/page.ts';

/** The identity of a user, which Account gives. */
export type UserId = string;

/**
 * What a member may do with the content of the pages of a workspace: read it, or also change it.
 * Editing knows no role of Membership, only these two.
 */
export type Access = 'read' | 'change';

/**
 * Says whether a user may read, or also change, the content of the pages of a workspace. It is
 * asked before a command reaches the session or Page. When it cannot tell, it rejects with
 * `RolesUnavailableError`, so that the command is refused without taking the user for a
 * non-member.
 */
export interface AccessLookupService {
  /** The access of `user` to `workspace`, or undefined when they are no member: one lookup for a command that tells a reader from a non-member. */
  access(user: UserId, workspace: WorkspaceId): Promise<Access | undefined>;
  canRead(user: UserId, workspace: WorkspaceId): Promise<boolean>;
  canChange(user: UserId, workspace: WorkspaceId): Promise<boolean>;
}

/** The copy of the roles has no row for the user, and Membership did not tell the role. */
export class RolesUnavailableError extends Error {
  constructor(user: UserId, workspace: WorkspaceId, options?: ErrorOptions) {
    super(`the role of user ${user} in workspace ${workspace} is not known, and Membership did not tell it`, options);
    this.name = 'RolesUnavailableError';
  }
}

/** The local copy of the accesses of the members, which `AccessLookupService` reads. */
export interface AccessCopy {
  /** Gives `user` `access` to `workspace`, in place of the one they had. */
  grant(user: UserId, workspace: WorkspaceId, access: Access): Promise<void>;
  /** Takes from `user` any access to `workspace`. */
  revoke(user: UserId, workspace: WorkspaceId): Promise<void>;
  /** Takes from everyone any access to `workspace`. */
  revokeAll(workspace: WorkspaceId): Promise<void>;
}

/**
 * Makes the users who lost the access to a workspace leave the sessions of its pages, on every
 * instance of Editing, and only once the copy no longer gives them the access: a user made to leave
 * before could join again with the access still in the copy, and nothing would make them leave again.
 */
export interface SessionExits {
  /** `user` leaves the sessions of the pages of `workspace`. */
  leave(user: UserId, workspace: WorkspaceId): Promise<void>;
  /** Every member leaves the sessions of the pages of `workspace`. */
  leaveAll(workspace: WorkspaceId): Promise<void>;
}

/**
 * The policy that keeps the copy of the accesses as Membership changes who is a member and with
 * which role, and makes a user who loses the access leave the sessions of the workspace. The events
 * reach it as accesses, already translated from the roles of Membership. A user who becomes a Viewer
 * stays: their next edit is refused.
 */
export class KeepAccesses {
  readonly #copy: AccessCopy;
  readonly #exits: SessionExits;

  constructor(copy: AccessCopy, exits: SessionExits) {
    this.#copy = copy;
    this.#exits = exits;
  }

  /** A user has joined `workspace`, or their role in it has changed: from now on they have `access`. */
  granted(user: UserId, workspace: WorkspaceId, access: Access): Promise<void> {
    return this.#copy.grant(user, workspace, access);
  }

  /** A user is no longer a member of `workspace`, removed or because they left, or has a role that gives no access. */
  async revoked(user: UserId, workspace: WorkspaceId): Promise<void> {
    await this.#copy.revoke(user, workspace);
    await this.#exits.leave(user, workspace);
  }

  /** The membership of `workspace` is deleted, with every member of it. */
  async revokedAll(workspace: WorkspaceId): Promise<void> {
    await this.#copy.revokeAll(workspace);
    await this.#exits.leaveAll(workspace);
  }
}
