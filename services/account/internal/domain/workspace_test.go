package domain_test

import (
	"errors"
	"testing"

	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

func TestCreateWorkspaceRejectsInvalidNames(t *testing.T) {
	t.Parallel()
	email, err := domain.NewEmail("alice@example.com")
	if err != nil {
		t.Fatal(err)
	}
	hash, err := domain.NewPasswordHash("encoded-hash")
	if err != nil {
		t.Fatal(err)
	}
	user, _, err := domain.RegisterUser("user-id", email, hash, domain.PersonName{})
	if err != nil {
		t.Fatal(err)
	}

	// PostgreSQL keeps no NUL in a text column.
	// The same blanks as the pattern of WorkspaceName in api/openapi.yaml.
	for _, name := range []string{"", " \t\n\u00a0", "\u0085", "\ufeff", "Lab\x00notes"} {
		workspace, event, err := user.CreateWorkspace("workspace-id", name)
		if !errors.Is(err, domain.ErrInvalidWorkspaceName) || workspace != nil || event != (domain.WorkspaceCreated{}) {
			t.Fatalf("CreateWorkspace with name %q returned (%v, %+v, %v)", name, workspace, event, err)
		}
	}
}

func research(t *testing.T, deleted bool) *domain.Workspace {
	t.Helper()
	name, err := domain.NewWorkspaceName("Research")
	if err != nil {
		t.Fatal(err)
	}
	return domain.RestoreWorkspace("workspace-id", name, deleted)
}

func TestRenameAWorkspace(t *testing.T) {
	t.Parallel()
	workspace := research(t, false)
	name, err := domain.NewWorkspaceName("Lab notes")
	if err != nil {
		t.Fatal(err)
	}
	renamed, err := workspace.Rename(name)
	if err != nil || workspace.Name() != name || renamed != (domain.WorkspaceRenamed{WorkspaceID: "workspace-id", Name: name}) {
		t.Fatalf("Rename = (%+v, %v), name %q, want Workspace Renamed to Lab notes", renamed, err, workspace.Name())
	}
}

func TestRenameRefusesANameThatWasNeverChecked(t *testing.T) {
	t.Parallel()
	workspace := research(t, false)
	if renamed, err := workspace.Rename(domain.WorkspaceName{}); !errors.Is(err, domain.ErrInvalidWorkspaceName) || renamed != (domain.WorkspaceRenamed{}) || workspace.Name().String() != "Research" {
		t.Fatalf("Rename = (%+v, %v), name %q, want ErrInvalidWorkspaceName and the name unchanged", renamed, err, workspace.Name())
	}
}

func TestDeleteAWorkspace(t *testing.T) {
	t.Parallel()
	workspace := research(t, false)
	deleted, err := workspace.Delete()
	if err != nil || deleted != (domain.WorkspaceDeleted{WorkspaceID: "workspace-id"}) || !workspace.Deleted() {
		t.Fatalf("Delete = (%+v, %v), deleted %v, want Workspace Deleted of the workspace", deleted, err, workspace.Deleted())
	}
}

func TestADeletedWorkspaceAcceptsNoFurtherCommand(t *testing.T) {
	t.Parallel()
	name, err := domain.NewWorkspaceName("Lab notes")
	if err != nil {
		t.Fatal(err)
	}
	workspace := research(t, true)
	if renamed, err := workspace.Rename(name); !errors.Is(err, domain.ErrWorkspaceDeleted) || renamed != (domain.WorkspaceRenamed{}) || workspace.Name().String() != "Research" {
		t.Errorf("Rename = (%+v, %v), name %q, want ErrWorkspaceDeleted and the name unchanged", renamed, err, workspace.Name())
	}
	if deleted, err := workspace.Delete(); !errors.Is(err, domain.ErrWorkspaceDeleted) || deleted != (domain.WorkspaceDeleted{}) {
		t.Errorf("Delete = (%+v, %v), want ErrWorkspaceDeleted", deleted, err)
	}
}
