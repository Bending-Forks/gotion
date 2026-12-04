package app_test

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/Bending-Forks/gotion/services/notification/internal/app"
	"github.com/Bending-Forks/gotion/services/notification/internal/domain"
)

type notifications struct {
	saved    []*domain.Notification
	err      error
	advanced []domain.NotificationID
}

func (r *notifications) Save(_ context.Context, n *domain.Notification) error {
	if r.err != nil {
		return r.err
	}
	r.saved = append(r.saved, n)
	return nil
}

// Of returns the notifications of recipient, the last saved first.
func (r *notifications) Of(_ context.Context, recipient domain.UserID) ([]*domain.Notification, error) {
	if r.err != nil {
		return nil, r.err
	}
	var found []*domain.Notification
	for _, n := range slices.Backward(r.saved) {
		if n.Recipient() == recipient {
			found = append(found, domain.Restore(n.ID(), n.Recipient(), n.Subject(), n.Status()))
		}
	}
	return found, nil
}

func (r *notifications) Find(_ context.Context, id domain.NotificationID) (*domain.Notification, error) {
	if r.err != nil {
		return nil, r.err
	}
	for _, n := range r.saved {
		if n.ID() == id {
			return domain.Restore(n.ID(), n.Recipient(), n.Subject(), n.Status()), nil
		}
	}
	return nil, domain.ErrNotificationNotFound
}

func (r *notifications) Advance(_ context.Context, n *domain.Notification) error {
	for i, kept := range r.saved {
		if kept.ID() == n.ID() && kept.Status() < n.Status() {
			r.saved[i] = domain.Restore(n.ID(), n.Recipient(), n.Subject(), n.Status())
		}
	}
	r.advanced = append(r.advanced, n.ID())
	return nil
}

func recipients(saved []*domain.Notification) []domain.UserID {
	var users []domain.UserID
	for _, n := range saved {
		users = append(users, n.Recipient())
	}
	return users
}

func TestRaiseNotification(t *testing.T) {
	t.Parallel()
	mention := domain.NewMention("research", "page", "thread", "comment", "alice")
	cases := []struct {
		name       string
		recipients []domain.UserID
		subject    domain.Subject
		want       []domain.UserID
	}{
		{"the invitee is told of the invitation", []domain.UserID{"bob"}, domain.NewInvitation("research", "alice"), []domain.UserID{"bob"}},
		{"every mentioned user is told of the mention", []domain.UserID{"bob", "carol"}, mention, []domain.UserID{"bob", "carol"}},
		{"the author is not told of a mention of themselves", []domain.UserID{"alice", "bob"}, mention, []domain.UserID{"bob"}},
		{"a comment that mentions nobody raises nothing", nil, mention, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			repo := &notifications{}
			if err := app.NewRaiseNotification(repo).Handle(t.Context(), c.recipients, c.subject); err != nil {
				t.Fatal(err)
			}
			if got := recipients(repo.saved); !slices.Equal(got, c.want) {
				t.Fatalf("raised for %v, want %v", got, c.want)
			}
			ids := map[domain.NotificationID]bool{}
			for _, n := range repo.saved {
				if n.Subject() != c.subject || n.Status() != domain.Raised || n.ID() == "" || ids[n.ID()] {
					t.Fatalf("raised %s about %+v, %v: want a new identity, the subject and Raised", n.ID(), n.Subject(), n.Status())
				}
				ids[n.ID()] = true
			}
		})
	}
}

func TestRaiseNotificationReturnsTheErrorOfTheRepository(t *testing.T) {
	t.Parallel()
	down := errors.New("database down")
	err := app.NewRaiseNotification(&notifications{err: down}).Handle(t.Context(), []domain.UserID{"bob"}, domain.NewInvitation("research", "alice"))
	if !errors.Is(err, down) {
		t.Fatalf("got %v, want %v", err, down)
	}
}

func statuses(list []*domain.Notification) []domain.Status {
	var got []domain.Status
	for _, n := range list {
		got = append(got, n.Status())
	}
	return got
}

func TestDeliverNotifications(t *testing.T) {
	t.Parallel()
	invitation := domain.NewInvitation("research", "alice")
	repo := &notifications{saved: []*domain.Notification{
		domain.Restore("n1", "bob", invitation, domain.Read),
		domain.Restore("n2", "carol", invitation, domain.Raised),
		domain.Restore("n3", "bob", invitation, domain.Delivered),
		domain.Restore("n4", "bob", invitation, domain.Raised),
	}}
	deliver := app.NewDeliverNotifications(repo)
	got, err := deliver.Handle(t.Context(), "bob")
	if err != nil {
		t.Fatal(err)
	}
	if want := []domain.Status{domain.Delivered, domain.Delivered, domain.Read}; !slices.Equal(statuses(got), want) || got[0].ID() != "n4" {
		t.Fatalf("Bob got %v, starting with %s; want %v, the newest first", statuses(got), got[0].ID(), want)
	}
	if !slices.Equal(repo.advanced, []domain.NotificationID{"n4"}) {
		t.Fatalf("kept the status of %v, want only the raised notification of Bob", repo.advanced)
	}
	// Delivering again changes nothing.
	if _, err := deliver.Handle(t.Context(), "bob"); err != nil || len(repo.advanced) != 1 {
		t.Fatalf("delivered again: %v, kept %v", err, repo.advanced)
	}
	if _, err := app.NewDeliverNotifications(&notifications{err: errors.New("database down")}).Handle(t.Context(), "bob"); err == nil {
		t.Fatal("the error of the repository was lost")
	}
}

func TestMarkAsRead(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		id   domain.NotificationID
		by   domain.UserID
		err  error
		want domain.Status
	}{
		{"the recipient reads it", "n1", "bob", nil, domain.Read},
		{"someone else may not", "n1", "alice", domain.ErrNotRecipient, domain.Delivered},
		{"a notification that does not exist", "n2", "bob", domain.ErrNotificationNotFound, domain.Delivered},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			repo := &notifications{saved: []*domain.Notification{domain.Restore("n1", "bob", domain.NewInvitation("research", "alice"), domain.Delivered)}}
			if err := app.NewMarkAsRead(repo).Handle(t.Context(), c.id, c.by); !errors.Is(err, c.err) {
				t.Fatalf("got %v, want %v", err, c.err)
			}
			if got := repo.saved[0].Status(); got != c.want {
				t.Fatalf("status %v, want %v", got, c.want)
			}
		})
	}
}
