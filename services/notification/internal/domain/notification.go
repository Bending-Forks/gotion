package domain

import "errors"

type (
	NotificationID string
	UserID         string
	WorkspaceID    string
	PageID         string
	ThreadID       string
	CommentID      string
)

// Kind tells what a notification is about.
type Kind int

const (
	Invitation Kind = iota + 1
	Mention
)

// Subject is what a notification tells its recipient about: an invitation to a workspace, or a mention in a comment.
type Subject struct {
	kind      Kind
	workspace WorkspaceID
	by        UserID
	page      PageID
	thread    ThreadID
	comment   CommentID
}

// NewInvitation is the subject of an invitation to workspace, sent by an Admin.
func NewInvitation(workspace WorkspaceID, by UserID) Subject {
	return Subject{kind: Invitation, workspace: workspace, by: by}
}

// NewMention is the subject of a mention in a comment of a thread on page, written by author.
func NewMention(workspace WorkspaceID, page PageID, thread ThreadID, comment CommentID, author UserID) Subject {
	return Subject{kind: Mention, workspace: workspace, by: author, page: page, thread: thread, comment: comment}
}

func (s Subject) Kind() Kind             { return s.kind }
func (s Subject) Workspace() WorkspaceID { return s.workspace }

// By returns who invited, or who wrote the comment.
func (s Subject) By() UserID { return s.by }

// Comment returns where a mention was written, and false for an invitation.
func (s Subject) Comment() (PageID, ThreadID, CommentID, bool) {
	return s.page, s.thread, s.comment, s.kind == Mention
}

// ErrNotificationNotFound tells that no notification has the identity asked for.
var ErrNotificationNotFound = errors.New("the notification does not exist")

// ErrNotRecipient refuses Mark as read to anyone but the recipient.
var ErrNotRecipient = errors.New("only the recipient marks a notification as read")

// Status only moves forward, in the order of its values.
type Status int

const (
	Raised Status = iota + 1
	Delivered
	Read
)

// Notification is a message telling one user about an invitation or a mention.
type Notification struct {
	id        NotificationID
	recipient UserID
	subject   Subject
	status    Status
}

// Raise raises a notification of subject for recipient. Mentioning oneself raises nothing, and Raise returns false.
func Raise(id NotificationID, recipient UserID, subject Subject) (*Notification, bool) {
	if subject.kind == Mention && subject.by == recipient {
		return nil, false
	}
	return &Notification{id: id, recipient: recipient, subject: subject, status: Raised}, true
}

func (n *Notification) ID() NotificationID { return n.id }
func (n *Notification) Recipient() UserID  { return n.recipient }
func (n *Notification) Subject() Subject   { return n.subject }
func (n *Notification) Status() Status     { return n.status }

// Restore rebuilds a notification the repository kept.
func Restore(id NotificationID, recipient UserID, subject Subject, status Status) *Notification {
	return &Notification{id: id, recipient: recipient, subject: subject, status: status}
}

// Deliver is Deliver notification: a raised notification becomes delivered. Delivering it again, or once it is read, changes nothing, and Deliver returns false.
func (n *Notification) Deliver() bool {
	if n.status != Raised {
		return false
	}
	n.status = Delivered
	return true
}

// MarkAsRead is Mark as read, by a user: only the recipient may, even before the notification is delivered. Reading it again changes nothing, and MarkAsRead returns false.
func (n *Notification) MarkAsRead(by UserID) (bool, error) {
	if by != n.recipient {
		return false, ErrNotRecipient
	}
	if n.status == Read {
		return false, nil
	}
	n.status = Read
	return true, nil
}
