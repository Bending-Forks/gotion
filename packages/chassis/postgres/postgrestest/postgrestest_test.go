package postgrestest_test

import (
	"context"
	"os"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"

	"github.com/Bending-Forks/gotion/packages/chassis/postgres/postgrestest"
)

// Integration test against a real PostgreSQL: TEST_DATABASE_URL names a server where the test may create and drop a database.
func TestOpenGivesATestADatabaseOfItsOwnWithTheMigrationsApplied(t *testing.T) {
	server := os.Getenv("TEST_DATABASE_URL")
	if server == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	migrations := fstest.MapFS{"00001_notes.sql": {Data: []byte("-- +goose Up\nCREATE TABLE notes (id int);\n")}}
	var name string
	t.Run("a test", func(t *testing.T) {
		pool := postgrestest.Open(t, migrations)
		if err := pool.QueryRow(t.Context(), "SELECT current_database()").Scan(&name); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(t.Context(), "INSERT INTO notes VALUES (1)"); err != nil {
			t.Fatal(err)
		}
	})

	admin, err := pgx.Connect(t.Context(), server)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = admin.Close(context.WithoutCancel(t.Context())) })
	var exists bool
	if err := admin.QueryRow(t.Context(), "SELECT EXISTS (SELECT FROM pg_database WHERE datname = $1)", name).Scan(&exists); err != nil {
		t.Fatal(err)
	}
	if name == "" || exists {
		t.Fatalf("database %q of the test still exists after it", name)
	}
}
