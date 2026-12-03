# Web client

- From the root of the repository: `npm run build -w client/web` checks the types and builds with Vite, `npm test -w client/web` runs the tests on Vitest, `npm run dev -w client/web` starts it. Until the real gateway exists, `npm run fake-gateway -w client/web` serves a fake one for development and the tests; `npm run check:bundle -w client/web` fails if the build would load anything from another domain (BR-01). `docker build -f client/web/Dockerfile .` builds the image: the output of Vite served by nginx, which answers every path that is no file with `index.html` (`nginx.conf`).
- React with Vite, laid out like Notion but only for the user stories.
- The BlockNote editor with the schema of US-07 is in `src/editor/`, the only folder that imports BlockNote, together with the adapter to the CRDT of `@gotion/crdt` (`adapter.ts`). The adapter compares the editor with the replica after each change, so its tests mount a real BlockNote editor in jsdom, drive it with its commands and keyboard shortcuts (`_tiptapEditor.commands.keyboardShortcut`), and check that the replica then shows what the editor shows; a plain Backspace or Delete on a character is native input that the shortcuts do not run, so the tests delete a selection.
- The threads of a page are shown only on the page and on the blocks it holds: Discussion may still answer a thread on a block that is no longer in the page.
- The calls to the gateway are typed from the OpenAPI specifications of the services, and of the gateway for the Workspace directory, by `npm run generate -w client/web`.

## State

Sign-in and registration, the Workspace directory, the workspace with its sidebar, pages, settings and members. What has no client API yet, the page tree, the session, the threads and the notifications, shows empty. The outgoing half of the adapter turns the changes of the editor into operations applied first to the replica of the page; nothing uses it yet, since the incoming half, which applies the remote operations to the editor, and the session with Editing are still to come. The image, `Dockerfile` in this folder, serves the build with nginx.
