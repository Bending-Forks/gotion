### CRDT package

The client and Editing share `packages/crdt`, which has no runtime dependencies. Two structures describe a page ([ADR-01](design.html#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations)). The block tree orders and nests blocks. A single sequence holds their text, so moving a block leaves its characters in place. The protocol records positions and identities in both structures for replay from the [session log](design.html#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log).

**The block schema.** Each `BlockContent` variant in `schema.ts` holds just the fields its type needs (US-07), such as a heading level, a checkbox, a code language or a sub-page ID. The [Editing client](#editing-client) supports five Markdown styles (BR-03) from the same schema.

**The sequence follows Fugue.** With RGA, two people typing backwards at the same position can interleave their words even though their replicas converge. Fugue keeps each passage together whether they type forwards or backwards (US-08, QA-05).

**The sequence** in `sequence.ts` is a tree. Plain Fugue needs only a parent and a side for each insertion. FugueMax would also record the neighbour on the right. A traversal visits left children, the parent, then right children, ordering siblings on each side by identity. To insert immediately after an element, the replica adds a right child. If the element already has one, it adds a left child to the successor instead. Each subsequent character in a run becomes the previous character's right child.

A character belongs to the nearest preceding marker that holds text. Page blocks have no text, so the search skips them. Without a qualifying marker the character stays hidden. Deleting a block keeps its marker, hiding even late arrivals without passing them to the previous block. Deleted characters can still serve as insertion parents. No replica knows when all others have stopped referring to them, so the sequence keeps them indefinitely.

**An index follows the sequence.** On the 500-block pages of QA-01 and QA-03, reading one block should visit only its text and any text joined to it. A doubly linked list records sequence order. Each element stores its owning marker and an integer label. Comparing two labels gives the order of the elements. Insertions take a midpoint label where possible. When a gap runs out, the index doubles the surrounding range until it can space the labels out again. Keeping each label `l` below `2^50` lets JavaScript represent the positions just before and after the element exactly as `4l + 1` and `4l + 3`.

Inserting or withdrawing a text marker reassigns the affected run up to the next text marker. Separate lists of markers and join points let the replica resolve joins without scanning characters.

**Join points.** Every join inserts a reference to the joined block, even between neighbours ([ADR-11](design.html#adr-11-joining-a-block-leaves-a-join-point-in-the-text-of-the-block-before)). Joining B to A leaves B's marker in place. Reading A expands B's text at that point, following nested joins. B's children appear in its place in the tree.

Replicas consider join points in ascending identity order. They skip a point if it lacks an owning text block, repeats a join of the same block or would make a block show its own text recursively. The replica reports the new point if it fails and any earlier points it invalidates. In either case [Editing](design.html#page-block-tree) rejects the incoming join.

Suppose A displays `sun`, then B's `flowerpot`, then `s`. Dividing B after `flower` gives the new block `pot` but leaves the final `s` in A. To split at the cursor, the client inserts another marker after the join point and joins the resulting `s` block to `pot`. The two blocks now read `sunflower` and `pots`. For nested joins the client works outwards, repeating this step wherever trailing content remains.

**Styles are marks.** As in Peritext, a mark applies or removes a style over a range. Concurrent insertions inside it inherit the style. Across join points the displayed characters can lie far apart in the sequence, so the adapter marks each contiguous run separately.

- Every mark starts before its first character. Bold, italic and strikethrough end before the next element or at the sequence end, so typing at the end extends them.
- Links and inline code end immediately after the last character and never expand. The replica checks that this anchor names a character, even if deleted.
- For each style the greatest mark identity decides whether it applies and, for links, which URL wins. Code blocks display plain text. Where inline code overlaps another style the adapter shows only code, preserving both marks without making Editing inspect every character on submission.

A read tracks active marks as it crosses anchors. The index caches the active set at block boundaries, updating it when marks change. A read can resume at the nearest cached boundary.

**The replica** in `replica.ts` applies operations in causal order, ignores duplicates and rejects missing references before making changes. Each block's content is a last-writer-wins register. The insertion or update with the greatest identity wins. Withdrawing a refused update restores the value with the greatest remaining ID.

A withdrawal must include all dependent edits. If a child insertion, mark, deletion or block reference would lose its target, the replica leaves the page unchanged. Overlapping deletions remain independent.

- The client adapter can read the visible tree with or without styled text, individual blocks, actual parents and sibling keys, character and join point identities, positions, text boundaries, mark anchors and the block displaying each joined text. The counter includes withdrawn edits so the client never reuses an identity.
- Editing checks placement, deletion through ancestors, which blocks remain present (including those visible through joins) and which text a new marker divides. The replica also reports skipped moves and joins.

**Siblings are ordered by a position key.** Fractional indexing in `keys.ts` gives each move a parent and a key, avoiding a separate list CRDT per parent. Marker order breaks ties. Divisions normally reuse the original key, so concurrent divisions follow text order (US-06). Enter at the start inserts an empty block before the original, preserving its type, text and comment threads (US-07, US-09).

- Between equal keys, an insertion can reuse the key if its marker fits between the two markers. Otherwise, as for a move there, the smaller group of tied siblings first moves to distinct keys, one operation each.
- A division inside joined text from earlier in the sequence needs a distinct key to place the new block after the one being divided.
- A concurrent move can leave a division at the old position. Concurrent group moves or pastes can interleave blocks. Repeated insertions in one gap lengthen keys. The smallest possible key is reserved so an earlier key always exists.

**The tree** in `tree.ts` logs insertions and moves by identity. To apply a late move, it undoes later entries, applies the move, then replays those entries. Withdrawal uses the same replay. The greatest effective identity determines placement. The tree skips and reports moves that would create cycles. Deletion marks the block and hides its descendants without changing placement. Until all replicas can confirm which moves they hold, the log must retain every move.

**Identities.** Editing numbers replicas per page and records each number's owner. One write per new replica keeps IDs short throughout the log and snapshots. The same user can resume that replica, even after a restart, if its last `seq` is within the log.

Before each operation the replica advances its Lamport counter past every counter it has seen. IDs sort by counter, then by replica number. This gives moves their timestamps and defines the greater identity in QA-05 independently of log order. An insertion shares its ID with the first element it creates. A block takes its marker's ID. A run of text uses consecutive counters, one per Unicode code point. A flag emoji can therefore take several counters.

Editing expects the connection's replica number and a fresh counter. Otherwise it checks the log. It acknowledges an identical retry again, refuses an unknown ID and closes the connection if the same ID names a different operation.

**The operations** in `protocol.ts` insert, update, move, delete or join a block, insert a run of text, delete ranges of character IDs, or set a mark. Block insertion specifies both a sequence position and a tree position. New block types can reuse these operations (QA-09).

Update replaces the whole content. Independent changes to several properties would need a generic per-property operation. A concurrent update to a joined block has no visible effect (QA-05).

Each logged operation carries its protocol version. Messages and encoders use version 2, which introduced marks and join points. The log decoder upgrades version 1 except for joins. Removing a marker and inserting a join point can put concurrent text in different places. Editing only began logging in version 2.

**The messages** travel as JSON over the page's WebSocket.

| From | Message | What it carries |
|---|---|---|
| Client | Join session | Protocol version and, on rejoin, replica number and last `seq`. Must be the first message and sent only once. |
| Client | Submit edit | One locally applied operation |
| Client | Leave session | No payload |
| Client | Ping | No payload. Editing replies immediately. |
| Editing | Session Joined | Replica number and latest `seq`. A new replica gets a snapshot through that entry. If resume fails, the client starts afresh and loses pending edits absent from the log. |
| Editing | Ack | Operation ID and log `seq` |
| Editing | Refused | IDs of the refused edit and its queued dependants, with reason `invalid` or `forbidden` |
| Editing | Relayed | Operation and `seq`. On resume, replay includes the client's own edits and acknowledges them. The client resubmits only those still pending. |
| Editing | Presence | All users on the page, without cursors, after catch-up and on each change |
| Editing | Session Closed | No payload. The page was deleted. |
| Editing | Page Tree Changed | No payload. The client reloads the [workspace tree](design.html#adr-13-editing-tells-the-open-sessions-of-a-workspace-that-its-page-tree-changed). |
| Editing | Pong | No payload |

Application close codes work across protocol versions.

| Code | When Editing closes the connection | Client response |
|---|---|---|
| 4400 or 4426 | Malformed message or unsupported version, respectively | Reload once, then show an upgrade message. Treat unknown codes from 4000 to 4999 as 4400. |
| 4403 | Missing page or no read access | Leave the page. |
| 4409 | Another connection took over this replica | Stop reconnecting. |
| 4503 | Page unavailable, failed role check, queue overflow or failed append (except a duplicate sub-page claim, which Editing refuses) | Rejoin after a delay. |

Ping and Pong let the client detect silence without writing to the log. The [Editing service](#editing-service) also sends WebSocket ping frames every 15 s to detect lost clients. Browsers answer automatically.

**Encoding.** Encoders validate with the decoders in `codec.ts` and write fields in a fixed order. Decoders reject missing or extra fields, invalid values, keys, references and mark boundaries. Text excludes unpaired surrogates, line and paragraph separators and control characters except tabs and line feeds. Links require HTTP or HTTPS, a host name or four-part decimal IPv4 address and a port no higher than 65535. Editing sets `maxPayload` to 1 MiB for incoming messages. Tests round-trip messages, vary fields at every level and pin the stored JSON for operations and block contents.

**Tests of the sequence.** With two or three replicas, every causal delivery order must preserve each concurrent passage, keep simultaneous divisions in text order and hide typing at both ends of a deleted block.

**Tests of the tree.** Equal keys follow marker order even when IDs disagree. Of two concurrent moves of one block, the greater ID wins. In a cycle of two or three blocks the tree skips the move with the greatest ID and reports it regardless of arrival order. Withdrawing the conflicting move restores it. A block moved into a deleted subtree disappears, while one moved out survives. Editing refuses moves out after deletion.

**Tests of the replica.** For every delivery order, `replica.test.ts` checks the same tree, content, text and styles against the examples in ADR-01, ADR-11 and US-08.

- Deleting across a concurrent division removes characters from both parts. Deleted text stays absent at a join point. Text typed under a deleted ancestor stays hidden. Concurrent updates retain the greater ID.
- One replica divides "one two three four" before "two" and then before "three". Another divides the original before "four". Both end up with four blocks in word order.
- A division inside joined text leaves concurrent typing after the join point in the first part. Splitting at the cursor takes an extra block per trailing segment, even with nested joins or another join point next. Text joined from earlier in the sequence needs a fresh key for the second part.
- Children appear in a joined block's place but keep it as their parent. The joined block remains among its own parent's children.
- Both delivery orders report a move that closes a cycle. Duplicate joins show the text once. Competing or cyclic joins report the greater ID. A join after a leading page block has no owner and is reported. Each report includes only newly ineffective joins, even when one operation invalidates several.
- Missing references leave the page unchanged. The replica rejects reversed anchor requests and links ending after a marker.
- Withdrawing an update restores the value with the greatest remaining ID. Withdrawing text, block or join point insertions, moves and marks restores the prior page. Undoing a deletion restores all 150 000 characters in the large case and leaves overlapping deletions intact. Dangling insertions, anchors or block references prevent withdrawal.

**Tests of the styles.** Concurrent typing inherits bold inside and at the end, even at page end, but stays outside at the start and after links. Greater IDs settle competing URLs and simultaneous application and removal. Partial unlinking preserves the remaining URL. Styles survive anchor deletion, division and joining. Code blocks stay plain and overlapping inline code and bold retain both marks.

**Tests of random concurrent edits.** For QA-05, `convergence.test.ts` runs 1 000 reproducible seeds. Two to four clients start with two to four blocks, edit text and styles, divide, join, move, nest, update and delete blocks. They exchange JSON in causal order with delays and duplicates. Two additional replicas replay the history in different orders. The generator excludes page blocks and limits each mark to one run. The [Editing client](#editing-client) tests selections across joins.

All replicas could lose the same character and still agree. To detect that loss, the test assigns each typed character a unique code point. Using only sequence order from the replica, the test reconstructs ownership, moves, joins and deletions from the operations. Every replica must agree on the displayed page and show each surviving character exactly once. The test checks join reports immediately because a later division can reactivate a skipped join in this simulation, which allows joins that Editing would refuse.

With at least 1 000 runs, the suite fails unless it covers cycles, ineffective joins, joins to later text and divisions inside joined text with a trailing segment. It must also cover both deletion outcomes. Joined text disappears when its host is deleted but survives deletion of its former parent. Replay a failure with `CONVERGENCE_SEED=<seed> CONVERGENCE_RUNS=1 npm test -w packages/crdt`.
