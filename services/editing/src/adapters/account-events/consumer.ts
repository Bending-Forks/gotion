import { createRootPage, deleteRootPage, type PagePublisher } from '../../app/root-page.ts';
import { idsOf, type createConsumer, type EditingEvent } from '../kafka.ts';
import { createPageRepository } from '../page-store.ts';
import type { WorkspaceCreatedV1 } from './workspace-created.v1.ts';
import type { WorkspaceDeletedV1 } from './workspace-deleted.v1.ts';

/**
 * The consumer of the events of Account on `topic`, which Editing takes as they are, as a
 * conformist: Workspace Created creates the root page of the workspace, Workspace Deleted deletes
 * it, both in the transaction in which the consumer records the event as applied.
 *
 * Page Deleted is published with `publish` inside that transaction, and the transaction commits
 * only once Kafka has acknowledged it. If Editing stops before the commit, Workspace Deleted is
 * delivered again and the root page deleted again: Page Deleted may then go out twice, with two
 * identifiers, but it is never lost, and Discussion deletes the threads of a page twice to no
 * effect.
 */
export function handleAccountEvents(consumer: Pick<ReturnType<typeof createConsumer>, 'handle'>, topic: string, publish: (event: EditingEvent) => Promise<void>): void {
  const publisher: PagePublisher = { pageDeleted: (data) => publish({ type: 'PageDeleted', data }) };
  consumer.handle(topic, 'WorkspaceCreated', 1, (tx, event) => createRootPage(createPageRepository(tx), idsOf<keyof WorkspaceCreatedV1>(event, 'workspaceId').workspaceId));
  consumer.handle(topic, 'WorkspaceDeleted', 1, (tx, event) => deleteRootPage(createPageRepository(tx), publisher, idsOf<keyof WorkspaceDeletedV1>(event, 'workspaceId').workspaceId));
}
