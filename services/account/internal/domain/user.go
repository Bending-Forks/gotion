package domain

import (
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"
)

type UserID string

var (
	ErrInvalidUserID     = errors.New("user ID must not be empty")
	ErrUserNotFound      = errors.New("no such user")
	ErrInvalidPersonName = errors.New("a first or last name must be at most 100 characters and must not contain control characters")
)

// PersonName is the first and last name of a user, each optional: the others see the email address of a user with neither.
type PersonName struct {
	first, last string
}

// NewPersonName trims the blanks around each part, so that a blank part is no part.
func NewPersonName(first, last string) (PersonName, error) {
	first, last = strings.TrimFunc(first, blank), strings.TrimFunc(last, blank)
	for _, part := range []string{first, last} {
		if !utf8.ValidString(part) || utf8.RuneCountInString(part) > 100 || strings.ContainsFunc(part, unicode.IsControl) {
			return PersonName{}, ErrInvalidPersonName
		}
	}
	return PersonName{first: first, last: last}, nil
}

func (n PersonName) First() string { return n.first }
func (n PersonName) Last() string  { return n.last }

type User struct {
	id           UserID
	email        Email
	passwordHash PasswordHash
	name         PersonName
	// mainWorkspace is the workspace Gotion opens at sign-in, empty until the user opens one.
	mainWorkspace WorkspaceID
}

type UserRegistered struct {
	UserID UserID
}

func RegisterUser(id UserID, email Email, hash PasswordHash, name PersonName) (*User, UserRegistered, error) {
	switch {
	case id == "":
		return nil, UserRegistered{}, ErrInvalidUserID
	case email == (Email{}):
		return nil, UserRegistered{}, ErrInvalidEmail
	case hash == (PasswordHash{}):
		return nil, UserRegistered{}, ErrInvalidPasswordHash
	}
	return &User{id: id, email: email, passwordHash: hash, name: name}, UserRegistered{UserID: id}, nil
}

// RestoreUser rebuilds a user the repository has stored, raising no event.
func RestoreUser(id UserID, email Email, hash PasswordHash, name PersonName, mainWorkspace WorkspaceID) *User {
	return &User{id: id, email: email, passwordHash: hash, name: name, mainWorkspace: mainWorkspace}
}

func (u *User) ID() UserID                 { return u.id }
func (u *User) Email() Email               { return u.email }
func (u *User) PasswordHash() PasswordHash { return u.passwordHash }
func (u *User) Name() PersonName           { return u.name }
func (u *User) MainWorkspace() WorkspaceID { return u.mainWorkspace }

// ChangeName replaces the name of the user; no other context keeps it, so it raises no event.
func (u *User) ChangeName(name PersonName) { u.name = name }

// MainWorkspaceChanged is raised by Set main workspace; MainWorkspaceID is empty when the main workspace is cleared.
type MainWorkspaceChanged struct {
	UserID          UserID
	MainWorkspaceID WorkspaceID
}

// OpenWorkspace is Set main workspace, when the user opens a workspace; that the user is a member of it is held by Membership, which the application service asks first.
func (u *User) OpenWorkspace(workspace *Workspace) (MainWorkspaceChanged, error) {
	if workspace.Deleted() {
		return MainWorkspaceChanged{}, ErrWorkspaceDeleted
	}
	u.mainWorkspace = workspace.ID()
	return MainWorkspaceChanged{UserID: u.id, MainWorkspaceID: workspace.ID()}, nil
}

// LoseWorkspace clears the main workspace if it is the one the user lost; a workspace the user has opened since stays, and nothing changes.
func (u *User) LoseWorkspace(lost WorkspaceID) (MainWorkspaceChanged, bool) {
	if u.mainWorkspace == "" || u.mainWorkspace != lost {
		return MainWorkspaceChanged{}, false
	}
	u.mainWorkspace = ""
	return MainWorkspaceChanged{UserID: u.id}, true
}

func (u *User) CreateWorkspace(id WorkspaceID, name string) (*Workspace, WorkspaceCreated, error) {
	switch {
	case u.id == "":
		return nil, WorkspaceCreated{}, ErrInvalidUserID
	case id == "":
		return nil, WorkspaceCreated{}, ErrInvalidWorkspaceID
	}
	workspaceName, err := NewWorkspaceName(name)
	if err != nil {
		return nil, WorkspaceCreated{}, err
	}
	return &Workspace{id: id, name: workspaceName}, WorkspaceCreated{WorkspaceID: id, CreatorID: u.id}, nil
}
