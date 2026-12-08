package kafka

import (
	"log/slog"
	"slices"
	"testing"

	"github.com/Bending-Forks/gotion/packages/chassis/contracttest"
	"github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/services/notification/internal/domain"
)

const (
	alice    = "0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10"
	bob      = "5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81"
	research = "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f"
	page     = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
	thread   = "8e9f0a1b-2c3d-4e5f-9a6b-7c8d9e0f1a2b"
	comment  = "2b3c4d5e-6f70-4812-9a3b-4c5d6e7f8091"
)

func invited() event.EventEnvelopeData {
	return event.EventEnvelopeData{"workspaceId": research, "inviteeId": bob, "role": "Editor", "invitedBy": alice}
}

func posted() event.EventEnvelopeData {
	return event.EventEnvelopeData{"threadId": thread, "commentId": comment, "workspaceId": research, "pageId": page, "authorId": alice, "mentions": []any{bob, alice}}
}

// with returns data with key set to value, or removed when value is nil.
func with(data event.EventEnvelopeData, key string, value any) event.EventEnvelopeData {
	if value == nil {
		delete(data, key)
	} else {
		data[key] = value
	}
	return data
}

func TestInvitation(t *testing.T) {
	t.Parallel()
	recipients, subject, err := invitation(invited())
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(recipients, []domain.UserID{bob}) || subject != domain.NewInvitation(research, alice) {
		t.Fatalf("got %v about %+v, want the invitee about an invitation to the workspace by its Admin", recipients, subject)
	}
}

func TestMention(t *testing.T) {
	t.Parallel()
	recipients, subject, err := mention(posted())
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(recipients, []domain.UserID{bob, alice}) || subject != domain.NewMention(research, page, thread, comment, alice) {
		t.Fatalf("got %v about %+v, want the mentioned users about a mention in the comment by its author", recipients, subject)
	}
}

func TestIdentifiersAreReadInLowerCase(t *testing.T) {
	t.Parallel()
	recipients, subject, err := invitation(with(invited(), "inviteeId", "5D2F8E4A-1C3B-4E6F-8A9D-7B0C2E4F6A81"))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(recipients, []domain.UserID{bob}) || subject.By() != alice {
		t.Fatalf("got %v, by %s", recipients, subject.By())
	}
}

func TestAUserMentionedTwiceIsToldOnce(t *testing.T) {
	t.Parallel()
	recipients, _, err := mention(with(posted(), "mentions", []any{bob, "5D2F8E4A-1C3B-4E6F-8A9D-7B0C2E4F6A81"}))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(recipients, []domain.UserID{bob}) {
		t.Fatalf("got %v, want Bob once", recipients)
	}
}

func TestEventsOutsideTheirSchemaAreRefused(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		translate func(event.EventEnvelopeData) ([]domain.UserID, domain.Subject, error)
		data      event.EventEnvelopeData
	}{
		{"an invitation without its invitee", invitation, with(invited(), "inviteeId", nil)},
		{"an invitation whose invitee is not a UUID", invitation, with(invited(), "inviteeId", "bob")},
		{"an invitation whose workspace is not a string", invitation, with(invited(), "workspaceId", 7)},
		{"an invitation to a role Membership has not", invitation, with(invited(), "role", "Owner")},
		{"an invitation whose fields differ in case", invitation, with(with(invited(), "inviteeId", nil), "inviteeid", bob)},
		{"a comment without its mentions", mention, with(posted(), "mentions", nil)},
		{"a comment whose mentions are not a list", mention, with(posted(), "mentions", bob)},
		{"a comment that mentions something other than a UUID", mention, with(posted(), "mentions", []any{bob, "carol"})},
		{"a comment whose author is not a UUID", mention, with(posted(), "authorId", "alice")},
		{"a comment whose mentions are null", mention, func() event.EventEnvelopeData { d := posted(); d["mentions"] = nil; return d }()},
		{"an invitation whose invitee is a UUID without its hyphens", invitation, with(invited(), "inviteeId", "5d2f8e4a1c3b4e6f8a9d7b0c2e4f6a81")},
		{"an invitation whose invitee is a UUID in braces", invitation, with(invited(), "inviteeId", "{5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81}")},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			if recipients, subject, err := c.translate(c.data); err == nil {
				t.Fatalf("translated into %v about %+v", recipients, subject)
			}
		})
	}
}

// An event outside its schema would fail the same way at every delivery and hold up its partition: it is skipped before any write.
func TestAHandlerSkipsAnEventOutsideItsSchema(t *testing.T) {
	t.Parallel()
	e := event.EventEnvelope{Type: "MemberInvited", Version: 1, Data: with(invited(), "inviteeId", nil)}
	if err := handler(slog.New(slog.DiscardHandler), invitation)(t.Context(), nil, e); err != nil {
		t.Fatal(err)
	}
}

// The events that Notification expects of Membership and Discussion, in their api/contracts/notification/, become an invitation for the invitee and a mention for the users the comment mentions.
func TestTheContractsWithMembershipAndDiscussion(t *testing.T) {
	t.Parallel()
	invited := contracttest.Examples(t, "../../../../membership/api/contracts/notification/member-invited.json")[0].Envelope(t).Data
	recipients, subject, err := invitation(invited)
	if id := func(k string) string { return invited[k].(string) }; err != nil || !slices.Equal(recipients, []domain.UserID{domain.UserID(id("inviteeId"))}) ||
		subject != domain.NewInvitation(domain.WorkspaceID(id("workspaceId")), domain.UserID(id("invitedBy"))) {
		t.Errorf("Member Invited: %v about %+v, %v; want the invitee about the invitation", recipients, subject, err)
	}

	posted := contracttest.Examples(t, "../../../../discussion/api/contracts/notification/comment-posted.json")[0].Envelope(t).Data
	recipients, subject, err = mention(posted)
	id := func(k string) string { return posted[k].(string) }
	var mentioned []domain.UserID
	for _, m := range posted["mentions"].([]any) {
		mentioned = append(mentioned, domain.UserID(m.(string)))
	}
	if err != nil || !slices.Equal(recipients, mentioned) ||
		subject != domain.NewMention(domain.WorkspaceID(id("workspaceId")), domain.PageID(id("pageId")), domain.ThreadID(id("threadId")), domain.CommentID(id("commentId")), domain.UserID(id("authorId"))) {
		t.Errorf("Comment Posted: %v about %+v, %v; want the mentioned users about the mention", recipients, subject, err)
	}
}
