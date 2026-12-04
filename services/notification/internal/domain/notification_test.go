package domain_test

import (
	"errors"
	"testing"

	"github.com/Bending-Forks/gotion/services/notification/internal/domain"
)

const (
	alice    domain.UserID      = "alice"
	bob      domain.UserID      = "bob"
	research domain.WorkspaceID = "research"
)

var mentionByAlice = domain.NewMention(research, "page", "thread", "comment", alice)

func TestRaise(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		recipient domain.UserID
		subject   domain.Subject
		raised    bool
	}{
		{"an invitation is raised for the invitee", bob, domain.NewInvitation(research, alice), true},
		{"a mention of another user is raised for them", bob, mentionByAlice, true},
		{"mentioning oneself raises nothing", alice, mentionByAlice, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			n, raised := domain.Raise("n1", c.recipient, c.subject)
			if raised != c.raised {
				t.Fatalf("raised = %v, want %v", raised, c.raised)
			}
			if !raised {
				return
			}
			if n.ID() != "n1" || n.Recipient() != c.recipient || n.Subject() != c.subject || n.Status() != domain.Raised {
				t.Fatalf("got %s for %s about %+v, %v; want n1 for %s about %+v, Raised", n.ID(), n.Recipient(), n.Subject(), n.Status(), c.recipient, c.subject)
			}
		})
	}
}

func TestSubject(t *testing.T) {
	t.Parallel()
	invitation := domain.NewInvitation(research, alice)
	if invitation.Kind() != domain.Invitation || invitation.Workspace() != research || invitation.By() != alice {
		t.Errorf("invitation: %v in %s by %s", invitation.Kind(), invitation.Workspace(), invitation.By())
	}
	if _, _, _, ok := invitation.Comment(); ok {
		t.Error("an invitation has no comment")
	}
	if mentionByAlice.Kind() != domain.Mention || mentionByAlice.Workspace() != research || mentionByAlice.By() != alice {
		t.Errorf("mention: %v in %s by %s", mentionByAlice.Kind(), mentionByAlice.Workspace(), mentionByAlice.By())
	}
	if page, thread, comment, ok := mentionByAlice.Comment(); !ok || page != "page" || thread != "thread" || comment != "comment" {
		t.Errorf("mention in %s, %s, %s, %v", page, thread, comment, ok)
	}
}

func TestDeliver(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		status    domain.Status
		delivered bool
		want      domain.Status
	}{
		{"a raised notification is delivered", domain.Raised, true, domain.Delivered},
		{"delivering it again changes nothing", domain.Delivered, false, domain.Delivered},
		{"a read notification stays read", domain.Read, false, domain.Read},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			n := domain.Restore("n1", bob, mentionByAlice, c.status)
			if delivered := n.Deliver(); delivered != c.delivered || n.Status() != c.want {
				t.Fatalf("Deliver() = %v, status %v; want %v, %v", delivered, n.Status(), c.delivered, c.want)
			}
		})
	}
}

func TestMarkAsRead(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name    string
		status  domain.Status
		by      domain.UserID
		changed bool
		err     error
		want    domain.Status
	}{
		{"the recipient reads a delivered notification", domain.Delivered, bob, true, nil, domain.Read},
		{"the recipient reads a notification not delivered yet", domain.Raised, bob, true, nil, domain.Read},
		{"reading it again changes nothing", domain.Read, bob, false, nil, domain.Read},
		{"someone else may not read it", domain.Delivered, alice, false, domain.ErrNotRecipient, domain.Delivered},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			n := domain.Restore("n1", bob, domain.NewInvitation(research, alice), c.status)
			changed, err := n.MarkAsRead(c.by)
			if changed != c.changed || !errors.Is(err, c.err) || n.Status() != c.want {
				t.Fatalf("MarkAsRead(%s) = %v, %v, status %v; want %v, %v, %v", c.by, changed, err, n.Status(), c.changed, c.err, c.want)
			}
		})
	}
}
