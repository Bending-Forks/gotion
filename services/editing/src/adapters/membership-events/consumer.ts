import type { PoolClient } from 'pg';
import { KeepAccesses } from '../../app/access.ts';
import type { createConsumer } from '../kafka.ts';
import { accessOf, createAccessCopy } from '../roles.ts';
import type { MemberJoinedV1 } from './member-joined.v1.ts';
import type { MemberLeftV1 } from './member-left.v1.ts';
import type { MemberRemovedV1 } from './member-removed.v1.ts';
import type { MemberRoleChangedV1 } from './member-role-changed.v1.ts';
import type { WorkspaceMembershipDeletedV1 } from './workspace-membership-deleted.v1.ts';

/**
 * The consumer of the events of Membership on `topic`, the only code of Editing that names them.
 * Its anticorruption layer turns each one into a call to the policy that keeps the copy of the
 * accesses, in the transaction in which the consumer records the event as applied: a role becomes
 * an access, and losing the membership the loss of the access. The events of a workspace share a
 * key, so they arrive in the order Membership published them, and the copy follows its changes.
 */
export function handleMembershipEvents(consumer: Pick<ReturnType<typeof createConsumer>, 'handle'>, topic: string): void {
  const policy = (tx: PoolClient) => new KeepAccesses(createAccessCopy(tx));
  const roleOf = (tx: PoolClient, { workspaceId, userId, role }: MemberJoinedV1 | MemberRoleChangedV1) => {
    const access = accessOf(role);
    return access ? policy(tx).granted(userId, workspaceId, access) : policy(tx).revoked(userId, workspaceId);
  };
  const lost = (tx: PoolClient, { workspaceId, userId }: MemberRemovedV1 | MemberLeftV1) => policy(tx).revoked(userId, workspaceId);

  consumer.handle(topic, 'MemberJoined', 1, (tx, event) => roleOf(tx, event.data as MemberJoinedV1));
  consumer.handle(topic, 'MemberRoleChanged', 1, (tx, event) => roleOf(tx, event.data as MemberRoleChangedV1));
  consumer.handle(topic, 'MemberRemoved', 1, (tx, event) => lost(tx, event.data as MemberRemovedV1));
  consumer.handle(topic, 'MemberLeft', 1, (tx, event) => lost(tx, event.data as MemberLeftV1));
  consumer.handle(topic, 'WorkspaceMembershipDeleted', 1, (tx, event) => policy(tx).revokedAll((event.data as WorkspaceMembershipDeletedV1).workspaceId));
}
