// Package migrations holds the goose migrations of the database of Notification, embedded in the binary and run at start.
package migrations

import "embed"

//go:embed *.sql
var FS embed.FS
