package app_test

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

// people holds Alice, Bob and Carol; Alice has opened research.
func people(t *testing.T) userStore {
	t.Helper()
	users := userStore{}
	for _, id := range []domain.UserID{"alice", "bob", "carol"} {
		email, err := domain.NewEmail(string(id) + "@example.com")
		if err != nil {
			t.Fatal(err)
		}
		hash, _ := domain.NewPasswordHash("encoded-hash")
		users[id] = domain.RestoreUser(id, email, hash, domain.PersonName{}, "")
	}
	users["alice"] = domain.RestoreUser("alice", users["alice"].Email(), users["alice"].PasswordHash(), domain.PersonName{}, "research")
	return users
}

func (s userStore) Among(_ context.Context, ids []domain.UserID) ([]*domain.User, error) {
	var found []*domain.User
	for _, id := range ids {
		if user, ok := s[id]; ok {
			found = append(found, user)
		}
	}
	return found, nil
}

// fellows is a Membership where reader shares a workspace with the users of the map, or that fails with err.
type fellows struct {
	of    map[domain.UserID][]domain.UserID
	err   error
	asked [][]domain.UserID
}

func (f *fellows) FellowsAmong(_ context.Context, user domain.UserID, among []domain.UserID) ([]domain.UserID, error) {
	f.asked = append(f.asked, among)
	if f.err != nil {
		return nil, f.err
	}
	return f.of[user], nil
}

func ids(users []*domain.User) []domain.UserID {
	found := make([]domain.UserID, len(users))
	for i, u := range users {
		found[i] = u.ID()
	}
	return found
}

func TestAUserReadsTheirOwnProfileWithoutAskingMembership(t *testing.T) {
	t.Parallel()
	membership := &fellows{}
	got, err := app.NewProfiles(people(t), membership).Handle(t.Context(), "alice", []domain.UserID{"alice"})
	if err != nil || !slices.Equal(ids(got), []domain.UserID{"alice"}) || len(membership.asked) != 0 {
		t.Fatalf("Profiles = %v, %v, Membership asked %v; want Alice alone and no question", ids(got), err, membership.asked)
	}
}

func TestAUserReadsOnlyTheProfilesOfTheirFellowsAmongThoseAsked(t *testing.T) {
	t.Parallel()
	// Membership answers Dave, whom nobody asked for, too: he is left out
	membership := &fellows{of: map[domain.UserID][]domain.UserID{"alice": {"bob", "dave"}}}
	got, err := app.NewProfiles(people(t), membership).Handle(t.Context(), "alice", []domain.UserID{"carol", "alice", "bob", "bob"})
	if err != nil || !slices.Equal(ids(got), []domain.UserID{"alice", "bob"}) {
		t.Fatalf("Profiles = %v, %v; want Alice and Bob", ids(got), err)
	}
	if want := [][]domain.UserID{{"carol", "bob"}}; !slices.EqualFunc(membership.asked, want, slices.Equal) {
		t.Errorf("Membership asked %v; want %v, once each and without Alice", membership.asked, want)
	}
}

func TestProfilesAreUnavailableWhenMembershipDoesNotAnswer(t *testing.T) {
	t.Parallel()
	membership := &fellows{err: app.ErrUnavailable}
	if got, err := app.NewProfiles(people(t), membership).Handle(t.Context(), "alice", []domain.UserID{"bob"}); !errors.Is(err, app.ErrUnavailable) || got != nil {
		t.Fatalf("Profiles = %v, %v; want ErrUnavailable", ids(got), err)
	}
}

// inLock is a UserTransactor that records the users it locked.
type inLock struct{ locked []domain.UserID }

func (l *inLock) WithUser(ctx context.Context, user domain.UserID, fn func(ctx context.Context) error) error {
	l.locked = append(l.locked, user)
	return fn(ctx)
}

func TestChangingTheNameKeepsTheRestOfTheUser(t *testing.T) {
	t.Parallel()
	users, tx := people(t), &inLock{}
	user, err := app.NewChangeName(users, tx).Handle(t.Context(), "alice", " Alice ", "Liddell")
	if err != nil || user.Name().First() != "Alice" || user.Name().Last() != "Liddell" {
		t.Fatalf("ChangeName = %+v, %v; want Alice Liddell", user, err)
	}
	stored := users["alice"]
	if stored.Name() != user.Name() || stored.MainWorkspace() != "research" || !slices.Equal(tx.locked, []domain.UserID{"alice"}) {
		t.Errorf("stored name %+v, main %q, locked %v; want the name saved under the lock of Alice, main unchanged", stored.Name(), stored.MainWorkspace(), tx.locked)
	}
}

func TestAnInvalidNameChangesNothing(t *testing.T) {
	t.Parallel()
	users := people(t)
	if _, err := app.NewChangeName(users, &inLock{}).Handle(t.Context(), "alice", "Al\nice", ""); !errors.Is(err, domain.ErrInvalidPersonName) || users["alice"].Name() != (domain.PersonName{}) {
		t.Fatalf("ChangeName = %v, name %+v; want ErrInvalidPersonName and no name", err, users["alice"].Name())
	}
}

func TestRegistrationKeepsTheName(t *testing.T) {
	t.Parallel()
	users := userStore{}
	registered, err := app.NewRegister(users, users, &passwordHasher{}).Handle(t.Context(), "alice@example.com", "a valid password", "Alice", " Liddell")
	if err != nil {
		t.Fatal(err)
	}
	if name := users[registered.UserID].Name(); name.First() != "Alice" || name.Last() != "Liddell" {
		t.Fatalf("registered name %+v; want Alice Liddell", name)
	}
}

func TestRegistrationWithAnInvalidNameHashesNothing(t *testing.T) {
	t.Parallel()
	users, hasher := userStore{}, &passwordHasher{}
	if _, err := app.NewRegister(users, users, hasher).Handle(t.Context(), "alice@example.com", "a valid password", "", "Lid\x00dell"); !errors.Is(err, domain.ErrInvalidPersonName) || len(users) != 0 || hasher.calls != 0 {
		t.Fatalf("Register = %v, %d users, %d hashes; want ErrInvalidPersonName and nothing done", err, len(users), hasher.calls)
	}
}
