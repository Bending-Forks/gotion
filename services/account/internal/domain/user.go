package domain

import "errors"

type UserID string

var (
	ErrInvalidUserID = errors.New("user ID must not be empty")
	ErrUserNotFound  = errors.New("no such user")
)

type User struct {
	id           UserID
	email        Email
	passwordHash PasswordHash
	// mainWorkspace is the workspace Gotion opens at sign-in, empty until the user opens one.
	mainWorkspace WorkspaceID
}

type UserRegistered struct {
	UserID UserID
}

func RegisterUser(id UserID, email Email, hash PasswordHash) (*User, UserRegistered, error) {
	switch {
	case id == "":
		return nil, UserRegistered{}, ErrInvalidUserID
	case email == (Email{}):
		return nil, UserRegistered{}, ErrInvalidEmail
	case hash == (PasswordHash{}):
		return nil, UserRegistered{}, ErrInvalidPasswordHash
	}
	return &User{id: id, email: email, passwordHash: hash}, UserRegistered{UserID: id}, nil
}

// RestoreUser rebuilds a user the repository has stored, raising no event.
func RestoreUser(id UserID, email Email, hash PasswordHash, mainWorkspace WorkspaceID) *User {
	return &User{id: id, email: email, passwordHash: hash, mainWorkspace: mainWorkspace}
}

func (u *User) ID() UserID                 { return u.id }
func (u *User) Email() Email               { return u.email }
func (u *User) PasswordHash() PasswordHash { return u.passwordHash }
func (u *User) MainWorkspace() WorkspaceID { return u.mainWorkspace }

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
