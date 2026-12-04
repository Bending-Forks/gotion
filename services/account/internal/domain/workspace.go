package domain

import (
	"errors"
	"strings"
	"unicode/utf8"
)

type WorkspaceID string

var (
	ErrInvalidWorkspaceID   = errors.New("workspace ID must not be empty")
	ErrInvalidWorkspaceName = errors.New("workspace name must not be blank and must be at most 100 characters")
	ErrWorkspaceNotFound    = errors.New("no such workspace")
	ErrWorkspaceDeleted     = errors.New("the workspace is deleted")
	ErrNotAdmin             = errors.New("only an Admin of the workspace may rename or delete it")
)

// Role is the role of a member in a workspace, as Membership names it.
type Role string

const Admin Role = "Admin"

type WorkspaceName struct {
	value string
}

func NewWorkspaceName(name string) (WorkspaceName, error) {
	if !utf8.ValidString(name) || utf8.RuneCountInString(name) > 100 || strings.TrimSpace(name) == "" {
		return WorkspaceName{}, ErrInvalidWorkspaceName
	}
	return WorkspaceName{value: name}, nil
}

func (n WorkspaceName) String() string { return n.value }

type Workspace struct {
	id      WorkspaceID
	name    WorkspaceName
	deleted bool
}

// RestoreWorkspace rebuilds a workspace the repository has stored, raising no event.
func RestoreWorkspace(id WorkspaceID, name WorkspaceName, deleted bool) *Workspace {
	return &Workspace{id: id, name: name, deleted: deleted}
}

func (w *Workspace) ID() WorkspaceID     { return w.id }
func (w *Workspace) Name() WorkspaceName { return w.name }
func (w *Workspace) Deleted() bool       { return w.deleted }

// administer refuses a command of someone who is not an Admin, and any command on a deleted workspace.
func (w *Workspace) administer(role Role) error {
	switch {
	case w.deleted:
		return ErrWorkspaceDeleted
	case role != Admin:
		return ErrNotAdmin
	}
	return nil
}

// Rename is Rename workspace by a member with role.
func (w *Workspace) Rename(role Role, name WorkspaceName) error {
	if err := w.administer(role); err != nil {
		return err
	}
	w.name = name
	return nil
}

// Delete is Delete workspace by a member with role.
func (w *Workspace) Delete(role Role) (WorkspaceDeleted, error) {
	if err := w.administer(role); err != nil {
		return WorkspaceDeleted{}, err
	}
	w.deleted = true
	return WorkspaceDeleted{WorkspaceID: w.id}, nil
}

type WorkspaceCreated struct {
	WorkspaceID WorkspaceID
	CreatorID   UserID
}

type WorkspaceDeleted struct {
	WorkspaceID WorkspaceID
}
