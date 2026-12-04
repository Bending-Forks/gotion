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
	user, _, err := domain.RegisterUser("user-id", email, hash)
	if err != nil {
		t.Fatal(err)
	}

	for _, name := range []string{"", " \t\n\u00a0"} {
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

func TestAnAdminRenamesAWorkspace(t *testing.T) {
	t.Parallel()
	workspace := research(t, false)
	name, err := domain.NewWorkspaceName("Lab notes")
	if err != nil {
		t.Fatal(err)
	}
	if err := workspace.Rename(domain.Admin, name); err != nil || workspace.Name() != name {
		t.Fatalf("Rename = %v, name %q, want the workspace named Lab notes", err, workspace.Name())
	}
}

func TestAnAdminDeletesAWorkspace(t *testing.T) {
	t.Parallel()
	workspace := research(t, false)
	deleted, err := workspace.Delete(domain.Admin)
	if err != nil || deleted != (domain.WorkspaceDeleted{WorkspaceID: "workspace-id"}) || !workspace.Deleted() {
		t.Fatalf("Delete = (%+v, %v), deleted %v, want Workspace Deleted of the workspace", deleted, err, workspace.Deleted())
	}
}

func TestWorkspaceAdministrationRefusals(t *testing.T) {
	t.Parallel()
	name, err := domain.NewWorkspaceName("Lab notes")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		rule    string
		role    domain.Role
		deleted bool
		want    error
	}{
		{"an Editor neither renames nor deletes", "Editor", false, domain.ErrNotAdmin},
		{"a Viewer neither renames nor deletes", "Viewer", false, domain.ErrNotAdmin},
		{"a deleted workspace accepts no further command", domain.Admin, true, domain.ErrWorkspaceDeleted},
	} {
		t.Run(tc.rule, func(t *testing.T) {
			t.Parallel()
			workspace := research(t, tc.deleted)
			if err := workspace.Rename(tc.role, name); !errors.Is(err, tc.want) || workspace.Name().String() != "Research" {
				t.Errorf("Rename = %v, name %q, want %v and the name unchanged", err, workspace.Name(), tc.want)
			}
			if event, err := workspace.Delete(tc.role); !errors.Is(err, tc.want) || event != (domain.WorkspaceDeleted{}) || workspace.Deleted() != tc.deleted {
				t.Errorf("Delete = (%+v, %v), want %v and the workspace unchanged", event, err, tc.want)
			}
		})
	}
}
