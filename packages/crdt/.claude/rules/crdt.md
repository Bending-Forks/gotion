# CRDT

- From the root of the repository: `npm run build -w packages/crdt` checks the types with `tsc`, `npm test -w packages/crdt` runs the tests (`node:test`, `*.test.ts` next to the code).
- The CRDT of ADR-01 with the block schema and the protocol of the operations, shared by the client and Editing (ADR-04).
- No browser, no Node.js, no editor: the build checks the library with `tsconfig.lib.json`, which has neither DOM nor Node types, so `tsc` refuses them; `tsconfig.json`, the one an editor opens, adds the Node types, for the tests, so only the build catches Node.js in library code. No runtime dependencies: `npm run lint` fails if the library code imports anything outside `src/`, a `node:` module included, since the domain of Editing imports it.
- It is exported as TypeScript source (`"exports": "./src/index.ts"`), read as it is by Node.js in Editing and by Vite in the client: only erasable syntax, relative imports end in `.ts`, type-only imports use `import type`. Write the escapes of U+2028 and U+2029 as `\u2028` and `\u2029`, never the characters themselves, which end a line of JavaScript.
- Every operation carries the version of the protocol, because the session log is read again after the protocol changes (ADR-02). The JSON of the stored operations and block contents is pinned in `codec.test.ts`: changing it means a new version and a way to read the older one. `decodeOperation`, which reads the session log, takes an operation of an older version and gives it back in the current one (version 1 is pinned there too, its join refused); the messages and the encoders take the current version only, since a client and Editing speak it.
- The tests of the replica (`replica.test.ts`) make the operations as clients do, through `Replica.positionAfter` and `Replica.anchors`, and apply the concurrent ones in every order: a new behaviour gets a case there with the outcome every replica must show.
- The modules of `src/`: `schema.ts` the block schema, `protocol.ts` the operations, the messages, the close codes of the WebSocket and the largest message Editing reads, `codec.ts` their encoders and decoders and `isLinkUrl`, `sequence.ts` the sequence of characters with the markers of the blocks, the join points, the marks of the styles and its index, `tree.ts` the tree of blocks with its log of moves, `keys.ts` the position keys, `replica.ts` the page on one replica, with `buildsOn` and `lastCounter`. How each works, and why, is in *CRDT package* of `docs/_includes/crdt.md`. The decoders refuse any field a type does not have, and the encoders check a value with them before they write it. A new type of block is a member of `BlockContent` and a case of `decodeBlockContent`, never a new operation (QA-09). Only `schema.ts`, and `index.ts` that re-exports it, import a member of `BlockContent`: `npm run lint` fails if another module of `src/` outside the tests does, as it does in the session log and the repositories of Editing. ESLint cannot see what a module re-exports, so in those files it also refuses any `import * as` from a relative path.
- The sequence follows Fugue, the tree the move of Kleppmann et al. with a position key among siblings, and Editing numbers each replica at join (ADR-01; the choices are in Implementation, CRDT package).
- `convergence.test.ts` makes 1 000 runs of random concurrent edits on several replicas, each from its own seed, and checks that every replica shows the same page, that every character typed, never deleted and not in a deleted block shows once, and that each join a replica applies reports the joins it leaves with no effect. A failing run prints its seed: `CONVERGENCE_SEED=<seed> CONVERGENCE_RUNS=1 npm test -w packages/crdt` makes it alone. A new operation gets a place among the edits that its clients make, and a new way to hide a character a place in the check of the characters.

## State

- The block schema, the identities and the protocol, version 2, with their JSON encoders and strict decoders; the messages include Ping and Pong, and Page Tree Changed, with no field, and `MAX_MESSAGE_BYTES` bounds a message.

- The position keys.

- The sequence of characters with the markers of the blocks, the join points and the styles as marks, and the index over it.

- The tree of blocks with its move.

- The replica applies every operation, withdraws the refused ones and reports the joins and moves with no effect. It gives the client what it needs to make operations and show the page, and Editing what it checks: whether a block is deleted, where it is, which blocks are in the page and which block the marker of a new block divides.

- `Refused` has the reasons `invalid` and `forbidden`, and `CLOSE_CODES` the close codes of the session, `unavailable` (4503) among them.

- The tests apply the operations of two and three replicas in every order of delivery, the tables of ADR-01 and ADR-11 included, and `convergence.test.ts` is the property-based test of QA-05.
