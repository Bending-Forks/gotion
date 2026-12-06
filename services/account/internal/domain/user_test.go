package domain_test

import (
	"errors"
	"testing"

	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

// alice has opened main, or no workspace when it is empty.
func alice(t *testing.T, main domain.WorkspaceID) *domain.User {
	t.Helper()
	email, err := domain.NewEmail("alice@example.com")
	if err != nil {
		t.Fatal(err)
	}
	hash, err := domain.NewPasswordHash("encoded-hash")
	if err != nil {
		t.Fatal(err)
	}
	return domain.RestoreUser("alice", email, hash, main)
}

func TestOpeningAWorkspaceMakesItTheMainWorkspace(t *testing.T) {
	t.Parallel()
	user := alice(t, "teaching")
	changed, err := user.OpenWorkspace(research(t, false))
	if err != nil || user.MainWorkspace() != "workspace-id" || changed != (domain.MainWorkspaceChanged{UserID: "alice", MainWorkspaceID: "workspace-id"}) {
		t.Fatalf("OpenWorkspace = (%+v, %v), main %q, want Main Workspace Changed to the workspace", changed, err, user.MainWorkspace())
	}
}

func TestADeletedWorkspaceCannotBeOpened(t *testing.T) {
	t.Parallel()
	user := alice(t, "teaching")
	if changed, err := user.OpenWorkspace(research(t, true)); !errors.Is(err, domain.ErrWorkspaceDeleted) || changed != (domain.MainWorkspaceChanged{}) || user.MainWorkspace() != "teaching" {
		t.Fatalf("OpenWorkspace = (%+v, %v), main %q, want ErrWorkspaceDeleted and main unchanged", changed, err, user.MainWorkspace())
	}
}

func TestLosingTheMainWorkspaceClearsIt(t *testing.T) {
	t.Parallel()
	user := alice(t, "research")
	changed, ok := user.LoseWorkspace("research")
	if !ok || user.MainWorkspace() != "" || changed != (domain.MainWorkspaceChanged{UserID: "alice"}) {
		t.Fatalf("LoseWorkspace = (%+v, %v), main %q, want Main Workspace Changed to none", changed, ok, user.MainWorkspace())
	}
}

func TestLosingAnotherWorkspaceKeepsTheMainOne(t *testing.T) {
	t.Parallel()
	for _, main := range []domain.WorkspaceID{"teaching", ""} {
		user := alice(t, main)
		if changed, ok := user.LoseWorkspace("research"); ok || changed != (domain.MainWorkspaceChanged{}) || user.MainWorkspace() != main {
			t.Errorf("main %q: LoseWorkspace = (%+v, %v), main now %q, want no change", main, changed, ok, user.MainWorkspace())
		}
	}
}
