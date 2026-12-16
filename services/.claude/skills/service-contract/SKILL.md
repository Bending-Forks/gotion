---
name: service-contract
description: Write or change what a service shows to the others - its OpenAPI (client API and queries) or AsyncAPI (events) specification in `api/`, the consumer-driven contract examples in `api/contracts/<consumer>/`, the code generated from them, and the contract tests. Use it whenever a task touches a service's `api/` folder, or a request, response or event that crosses services.
---

# Service contracts

What a service shows to the others is its published language: shaped for its consumers and decoupled from its internal model, which can change freely behind it. The rules are in *Contracts* (`docs/_includes/microservices.md`) and ADR-08, the tests in *Contract tests* (`docs/_includes/testing.md`).

## Writing or changing a specification

1. Find who reads it: the context map (`docs/_includes/strategic-design.md`) and the table of each service under *Services* in `microservices.md` say which consumer uses which query or event.
2. Write it in the provider's `api/`: OpenAPI for REST, the client API and the queries (the queries carry their version in the path); AsyncAPI for the events, with the envelope shared by every service. Schemas are JSON Schema. Follow the layout the other services already use.
3. Expose what the consumers need, in terms they understand, never the tables or classes of the provider.
4. Before changing a message that exists, classify the change:
   - **compatible**, the version stays: adding an optional field;
   - **breaking**, a new version published next to the old one until every consumer has moved: removing or renaming a field, changing its type or its meaning. The paths under `api/contracts/` name the consumers to agree it with.
5. Generate again the code that comes from the specification (the tables in `docs/_includes/go-services.md`, `editing-service.md` and `editing-client.md` list the tools) and commit it: `go generate ./...` in a Go module, `npm run generate` in an npm workspace, in the consumers too. Never edit generated code by hand. The `generated` job of the CI generates everything again and fails on any difference.

## Contract examples

- The consumer writes them, in the provider's `api/contracts/<consumer>/`: one JSON example per interaction, either an event as the consumer reads it, in its whole envelope, or a query as `{"request": {"method", "path"}, "response": {"status", "body"}}`, the path with its query string. An answer the consumer tells apart by its status, such as the 404 of a user who is not a member, is an example of its own; an error is answered as a Problem, `application/problem+json`, any other body as `application/json`.
- An example holds only the fields the consumer reads, plus the envelope its router reads before the body, so it may leave out fields the schema requires; the message of the provider that contains it must validate against the schema. A field the provider doesn't publish is asked for as an optional field, a compatible change, and only then added to the example.
- The identities the scenarios seed match only themselves: Alice `0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10`, Bob `5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81`, Carol `8e9f0a1b-2c3d-4e5f-9a6b-7c8d9e0f1a2b`, the workspaces Research `7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f` and Archive `1f2e3d4c-5b6a-4789-8a0b-c1d2e3f4a5b6`, the page `1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d` (the list is in `contracttest` and in `contract-fixture.ts`). Any other identity stands for one the provider draws, such as the identifier of an event or of a new thread: it matches any UUID, the same wherever the example repeats it, such as the `aggregateId` and the identity of the aggregate in the body, and another for each other identity of the example. A time stands for any date-time; any other value must be equal, and an array must have as many items. Give each event an `eventId` of its own, since a consumer applies an identifier once.

## Contract tests

Each example is used twice:

- **Provider**: one test per service, `contract_test.go` at the root of a Go service and `src/adapters/contracts.test.ts` in Editing, runs a scenario that publishes each event of the service and checks every example of its `api/contracts/` against them, so a new example needs no new test as long as the scenario publishes its event. Every event of the type and version of an example must validate against the envelope and the schema of its body, and one of them must contain the example; no two events of the scenario share an `eventId`. A query example is replayed on the handler in memory (`httptest` in Go, `fastify.inject` in Editing), over a database seeded with its data; the response must have the status of the example, validate against the schema of that answer in `api/openapi.yaml` and contain the body of the example.
- **Consumer**: the event goes through the handlers that the service registers on the router of the chassis, for its type and version: through a real Kafka, or with `Deliver` of the router where the tests have no Kafka. A query example serves as a stub of the provider for the HTTP client, which answers only its method and path. Check what the application service receives, translated when there is an anticorruption layer.

The helpers: `contracttest` of the chassis in Go (`Examples`, `Published` with the events of `Outbox`, `Answered`, `Envelope`, `Stub`) and `Deliver` of its `consumer.Router`, `src/adapters/contract-fixture.ts` in Editing (`examples`, `mismatches`, `invalid`, `serve`).

A provider test that fails means a breaking change: fix the specification, or change the consumer and its example in the same PR. Never edit a consumer's example just to make the provider pass.
