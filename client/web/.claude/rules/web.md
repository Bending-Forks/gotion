# Web client

- From the root of the repository: `npm run build -w client/web` checks the types and builds with Vite, `npm test -w client/web` runs the tests on Vitest, `npm run dev -w client/web` starts it. `npm run fake-gateway -w client/web` serves a fake gateway, with the client API of Account and Membership, for development without the system and for the tests; it has no Editing, so there a page waits for its page tree, and the editor opens only on the whole system (`deploy/compose/`); `npm run check:bundle -w client/web` fails if the build would load anything from another domain (BR-01). `docker build -f client/web/Dockerfile .` builds the image: the output of Vite served by nginx, which answers every path that is no file with `index.html` (`nginx.conf`).
- `scripts/coverage.sh` measures the coverage of the client with Vitest and `@vitest/coverage-v8` (README, *Development environment*), leaving out the tests, the types of `src/api/generated/` and `src/testing.ts`: a helper the tests share goes there.
- React with Vite, laid out like Notion but only for the user stories. How the editor and the session of a page work, and why, is in *Editing client* of `docs/implementation.md`.
- The BlockNote editor with the schema of US-07 is in `src/editor/`, the only folder that imports BlockNote, together with the adapter to the CRDT of `@gotion/crdt` (`adapter.ts`). The adapter compares the editor with the replica after each change, so its tests mount a real BlockNote editor in jsdom, drive it with its commands and keyboard shortcuts (`_tiptapEditor.commands.keyboardShortcut`), and check that the replica then shows what the editor shows; a plain Backspace or Delete on a character is native input that the shortcuts do not run, so the tests delete a selection. The tests of the incoming half give the user a replica of their own (`open(writer, true)`) and deliver the operations of the writer with `receive`, which checks that the editor then shows what the replica shows and made no operation.
- Every editor of a page, in the app and in the tests, is created with the `schema` and the `extensions` of `src/editor/schema.ts`: the extensions remove the links whose URL the CRDT refuses (`isLinkUrl`), which no operation could carry. The tests of styles turn a style on at an empty cursor with `editor.toggleStyles`, since a keyboard shortcut there loses the stored mark in jsdom.
- `src/session.ts` holds the session of a page with Editing, and `src/measures.ts` sends its measures; they import nothing but `@gotion/crdt` and, as a type only, the generated types of Editing (`./api/generated/editing.ts`, with its extension for the `tsc` of Editing), with no React, no editor and no DOM type, since tests of Editing (`services/editing/src/adapters/client-session.test.ts`, `client-measures.test.ts`) run them on Node.js against the real adapters. Its timings are `SESSION_TIMING`, which tests replace with shorter ones; the tests of the page stub the global `WebSocket`.
- The threads of a page are shown only on the page and on the blocks it holds: Discussion may still answer a thread on a block that is no longer in the page.
- The calls to the gateway are typed from the OpenAPI specifications of the services, and of the gateway for the Workspace directory, by `npm run generate -w client/web`.

## State

- Sign-in and registration, the Workspace directory, with the creation of a workspace, and the workspace with its sidebar, pages, settings and members.

- The page tree (`src/pageTree.ts`): the layout of the workspace (`src/routes/Workspace.tsx`) reads it at every page the user opens, and again every second while it has no root page, draws the sidebar from it, gives the pages the id of the root page, and leaves the workspace when the tree answers 404 or the sign-in expired.

- Missing: the title, icon and cover of a page from the page tree in its view (`src/routes/Page.tsx`), where they live only in the view, and in its page block (`src/editor/PageBlock.tsx`), which shows Untitled.

- Missing: the threads of a page: the client does not call the client API of Discussion yet, so the comments show empty.

- Missing: the inbox: the client does not load the notifications yet.

- The adapter (`src/editor/adapter.ts`) turns the changes of the editor into operations applied first to the replica of the page, applies the remote operations to the replica and then to the editor, outside the undo history and with the cursor anchored to the characters of the CRDT, takes back the operations Editing refuses, and carries the styles both ways.

- The session of a page (`src/session.ts`) opens the editor on the snapshot, submits the operations of the user and gives the adapter those of the others, takes back a refused operation with those that build on it, keeps at most 100 operations in flight, sends a ping every 5 s and joins again with backoff, keeping the page read-only meanwhile, and tells whether a page block may open its sub-page (`opens`); the avatars come from the Presence, and after a 4403 the page leaves for its workspace or the first of the directory.

- The session times `render` and `ack` from the `beforeinput` of a typed character that the editor stamps (`timedInput` of `src/editor/Editor.tsx`), `remoteRender`, and `interactive` from the start of the navigation that `src/main.tsx` stamps, and the page sends them to Editing in batches with `MeasureSender` (`src/measures.ts`).

- The image, `Dockerfile` in this folder, serves the build with nginx.
