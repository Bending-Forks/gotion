import websocket from '@fastify/websocket';
import { CLOSE_CODES, decodeClientMessage, encodeServerMessage, idKey, MAX_MESSAGE_BYTES, UnsupportedVersionError, type ClientMessage, type Id, type ServerMessage } from '@gotion/crdt';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { Connection, EditingSessions, Participant } from '../app/session.ts';
import { problem, UUID } from './http.ts';

/**
 * The bounds of a session: the largest message Editing reads and what may wait to be sent to a
 * client, in bytes, and the operations that may wait in the queue of a page, which also bounds the
 * messages that wait on one connection. Past any of them Editing closes the connection. Editing also
 * sends a ping of the WebSocket protocol every `ping` milliseconds, and closes a connection that has
 * not answered the last one when the next is due.
 */
export type SessionLimits = { maxPayload: number; maxBuffered: number; maxWaiting: number; ping: number };

export const SESSION_LIMITS: SessionLimits = { maxPayload: MAX_MESSAGE_BYTES, maxBuffered: 1024 * 1024, maxWaiting: 1000, ping: 15_000 };

/** The connection of a replica on its WebSocket: it writes the messages of the protocol, and closes with its codes, or after Session Closed with 1000. `received` tells when a Submit edit was read, and `acked` takes the seconds from then to sending its ack. */
export function connectionOf(
  socket: WebSocket,
  maxBuffered: number,
  acked: (seconds: number) => void = () => {},
): Connection & { close(reason: keyof typeof CLOSE_CODES | 'deleted'): void; pong(): void; received(id: Id, at: number): void } {
  // The bytes of the answer to Join session not written yet: they do not count against maxBuffered.
  let answer = 0;
  const send = (message: ServerMessage, ofAnswer = false) => {
    if (socket.readyState !== socket.OPEN) return;
    const text = encodeServerMessage(message);
    const bytes = Buffer.byteLength(text);
    if (ofAnswer) {
      // The answer, snapshot or missed operations, goes whatever its size, since the log of the page bounds it.
      answer += bytes;
      return socket.send(text, () => (answer -= bytes));
    }
    // A client that reads too slowly would make Editing hold ever more of its messages: it joins again later instead. A message that finds nothing else waiting goes whatever its size.
    const waiting = socket.bufferedAmount - answer;
    if (waiting > 0 && waiting + bytes > maxBuffered) return close('unavailable');
    socket.send(text);
  };
  // Session Closed tells the client that the page is gone, before any other code, so the end of the connection after it is a normal one. It is the last message, of a few bytes, so it goes whatever waits before it.
  const close = (reason: keyof typeof CLOSE_CODES | 'deleted') => {
    if (reason !== 'deleted') return socket.close(CLOSE_CODES[reason]);
    if (socket.readyState === socket.OPEN) socket.send(encodeServerMessage({ type: 'sessionClosed' }));
    socket.close(1000);
  };
  // When each operation of the replica that has neither its ack nor its refusal yet was read, by the key of its id.
  const reading = new Map<string, number>();
  return {
    get open() {
      return socket.readyState === socket.OPEN;
    },
    received: (id, at) => void reading.set(idKey(id), at),
    joined: (replica, seq, snapshot, missed) => {
      send({ type: 'sessionJoined', replica, seq, ...(snapshot && { snapshot: { operations: snapshot } }) }, true);
      for (const entry of missed) send({ type: 'relayed', seq: entry.seq, operation: entry.operation }, true);
    },
    ack: (id, seq) => {
      const at = reading.get(idKey(id));
      reading.delete(idKey(id));
      if (at !== undefined && socket.readyState === socket.OPEN) acked((performance.now() - at) / 1000);
      send({ type: 'ack', id, seq });
    },
    relayed: (seq, operation) => send({ type: 'relayed', seq, operation }),
    refused: (ids, reason) => {
      for (const id of ids) reading.delete(idKey(id));
      send({ type: 'refused', ids, reason });
    },
    presence: (collaborators) => send({ type: 'presence', collaborators }),
    treeChanged: () => send({ type: 'pageTreeChanged' }),
    pong: () => send({ type: 'pong' }),
    close,
  };
}

/**
 * The WebSocket of the session of a page, `/v1/pages/{pageId}/session`, which the API gateway
 * forwards with the signed-in user in `X-User-Id`: one per client and open page. The first message
 * is Join session, and only the first; then Submit edit and Leave session, each handled once the
 * one before it has been, in the order they arrive, and Ping, answered at once.
 */
export function registerSessions(app: FastifyInstance, sessions: EditingSessions, limits: SessionLimits = SESSION_LIMITS, acked: (seconds: number) => void = () => {}): void {
  void app.register(websocket, { options: { maxPayload: limits.maxPayload } });
  void app.register(async (api) => {
    api.get<{ Params: { pageId: string } }>(
      '/v1/pages/:pageId/session',
      {
        websocket: true,
        // Before the upgrade, so a request off the contract gets a Problem and no WebSocket.
        preValidation: async (request, reply) => {
          const user = request.headers['x-user-id'];
          if (typeof user !== 'string' || !UUID.test(user)) return problem(reply, 400, 'X-User-Id must be a UUID');
          if (!UUID.test(request.params.pageId)) return problem(reply, 400, 'the page id must be a UUID');
        },
      },
      (socket, request) => {
        const user = String(request.headers['x-user-id']).toLowerCase();
        const page = request.params.pageId.toLowerCase();
        const connection = connectionOf(socket, limits.maxBuffered, acked);
        let joined = false;
        let participant: Participant | undefined;
        let steps: Promise<unknown> = Promise.resolve();
        let waiting = 0;
        let first = true;
        const then = (step: () => unknown) => {
          steps = steps.then(step).catch((err: unknown) => {
            request.log.error({ err, page }, 'the session of a connection failed');
            connection.close('unavailable');
          });
        };

        // A collaborator whose connection went silent, as in a partition, leaves as when its socket
        // closes; the browser answers these pings by itself, also in a tab in the background.
        let answered = true;
        socket.on('pong', () => (answered = true));
        const pinging = setInterval(() => {
          if (!answered) return socket.terminate();
          answered = false;
          socket.ping();
        }, limits.ping);

        // Attached at once, so no message is lost while an earlier one is handled.
        socket.on('message', (data, isBinary) => {
          const read = performance.now();
          let message: ClientMessage | Error;
          try {
            if (isBinary) throw new TypeError('a message of the session is text');
            message = decodeClientMessage(String(data));
          } catch (err) {
            message = err instanceof Error ? err : new Error(String(err));
          }
          // Before the messages that wait: the client tells a silent connection by how soon its ping is answered.
          if (!first && !(message instanceof Error) && message.type === 'ping') return connection.pong();
          first = false;
          // The messages wait here while Join session or the role of an earlier operation is asked.
          if (++waiting > limits.maxWaiting) return connection.close('unavailable');
          then(async () => {
            waiting--;
            if (socket.readyState !== socket.OPEN) return;
            if (message instanceof Error) return connection.close(message instanceof UnsupportedVersionError ? 'unsupportedVersion' : 'malformed');
            if (!joined) {
              if (message.type !== 'joinSession') return connection.close('malformed');
              joined = true;
              participant = await sessions.join(connection, user, page, message.rejoin);
            } else if (message.type === 'joinSession' || !participant) {
              connection.close('malformed');
            } else if (message.type === 'submitEdit') {
              connection.received(message.operation.id, read);
              await participant.submit(message.operation);
            } else if (message.type === 'leaveSession') {
              const leaving = participant;
              participant = undefined;
              // The operations submitted before Leave session get their ack before the connection closes.
              await leaving.leave();
              socket.close(1000);
            }
          });
        });
        socket.on('close', () => {
          clearInterval(pinging);
          // At once, so the others see the collaborator go even while a message of theirs waits for the role or for an append; a join still under way leaves once it is done.
          const present = participant;
          present?.gone();
          then(() => participant !== present && participant?.gone());
        });
      },
    );
  });
}
