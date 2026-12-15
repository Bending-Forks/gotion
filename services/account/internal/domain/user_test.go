package domain_test

import (
	"errors"
	"strings"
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
	return domain.RestoreUser("alice", email, hash, domain.PersonName{}, main)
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

func TestANameIsTrimmedAndMayBeEmpty(t *testing.T) {
	t.Parallel()
	for _, c := range []struct{ first, last, wantFirst, wantLast string }{
		{" Alice ", "\tLiddell\ufeff", "Alice", "Liddell"},
		{"", "", "", ""},
		{"   ", "Liddell", "", "Liddell"},
		{strings.Repeat("é", 100), "", strings.Repeat("é", 100), ""},
	} {
		name, err := domain.NewPersonName(c.first, c.last)
		if err != nil || name.First() != c.wantFirst || name.Last() != c.wantLast {
			t.Errorf("NewPersonName(%q, %q) = (%q, %q), %v; want (%q, %q)", c.first, c.last, name.First(), name.Last(), err, c.wantFirst, c.wantLast)
		}
	}
}

func TestANameIsRefusedWhenTooLongOrWithControlCharacters(t *testing.T) {
	t.Parallel()
	for _, c := range []struct{ first, last string }{
		{strings.Repeat("a", 101), ""},
		{"", strings.Repeat("a", 101)},
		{"Al\nice", ""},
		{"", "Lid\x00dell"},
		{"\xff", ""},
	} {
		if _, err := domain.NewPersonName(c.first, c.last); !errors.Is(err, domain.ErrInvalidPersonName) {
			t.Errorf("NewPersonName(%q, %q) = %v; want ErrInvalidPersonName", c.first, c.last, err)
		}
	}
}

func TestARegisteredUserKeepsTheirName(t *testing.T) {
	t.Parallel()
	email, _ := domain.NewEmail("alice@example.com")
	hash, _ := domain.NewPasswordHash("encoded-hash")
	name, _ := domain.NewPersonName("Alice", "Liddell")
	user, _, err := domain.RegisterUser("alice", email, hash, name)
	if err != nil || user.Name() != name {
		t.Fatalf("RegisterUser = %+v, %v; want the name %+v", user, err, name)
	}
}

func TestChangingTheNameReplacesIt(t *testing.T) {
	t.Parallel()
	user := alice(t, "research")
	name, _ := domain.NewPersonName("Alice", "")
	user.ChangeName(name)
	if user.Name() != name || user.MainWorkspace() != "research" {
		t.Fatalf("name %+v, main %q; want %+v and main unchanged", user.Name(), user.MainWorkspace(), name)
	}
}
