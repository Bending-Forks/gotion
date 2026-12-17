## Multiplatform

The backend runs on Go and Node.js ([ADR-04](design.html#adr-04-editing-runs-on-nodejs-with-the-crdt-of-the-client-the-other-services-on-go)). [Pipeline design](devops.html#pipeline-design) sets the CI runtime matrix across pull requests. The Dockerfiles pin the versions used to build and run the services ([Containerization](devops.html#containerization)).

| Component | Development and tests | Container image |
|---|---|---|
| Account, Membership, Discussion, Notification and the API gateway | `go.work` and each `go.mod` require Go 1.26.0 or later. | `services/go.Dockerfile` builds a static binary with `CGO_ENABLED=0` on a pinned Go image kept current by Renovate. |
| Editing | The root `package.json` accepts Node.js `^24.15.0`; `.nvmrc` selects the 24 series. | `services/editing/Dockerfile` runs `services/editing/src/main.ts` on a pinned Node.js 24 image. |
| Web client | Vite and Vitest run on the same Node.js 24 range as Editing. | `client/web/Dockerfile` builds the React client with Vite on the same pinned Node.js 24 image; the browser runs the client. |

The Node.js range comes from two dependencies. Within the 24 series, jsdom, which the client tests use, requires at least 24.15.0. The Confluent Kafka client in Editing ships prebuilt native bindings up to Node.js 24. Building the binding from source would require a C and C++ toolchain.

Editing and the client import the same [CRDT package](#crdt-package). It exports `src/index.ts` directly. Vite bundles it for the browser and Node.js strips the types when loading it in Editing. The Editing image keeps the npm workspace link from `node_modules/@gotion/crdt` to `packages/crdt` and copies the sources there, since Node.js skips type stripping inside `node_modules`.

All three TypeScript workspaces inherit `noEmit` and `erasableSyntaxOnly` from `tsconfig.base.json`, so relative imports include the `.ts` extension and the compiler rejects constructs that need JavaScript generation, such as enums and constructor parameter properties. This lets Node.js run Editing and the CRDT package directly with type stripping while Vite bundles the client. The CRDT build first checks the library without DOM or Node.js types (`tsconfig.lib.json`), then includes the tests with Node.js types (`tsconfig.json`).
