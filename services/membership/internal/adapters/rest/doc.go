// Package rest is the API of Membership: the strict server that oapi-codegen generates from api/openapi.yaml, and its handlers, which call the application services. It answers the queries of the other services under /internal/v1, and under /v1 the members of a workspace, Change member role, Remove member and Leave workspace; the invitations are still missing.
package rest

//go:generate go tool oapi-codegen -config oapi-codegen.yaml ../../../api/openapi.yaml
