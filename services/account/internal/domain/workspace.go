package domain

import (
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"
)

type WorkspaceID string

var (
	ErrInvalidWorkspaceID   = errors.New("workspace ID must not be empty")
	ErrInvalidWorkspaceName = errors.New("workspace name must not be blank, must be at most 100 characters and must not contain NUL")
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
	if !utf8.ValidString(name) || utf8.RuneCountInString(name) > 100 || strings.TrimFunc(name, blank) == "" || strings.ContainsRune(name, 0) {
		return WorkspaceName{}, ErrInvalidWorkspaceName
	}
	return WorkspaceName{value: name}, nil
}

func (n WorkspaceName) String() string { return n.value }

// blank is the space of Go plus U+FEFF, the same blanks as \s with U+0085 in the pattern of WorkspaceName in api/openapi.yaml.
func blank(r rune) bool { return unicode.IsSpace(r) || r == '\ufeff' }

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

// Rename is Rename workspace; only an Admin may issue it, which the application service checks first.
func (w *Workspace) Rename(name WorkspaceName) (WorkspaceRenamed, error) {
	switch {
	case w.deleted:
		return WorkspaceRenamed{}, ErrWorkspaceDeleted
	case name == WorkspaceName{}:
		return WorkspaceRenamed{}, ErrInvalidWorkspaceName
	}
	w.name = name
	return WorkspaceRenamed{WorkspaceID: w.id, Name: name}, nil
}

// Delete is Delete workspace; only an Admin may issue it, which the application service checks first.
func (w *Workspace) Delete() (WorkspaceDeleted, error) {
	if w.deleted {
		return WorkspaceDeleted{}, ErrWorkspaceDeleted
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

type WorkspaceRenamed struct {
	WorkspaceID WorkspaceID
	Name        WorkspaceName
}
