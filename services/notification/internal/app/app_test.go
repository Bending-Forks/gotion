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
	saved []*domain.Notification
	err   error
}

func (r *notifications) Save(_ context.Context, n *domain.Notification) error {
	if r.err != nil {
		return r.err
	}
	r.saved = append(r.saved, n)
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
