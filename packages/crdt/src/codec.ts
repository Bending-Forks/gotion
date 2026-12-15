/**
 * Encoders and decoders of the protocol. The decoders read JSON and check every field, refusing any
 * field a message or an operation does not have, so that nothing malformed reaches a replica or the
 * session log. The encoders check the value the same way before they write it, and write its fields
 * always in the same order, so the same operation is always the same JSON text.
 *
 * @module
 */

import type { Id, IdRange, PositionKey, UserId } from './ids.ts';
import {
  array,
  boolean,
  integer,
  name,
  object,
  oneOf,
  parseJson,
  ProtocolError,
  record,
  tag,
  text,
  UnsupportedVersionError,
} from './json.ts';
import { integerLength, SMALLEST_KEY } from './keys.ts';
import {
  ANCHOR_SIDES,
  PROTOCOL_VERSION,
  REFUSAL_REASONS,
  SIDES,
  type Anchor,
  type ClientMessage,
  type JoinSession,
  type Operation,
  type SequencePosition,
  type ServerMessage,
  type SessionJoined,
  type Snapshot,
  type TreePlace,
} from './protocol.ts';
import { decodeBlockContent, GROWING_MARKS, MARKS } from './schema.ts';

/**
 * The number of characters of a text: its Unicode code points. A character outside the Basic
 * Multilingual Plane, such as most emoji, is one character and never split into two halves; an
 * emoji made of several code points, such as a flag, is several characters.
 */
export function characterCount(text: string): number {
  return [...text].length;
}

/**
 * Writes an operation as JSON, as it is submitted, relayed and kept in the session log.
 *
 * @throws {ProtocolError} if it is not a valid operation.
 */
export function encodeOperation(value: Operation): string {
  return JSON.stringify(operation(value, 'operation'));
}

/**
 * Checks an operation, such as one parsed from a row of the session log, or one that the client
 * built and is about to apply, and returns a copy with only its fields.
 *
 * @throws {UnsupportedVersionError} if it was written in a version this package does not read.
 * @throws {ProtocolError} if it is not a valid operation.
 */
export function decodeOperation(value: unknown): Operation {
  return operation(value, 'operation', 1);
}

/**
 * Writes a message from the client to Editing as JSON.
 *
 * @throws {ProtocolError} if it is not a valid message.
 */
export function encodeClientMessage(value: ClientMessage): string {
  return JSON.stringify(clientMessage(value, 'message'));
}

/**
 * Reads a message from the client to Editing and checks it.
 *
 * @throws {UnsupportedVersionError} if the client speaks a version this package does not read.
 * @throws {ProtocolError} if it is not JSON or not a message from the client.
 */
export function decodeClientMessage(json: string): ClientMessage {
  return clientMessage(parseJson(json), 'message');
}

/**
 * Writes a message from Editing to the client as JSON.
 *
 * @throws {ProtocolError} if it is not a valid message.
 */
export function encodeServerMessage(value: ServerMessage): string {
  return JSON.stringify(serverMessage(value, 'message'));
}

/**
 * Reads a message from Editing to the client and checks it.
 *
 * @throws {UnsupportedVersionError} if it carries an operation of a version this package does not read.
 * @throws {ProtocolError} if it is not JSON or not a message from Editing.
 */
export function decodeServerMessage(json: string): ServerMessage {
  return serverMessage(parseJson(json), 'message');
}

function clientMessage(value: unknown, path: string): ClientMessage {
  const type = tag(value, path);
  switch (type) {
    case 'joinSession': {
      // The version first, so that a newer client gets an UnsupportedVersionError whatever else
      // its message holds.
      const version = protocolVersion(record(value, path)['version'], `${path}.version`);
      const fields = object(value, path, ['type', 'version'], ['rejoin']);
      const join: JoinSession = { type, version };
      if (fields['rejoin'] === undefined) {
        return join;
      }
      const rejoin = object(fields['rejoin'], `${path}.rejoin`, ['replica', 'seq']);
      return {
        type,
        version,
        rejoin: {
          replica: integer(rejoin['replica'], `${path}.rejoin.replica`, 1),
          seq: integer(rejoin['seq'], `${path}.rejoin.seq`, 0),
        },
      };
    }
    case 'leaveSession':
    case 'ping':
      object(value, path, ['type']);
      return { type };
    case 'submitEdit': {
      const fields = object(value, path, ['type', 'operation']);
      return { type, operation: operation(fields['operation'], `${path}.operation`) };
    }
    default:
      throw new ProtocolError(`${path}.type`, `is not a message from the client: ${JSON.stringify(type)}`);
  }
}

function serverMessage(value: unknown, path: string): ServerMessage {
  const type = tag(value, path);
  switch (type) {
    case 'sessionJoined': {
      const fields = object(value, path, ['type', 'replica', 'seq'], ['snapshot']);
      const joined: SessionJoined = {
        type,
        replica: integer(fields['replica'], `${path}.replica`, 1),
        seq: integer(fields['seq'], `${path}.seq`, 0),
      };
      if (fields['snapshot'] === undefined) {
        return joined;
      }
      return { ...joined, snapshot: snapshot(fields['snapshot'], `${path}.snapshot`) };
    }
    case 'ack': {
      const fields = object(value, path, ['type', 'id', 'seq']);
      return { type, id: id(fields['id'], `${path}.id`), seq: integer(fields['seq'], `${path}.seq`, 1) };
    }
    case 'refused': {
      const fields = object(value, path, ['type', 'ids', 'reason']);
      return {
        type,
        ids: array(fields['ids'], `${path}.ids`, 1, id),
        reason: oneOf(fields['reason'], `${path}.reason`, REFUSAL_REASONS),
      };
    }
    case 'relayed': {
      const fields = object(value, path, ['type', 'seq', 'operation']);
      return {
        type,
        seq: integer(fields['seq'], `${path}.seq`, 1),
        operation: operation(fields['operation'], `${path}.operation`),
      };
    }
    case 'presence': {
      const fields = object(value, path, ['type', 'collaborators']);
      return { type, collaborators: collaborators(fields['collaborators'], `${path}.collaborators`) };
    }
    case 'sessionClosed':
    case 'pageTreeChanged':
    case 'pong':
      object(value, path, ['type']);
      return { type };
    default:
      throw new ProtocolError(`${path}.type`, `is not a message from Editing: ${JSON.stringify(type)}`);
  }
}

/**
 * Reads an operation of the current version, or of an older one from `oldest` on, such as those a
 * session log may still hold, and returns it in the current version. A message and a write take the
 * current version only, since a client and Editing speak it.
 */
function operation(value: unknown, path: string, oldest: number = PROTOCOL_VERSION): Operation {
  // The version first: an operation of another version may have a type or fields this one lacks.
  const read = integer(record(value, path)['version'], `${path}.version`, 1);
  if (read > PROTOCOL_VERSION || read < oldest) {
    throw new UnsupportedVersionError(`${path}.version`, read, PROTOCOL_VERSION);
  }
  const version = PROTOCOL_VERSION;
  const type = tag(value, path);
  switch (type) {
    case 'insertBlock': {
      const fields = object(value, path, ['type', 'version', 'id', 'at', 'place', 'content']);
      const self = id(fields['id'], `${path}.id`);
      return {
        type,
        version,
        id: self,
        at: sequencePosition(fields['at'], `${path}.at`, self),
        place: treePlace(fields['place'], `${path}.place`, self),
        content: decodeBlockContent(fields['content'], `${path}.content`),
      };
    }
    case 'updateBlock': {
      const fields = object(value, path, ['type', 'version', 'id', 'block', 'content']);
      const self = id(fields['id'], `${path}.id`);
      return {
        type,
        version,
        id: self,
        block: reference(fields['block'], `${path}.block`, self),
        content: decodeBlockContent(fields['content'], `${path}.content`),
      };
    }
    case 'moveBlock': {
      const fields = object(value, path, ['type', 'version', 'id', 'block', 'place']);
      const self = id(fields['id'], `${path}.id`);
      return {
        type,
        version,
        id: self,
        block: reference(fields['block'], `${path}.block`, self),
        place: treePlace(fields['place'], `${path}.place`, self),
      };
    }
    case 'deleteBlock': {
      const fields = object(value, path, ['type', 'version', 'id', 'block']);
      const self = id(fields['id'], `${path}.id`);
      return { type, version, id: self, block: reference(fields['block'], `${path}.block`, self) };
    }
    case 'joinBlock': {
      if (read === 1) {
        // Version 1 removed the marker of the joined block. No join point shows the same text in
        // every case, since a character typed at the same time right before that marker may come
        // after the join point, and no session log holds such a join.
        throw new UnsupportedVersionError(`${path}.version`, read, PROTOCOL_VERSION);
      }
      const fields = object(value, path, ['type', 'version', 'id', 'block', 'at']);
      const self = id(fields['id'], `${path}.id`);
      return {
        type,
        version,
        id: self,
        block: reference(fields['block'], `${path}.block`, self),
        at: sequencePosition(fields['at'], `${path}.at`, self),
      };
    }
    case 'insertText': {
      const fields = object(value, path, ['type', 'version', 'id', 'at', 'text']);
      const self = id(fields['id'], `${path}.id`);
      const typed = text(fields['text'], `${path}.text`);
      if (characterCount(typed) - 1 > Number.MAX_SAFE_INTEGER - self.counter) {
        throw new ProtocolError(`${path}.text`, 'takes counters past the largest safe integer');
      }
      return { type, version, id: self, at: sequencePosition(fields['at'], `${path}.at`, self), text: typed };
    }
    case 'deleteText': {
      const fields = object(value, path, ['type', 'version', 'id', 'ranges']);
      const self = id(fields['id'], `${path}.id`);
      return {
        type,
        version,
        id: self,
        ranges: array(fields['ranges'], `${path}.ranges`, 1, (range, at) => idRange(range, at, self)),
      };
    }
    case 'setMark': {
      if (read === 1) {
        throw new ProtocolError(`${path}.type`, 'is not an operation of version 1');
      }
      const fields = object(value, path, ['type', 'version', 'id', 'mark', 'applied', 'start', 'end'], ['url']);
      const self = id(fields['id'], `${path}.id`);
      const mark = oneOf(fields['mark'], `${path}.mark`, MARKS);
      const applied = boolean(fields['applied'], `${path}.applied`);
      const start = anchor(fields['start'], `${path}.start`, self);
      const end = fields['end'] === null ? null : anchor(fields['end'], `${path}.end`, self);
      // The edges follow the rules of the style, whoever built the operation: no style grows at its
      // start, and inline code and links never grow at their end.
      if (start.side !== 'before') {
        throw new ProtocolError(`${path}.start.side`, 'is not before the first character');
      }
      if (GROWING_MARKS.includes(mark) ? end !== null && end.side !== 'before' : end?.side !== 'after') {
        throw new ProtocolError(`${path}.end`, `does not end a mark of ${mark} by the rules of its style`);
      }
      if (mark === 'link' && applied) {
        return { type, version, id: self, mark, applied, url: link(fields['url'], `${path}.url`), start, end };
      }
      if (fields['url'] !== undefined) {
        throw new ProtocolError(path, 'has a URL, which only a link that it applies has');
      }
      return { type, version, id: self, mark, applied, start, end };
    }
    default:
      throw new ProtocolError(`${path}.type`, `is not an operation: ${JSON.stringify(type)}`);
  }
}

function anchor(value: unknown, path: string, self: Id): Anchor {
  const fields = object(value, path, ['element', 'side']);
  return { element: reference(fields['element'], `${path}.element`, self), side: oneOf(fields['side'], `${path}.side`, ANCHOR_SIDES) };
}

// An absolute http or https URL with a host and no whitespace, so that no other scheme, such as
// javascript:, reaches a page through a link. The host is a name of labels of letters, digits and
// hyphens, or an IPv4 address; an IPv6 address is refused, to keep the check short. The library
// has no URL parser, since it runs on neither the browser nor Node.js types.
const LINK = /^https?:\/\/(?:[^\s/?#@]*@)?([^\s/?#@:[\]]+)(?::(\d*))?(?:[/?#]\S*)?$/iu;
const LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?$/u;
// A part of an IPv4 address in decimal, without leading zeros, which browsers read as octal.
const OCTET = /^(?:0|[1-9]\d{0,2})$/u;
// A label that browsers read as a number, in decimal or hexadecimal.
const NUMBER = /^(?:\d+|0x[\da-f]*)$/iu;

function link(value: unknown, path: string): string {
  const url = name(value, path);
  const [, host = '', port = '0'] = LINK.exec(url) ?? [];
  const labels = host.replace(/\.$/u, '').split('.');
  // A host whose last label is a number is read as an IPv4 address, as browsers read it; only the
  // four decimal parts are taken, so that no other form passes that a browser would refuse.
  const valid = NUMBER.test(labels.at(-1) ?? '')
    ? labels.length === 4 && labels.every((label) => OCTET.test(label) && Number(label) <= 255)
    : labels.every((label) => LABEL.test(label));
  if (!valid || Number(port) > 65_535) {
    throw new ProtocolError(path, 'is not an http or https URL with a host name or an IPv4 address and without whitespace');
  }
  return url;
}

/** Whether a link can carry `url`: whether the decoders take it as the URL of a mark of a link. */
export function isLinkUrl(url: string): boolean {
  try {
    link(url, 'url');
    return true;
  } catch {
    return false;
  }
}

// The version of a client, which must be the current one.
function protocolVersion(value: unknown, path: string): typeof PROTOCOL_VERSION {
  const version = integer(value, path, 1);
  if (version !== PROTOCOL_VERSION) {
    throw new UnsupportedVersionError(path, version, PROTOCOL_VERSION);
  }
  return PROTOCOL_VERSION;
}

function id(value: unknown, path: string): Id {
  const fields = object(value, path, ['replica', 'counter']);
  return {
    replica: integer(fields['replica'], `${path}.replica`, 1),
    counter: integer(fields['counter'], `${path}.counter`, 1),
  };
}

// An id that an operation refers to, which existed before it, so its counter is smaller.
function reference(value: unknown, path: string, self: Id): Id {
  const referred = id(value, path);
  if (referred.counter >= self.counter) {
    throw new ProtocolError(path, 'does not have a smaller counter than the operation');
  }
  return referred;
}

function idRange(value: unknown, path: string, self: Id): IdRange {
  const fields = object(value, path, ['replica', 'counter', 'length']);
  const range: IdRange = {
    replica: integer(fields['replica'], `${path}.replica`, 1),
    counter: integer(fields['counter'], `${path}.counter`, 1),
    length: integer(fields['length'], `${path}.length`, 1),
  };
  if (range.length - 1 >= self.counter - range.counter) {
    throw new ProtocolError(path, 'reaches counters that are not smaller than the operation');
  }
  return range;
}

function sequencePosition(value: unknown, path: string, self: Id): SequencePosition {
  const fields = object(value, path, ['parent', 'side']);
  const side = oneOf(fields['side'], `${path}.side`, SIDES);
  if (fields['parent'] === null) {
    if (side !== 'right') {
      throw new ProtocolError(`${path}.side`, 'is not right, the only side of the root of the sequence');
    }
    return { parent: null, side };
  }
  return { parent: reference(fields['parent'], `${path}.parent`, self), side };
}

function treePlace(value: unknown, path: string, self: Id): TreePlace {
  const fields = object(value, path, ['parent', 'key']);
  return {
    parent: fields['parent'] === null ? null : reference(fields['parent'], `${path}.parent`, self),
    key: positionKey(fields['key'], `${path}.key`),
  };
}

const BASE_62 = /^[0-9A-Za-z]+$/u;

function positionKey(value: unknown, path: string): PositionKey {
  const key = name(value, path);
  if (!BASE_62.test(key)) {
    throw new ProtocolError(path, 'has a character that is not a base-62 digit');
  }
  const integerDigits = integerLength(key);
  if (Number.isNaN(integerDigits)) {
    throw new ProtocolError(path, 'does not start with a letter');
  }
  if (key.length < integerDigits) {
    throw new ProtocolError(path, 'is shorter than its integer part');
  }
  if (key.length > integerDigits && key.endsWith('0')) {
    throw new ProtocolError(path, 'has a fractional part that ends in 0');
  }
  if (key === SMALLEST_KEY) {
    throw new ProtocolError(path, 'is the smallest key, with no room before it');
  }
  return key;
}

function snapshot(value: unknown, path: string): Snapshot {
  const fields = object(value, path, ['operations']);
  return { operations: array(fields['operations'], `${path}.operations`, 0, operation) };
}

function collaborators(value: unknown, path: string): UserId[] {
  const users = array(value, path, 0, name);
  if (new Set(users).size !== users.length) {
    throw new ProtocolError(path, 'lists a user more than once');
  }
  return users;
}
