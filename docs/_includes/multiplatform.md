## Multiplatform

The backend runs on Go and Node.js ([ADR-04](design.html#adr-04-editing-runs-on-nodejs-with-the-crdt-of-the-client-the-other-services-on-go)). For a pull request ready for review, the [CI](devops.html#cicd) tests the affected modules on two versions of their runtime. The Dockerfiles pin the versions used to build and run the services.

| Component | Development and tests | Container image |
|---|---|---|
| Account, Membership, Discussion, Notification and the API gateway | `go.work` and each `go.mod` require Go 1.26.0 or later. CI also tests the latest stable Go release. | `services/go.Dockerfile` builds each service with Go 1.27.4 and `CGO_ENABLED=0`. The final distroless image runs the static binary as a non-root user. |
| Editing | The root `package.json` accepts Node.js `^24.15.0`. CI tests 24.15.0 and the latest release of the 24 series selected by `.nvmrc`. | `services/editing/Dockerfile` runs `services/editing/src/main.ts` on Node.js 24.22.3. |
| Web client | Vite and Vitest run on the same Node.js versions as Editing. | `client/web/Dockerfile` builds the React client with Vite on Node.js 24.22.3. nginx serves the static files and the browser runs the client. |

The Node.js range comes from two dependencies. Within the 24 series, jsdom, which the client tests use, requires at least 24.15.0. The Confluent Kafka client in Editing ships prebuilt native bindings up to Node.js 24. Building the binding from source would require a C and C++ toolchain.

Editing and the client import the same [CRDT package](#crdt-package). It exports `src/index.ts` directly. Vite bundles it for the browser and Node.js strips the types when loading it in Editing. The Editing image keeps the npm workspace link from `node_modules/@gotion/crdt` to `packages/crdt` and copies the sources there, since Node.js skips type stripping inside `node_modules`.

Editing and the CRDT package both run `tsc` with `noEmit` and `erasableSyntaxOnly` from `tsconfig.base.json`. Relative imports include the `.ts` extension and the compiler rejects constructs that need JavaScript generation, such as enums and constructor parameter properties. The CRDT build first checks the library without DOM or Node.js types (`tsconfig.lib.json`), then includes the tests with Node.js types (`tsconfig.json`). Both Editing and the CRDT package use `node:test`.
