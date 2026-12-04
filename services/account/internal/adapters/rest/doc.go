// Package rest is the client API of Account and the queries it answers the other services: the strict server that oapi-codegen generates from api/openapi.yaml, and its handlers, which call the application services.
package rest

//go:generate go tool oapi-codegen -config oapi-codegen.yaml ../../../api/openapi.yaml
