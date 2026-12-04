// Package rest is the API of Membership: the strict server that oapi-codegen generates from api/openapi.yaml, and its handlers, which call the application services. So far it answers the queries of the other services.
package rest

//go:generate go tool oapi-codegen -config oapi-codegen.yaml ../../../api/openapi.yaml
