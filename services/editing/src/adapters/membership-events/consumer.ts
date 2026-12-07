import type { PoolClient } from 'pg';
import { KeepAccesses } from '../../app/access.ts';
import type { EventEnvelope } from '../events/envelope.ts';
import { idsOf, type createConsumer } from '../kafka.ts';
import { accessOf, createAccessCopy } from '../roles.ts';
import { createSessionExits } from '../session-exits.ts';
import type { MemberJoinedV1 } from './member-joined.v1.ts';
import type { MemberLeftV1 } from './member-left.v1.ts';
import type { MemberRemovedV1 } from './member-removed.v1.ts';
import type { MemberRoleChangedV1 } from './member-role-changed.v1.ts';
import type { WorkspaceMembershipDeletedV1 } from './workspace-membership-deleted.v1.ts';

/**
 * The consumer of the events of Membership on `topic`, the only code of Editing that names them.
 * Its anticorruption layer turns each one into a call to the policy that keeps the copy of the
 * accesses, in the transaction in which the consumer records the event as applied: a role becomes
 * an access, and losing the membership the loss of the access, which also makes the user leave the
 * sessions of the workspace on every instance once that transaction commits. An event whose identifiers are
 * not UUIDs breaks the contract, and the consumer skips it. The events of a workspace share a
 * key, so they arrive in the order Membership published them, and the copy follows its changes.
 */
export function handleMembershipEvents(consumer: Pick<ReturnType<typeof createConsumer>, 'handle'>, topic: string): void {
  const policy = (tx: PoolClient) => new KeepAccesses(createAccessCopy(tx), createSessionExits(tx));
  // A role missing or unknown gives no access, as accessOf says.
  const roleOf = (tx: PoolClient, event: EventEnvelope) => {
    const { workspaceId, userId } = idsOf(event, 'workspaceId', 'userId');
    const access = accessOf((event.data as Partial<MemberJoinedV1 | MemberRoleChangedV1>).role);
    return access ? policy(tx).granted(userId, workspaceId, access) : policy(tx).revoked(userId, workspaceId);
  };
  const lost = (tx: PoolClient, event: EventEnvelope) => {
    const { workspaceId, userId } = idsOf<keyof (MemberRemovedV1 | MemberLeftV1)>(event, 'workspaceId', 'userId');
    return policy(tx).revoked(userId, workspaceId);
  };

  consumer.handle(topic, 'MemberJoined', 1, roleOf);
  consumer.handle(topic, 'MemberRoleChanged', 1, roleOf);
  consumer.handle(topic, 'MemberRemoved', 1, lost);
  consumer.handle(topic, 'MemberLeft', 1, lost);
  consumer.handle(topic, 'WorkspaceMembershipDeleted', 1, (tx, event) => policy(tx).revokedAll(idsOf<keyof WorkspaceMembershipDeletedV1>(event, 'workspaceId').workspaceId));
}
