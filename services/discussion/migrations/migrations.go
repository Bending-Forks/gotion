// Package migrations holds the goose migrations of the database of Discussion, embedded in the binary and run at start.
package migrations

import "embed"

//go:embed *.sql
var FS embed.FS
