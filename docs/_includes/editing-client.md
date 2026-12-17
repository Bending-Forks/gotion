### Editing client

The React client in `client/web/` loads [BlockNote](https://www.blocknotejs.org) when the user opens a page. The adapter in `src/editor/adapter.ts` translates between BlockNote's ProseMirror document and the local CRDT replica ([ADR-01](design.html#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations)). Only `src/editor/` imports BlockNote. We disabled its Yjs integration because the client and Editing both merge edits with `@gotion/crdt`.

| Component | Libraries | Purpose |
|---|---|---|
| Navigation and forms | React, React Router | Loaders and actions in `src/routes/` call the gateway. The workspace route keeps the sidebar mounted across page changes. |
| HTTP client | Browser `fetch`, `openapi-typescript` | `src/api/client.ts` calls `/v1/` on the same origin so the browser sends the sign-in cookie. `gen-api.mjs` generates types from the OpenAPI specifications. |
| Interface | shadcn, Base UI, Tailwind CSS, Lucide | `src/components/ui/` holds shared controls. Vite bundles styles, icons and IBM Plex Sans (BR-01). |
| Page editor | `@blocknote/core`, `@blocknote/react`, `@blocknote/ariakit`, Floating UI | `Editor.tsx` creates the editor with Gotion's schema. A Floating UI offset aligns the side menu with each block's first line. |
| Code blocks | Shiki | BlockNote uses Shiki's JavaScript engine for syntax highlighting. The first code block loads the bundled languages and themes. |
| Error reporting | `@sentry/react` | Sentry starts in development when `VITE_SENTRY_DSN` is set. Production builds omit it. |

**The interface.** Gotion follows Notion's layout for the features in the user stories. The sidebar contains the workspace switcher, inbox, workspace settings, member list, profile and page tree. Each page shows its cover, icon, title, blocks, open comment threads and avatars from the latest Presence message (US-08). The client polls for comments every 5 s while the page is open and for notifications every 15 s in a workspace. Search, trash, page history and templates are out of scope.

**Why BlockNote.** BlockNote supports nesting and all US-07 block types. The schema in `src/editor/schema.ts` keeps `paragraph`, `heading` (levels 1 to 6), bulleted, numbered and checklist items, and `codeBlock` with its language. Gotion adds `pageBlock`, a React block that stores a sub-page ID (QA-09). All three BlockNote packages use MPL-2.0 (BR-06).

**The adapter.** BlockNote identifies changed blocks. The adapter [compares their contents with the replica](#comparing-blocknote-slate-and-plain-prosemirror-behind-one-adapter) and maps new BlockNote IDs to CRDT IDs. Existing blocks use CRDT IDs directly.

![Local changes pass from BlockNote through the adapter to the replica and session. Incoming operations update the replica before the editor, outside local undo.]({{ '/assets/components-and-connectors/editor-adapter.svg' | relative_url }} "Editor adapter")

| Problem | How the adapter handles it |
|---|---|
| Identical characters | The cursor locates a new `a` in `aaa`. A longest common subsequence preserves IDs through Markdown shortcuts. Replacement text gets fresh IDs because a peer may have deleted the originals. |
| Large or invalid input | Paste, drop and adapter code normalise separators to line feeds and replace invalid characters with U+FFFD. Large edits use consecutive counters and split at the 1 MiB message limit. |
| Join or split | The selection before the change and cursor afterwards distinguish joins and splits from deletion and insertion. Trailing text keeps its IDs and concurrent edits. Deleting the next empty block from its menu at a block boundary can look like a join and bring concurrent typing into the first block. |
| Moves | Preserve the order of as many unselected siblings as possible to avoid overriding peers' moves. A split may move children because BlockNote puts them under the second half and the CRDT under the first. |
| Styles | Mark matching runs across line breaks, stopping at join points. Explicitly style the first character to match ProseMirror. Typing after inline code resets formatting. Applying code clears other styles. Concurrent styles survive in the replica but only code shows. Strip links outside HTTP and HTTPS to avoid protocol errors. |
| Remote edits | Use ProseMirror joins and splits where possible. Splitting a locally typed run could let undo rejoin it. Moves use deletion and insertion. Match text by character ID before updating marks. |
| Input methods | Buffer remote edits during composition. Poll every 50 ms in case the end event never arrives. The wait counts towards `remoteRender`. Reload on replay failure to avoid divergence. |
| Cursor and selection | Follow the nearest surviving character to the left or return to block start. Anchor selections at their first and last characters to exclude new boundary text. Offset conversion relies on undocumented schema details, so we pin BlockNote, `prosemirror-state` and `prosemirror-model`. |

**Undo.** ProseMirror adjusts local history as remote edits arrive. Restored text gets new IDs and can move relative to concurrent inserts. Undo can remove a peer's insertion inside the undone run or overwrite a concurrent property change. Moves and text relocation without split or join steps can invalidate earlier history.

**Page blocks.** Conversion replaces the block. Page blocks never join. The editor guards Delete where BlockNote could lose code or a sub-page. Deletion requires confirmation because it removes descendants and discussions. Undo and redo cannot restore that ID. Cutting leaves the block in place until a same-page paste moves it. Copies and cross-page pastes create links. Dragging moves unless the copy key is held.

**Cost.** Each local edit or remote batch compares text and styles across the page. The [sequence index](#crdt-package) limits subsequent reads to affected blocks. [Future works](conclusions.html#shortcuts-in-the-code) covers incremental comparison.

**The session.** `src/session.ts` implements the `@gotion/crdt` protocol over the browser's WebSocket. `src/measures.ts` sends timings via `fetch`. Both run independently of React and BlockNote, so Editing tests them against its adapters on Node.js.

![A resumed replica replays missed edits and resends outstanding operations. A new snapshot discards pending edits absent from the log.]({{ '/assets/components-and-connectors/reconnect.svg' | relative_url }} "Rejoining a page")

- **Opening and retrying.** Join session goes through the same-origin WebSocket. Incoming edits wait for the editor to attach. The page becomes read-only during reconnection. The client counts incoming messages between ping deadlines to tolerate background timer delays and clock changes ([ADR-10](design.html#adr-10-a-hash-of-the-page-picks-its-instance-of-editing)).
- **Submission.** The client caps unacknowledged sends at 100 to avoid overflowing the page queue on every retry. If splitting still leaves a message over 1 MiB, the client withdraws the change to prevent repeated 1009 closures.
- **Refusal.** Both sides use `buildsOn` to find dependent edits. `Adapter.withdraw` removes them with the refused edit, updates the view and [clears undo history](conclusions.html#shortcuts-in-the-code) to prevent double reversal.
- **Closure.** The [protocol](#crdt-package) lists the codes. Unexpected 1000 triggers a retry. A 4409 or Session Closed leaves a read-only notice. A 4400, 4426 or unreadable message triggers one reload. Recurrence before a ping reply prompts an upgrade because an older server may accept the join but reject the ping.
- **Lost access.** On 4403 the client refreshes the directory (US-02), then opens the current workspace's root, the first available workspace or the empty directory.
- **Leaving.** As acks arrive, the session sends any remaining edits, then Leave session. It gives up after 10 s without progress.
- **Timing.** The session times [Application Metrics](design.html#observability) with `performance.now`. Typing a character starts two timers at `beforeinput`. `render` ends at paint and `ack` when Editing acknowledges the keystroke's last operation. A zero-delay timer inside `requestAnimationFrame` approximates paint. The client excludes intervals when the tab was hidden and caps samples at 60 s. It sends batches with `keepalive` every 10 s, at 100 samples, when the tab hides or when the user leaves. Failed batches are dropped.
- **Page tree.** The client refreshes the [tree](design.html#editing-1) when a workspace or page opens, on every join and on Page Tree Changed. It discards stale responses and keeps the previous tree if a read fails. A 404 triggers the same directory check as 4403, but the client stays put if the directory still lists the workspace. Until a new workspace has a root page, the client retries every second. The sidebar lists children by title and shows only pages reachable from the root.
- **Page metadata.** The page header and page blocks read titles, icons and covers from the tree. The header stays read-only until the latest metadata arrives for that page visit. This prevents a cached value from overwriting a newer edit. Each page has a queue that sends one *Set title, icon, cover* request at a time and combines pending changes. A successful save updates all local copies of the tree. A refused save shows an alert until the user leaves. Cover requests omit the `Referer` header.
- **Opening sub-pages.** The user can follow a page block only while connected, once the adapter has applied all incoming edits and the replica still shows the block. For a new local block the client also waits for its ack. Editing creates the sub-page before acknowledging the block, so opening it earlier risks a 4403.
- **Development.** Vite proxies HTTP requests and WebSocket upgrades under `/v1` to the gateway.

**Workspace export (BR-03).** The editor supports Markdown formatting (bold, italic, strikethrough, inline code and links). It omits BlockNote's colours and text alignment. When an Admin selects *Download Markdown* in Settings, [Editing](#editing-service) builds the files on demand. The client fetches the ZIP through the gateway and buffers the entire archive as a `Blob` before offering it for download. Errors appear beside the button. Leaving Settings cancels the request.

**Tests.**

- [Browser tests](#browser-tests) use Playwright to check convergence, cursor position, focus, composition and undo during concurrent editing.
- The schema test allows only the US-07 blocks and the page block. It checks each type's fields and limits formatting to styles Markdown can express.
- Local adapter tests drive BlockNote in jsdom with commands, keystrokes and clipboard events. They cover typing, splits, joins, moves, styles, links, text and block pastes, invalid characters, long pastes and page blocks. They check the operations and compare the editor with the replica, including styles. Refusal tests check the editor, cursor and undo history after withdrawal.
- Remote adapter tests deliver another replica's operations during selection, typing, composition and undo. They cover changes to text, styles and block structure, including moves, splits and joins. After each delivery the editor must match the replica, including styles, without emitting new operations.
- Session tests use a fake WebSocket and timers. They cover snapshots, edits queued before attachment, Presence, tree refreshes, refusals, oversized messages, the 100-operation limit, reconnection, resubmission, backoff, close codes and Leave session. Heartbeat tests delay timers by a minute and move the clock backwards.
- Page tests use a fake WebSocket to check initial content, typing, avatars, read-only mode during reconnection, navigation after 4403 and reloads. They also check metadata in the header, sidebar and page blocks after stale reads, queued writes and refused saves.
