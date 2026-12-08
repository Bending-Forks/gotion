import type { Pool } from 'pg';
import { cascadeDeletion, type CascadePorts } from '../app/page-deleted.ts';
import type { PageDeletedV1 } from './events/page-deleted.v1.ts';
import { idsOf, type createConsumer, type EditingEvent } from './kafka.ts';
import { createSessionLog } from './log-store.ts';
import { createPageRepository } from './page-store.ts';
import { createSessionExits } from './session-exits.ts';

/**
 * The consumer of the events of Editing itself on `topic`: Page Deleted runs the cascade of the
 * deletion of its page. Each step changes one aggregate in a transaction of its own on `pool`, the
 * Page Deleted of each sub-page included, which `publish` sends and Kafka acknowledges before the
 * sub-page is removed; the transaction of the event only records it as applied, once the cascade is
 * done. A stop before that delivers the event again, and the cascade repeats what is left.
 */
export function handleEditingEvents(consumer: Pick<ReturnType<typeof createConsumer>, 'handle'>, topic: string, pool: Pool, publish: (event: EditingEvent) => Promise<void>): void {
  const ports: CascadePorts = {
    pages: createPageRepository(pool),
    publisher: { pageDeleted: (data) => publish({ type: 'PageDeleted', data }) },
    sessions: createSessionExits(pool),
    log: createSessionLog(pool),
  };
  consumer.handle(topic, 'PageDeleted', 1, (_tx, event) => cascadeDeletion(ports, idsOf<keyof PageDeletedV1>(event, 'pageId').pageId));
}
