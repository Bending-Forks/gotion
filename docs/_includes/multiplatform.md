## Multiplatform

The backend runs on Go and Node.js ([ADR-04](design.html#adr-04-editing-runs-on-nodejs-with-the-crdt-of-the-client-the-other-services-on-go)). [Pipeline design](devops.html#pipeline-design) defines the CI runtime matrix, and [Containerization](devops.html#containerization) covers the image layout.

| Component | Development and tests | Container image |
|---|---|---|
| Go services and API gateway | `go.work` and each `go.mod` require Go 1.26.0+. | `services/go.Dockerfile` builds a static binary (`CGO_ENABLED=0`) on a pinned Go image updated by Renovate. |
| Editing | `package.json` requires Node.js `^24.15.0`; `.nvmrc` pins the 24 series. | `services/editing/Dockerfile` runs `services/editing/src/main.ts` on a pinned Node.js 24 image. |
| Web client | Vite and Vitest share Editing's Node.js 24 range. | `client/web/Dockerfile` bundles the client for the browser with Vite on the same Node.js 24 image. |

Two dependencies bound the Node.js range. In the 24 series, jsdom (used by client tests) requires at least 24.15.0. Confluent's Kafka client ships prebuilt native bindings only up to Node.js 24, so staying on 24 avoids a C/C++ build toolchain.

Editing and the client share the [CRDT package](#crdt-package), which exports `src/index.ts` directly. Vite bundles it for the browser while Node.js strips its types in Editing. Because Node.js skips type stripping inside `node_modules`, Editing's image keeps the workspace symlink from `node_modules/@gotion/crdt` to `packages/crdt` and copies the sources there.

All three TypeScript workspaces inherit `noEmit` and `erasableSyntaxOnly` from `tsconfig.base.json`. Those options require `.ts` extensions on relative imports and reject emit-only syntax such as enums and constructor parameter properties. The CRDT build checks the library without DOM or Node.js types (`tsconfig.lib.json`), then the tests with Node.js types (`tsconfig.json`).
