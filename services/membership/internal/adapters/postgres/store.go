package postgres

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Bending-Forks/gotion/packages/chassis/event"
	"github.com/Bending-Forks/gotion/packages/chassis/outbox"
	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

// Topic is the channel of every event of Membership.
const Topic = "membership"

// Store keeps the workspace memberships and writes their events into the outbox, in the transaction of WithTransaction.
type Store struct {
	pool *pgxpool.Pool
}

var (
	_ app.WorkspaceMembershipRepository = (*Store)(nil)
	_ app.EventPublisher                = (*Store)(nil)
	_ app.UserWorkspaces                = (*Store)(nil)
	_ app.Transactor                    = (*Store)(nil)
)

func NewStore(pool *pgxpool.Pool) *Store { return &Store{pool: pool} }

type txKey struct{}

// WithTransaction takes in tx the lock of the membership of workspace and returns a context in which the Store writes in tx. The lock comes before any write, so the outbox sends the events of one workspace in the order of their transactions.
func WithTransaction(ctx context.Context, tx pgx.Tx, workspace domain.WorkspaceID) (context.Context, error) {
	if err := New(tx).LockWorkspace(ctx, string(workspace)); err != nil {
		return nil, fmt.Errorf("lock the membership of workspace %s: %w", workspace, err)
	}
	return context.WithValue(ctx, txKey{}, tx), nil
}

// InTransaction runs fn in a transaction of its own, with the lock of the membership of workspace, as a command of the client API needs.
func (s *Store) InTransaction(ctx context.Context, workspace domain.WorkspaceID, fn func(ctx context.Context) error) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		ctx, err := WithTransaction(ctx, tx, workspace)
		if err != nil {
			return err
		}
		return fn(ctx)
	})
}

// tx returns the transaction of WithTransaction, which every write needs.
func tx(ctx context.Context, what string) (pgx.Tx, error) {
	tx, ok := ctx.Value(txKey{}).(pgx.Tx)
	if !ok {
		return nil, fmt.Errorf("%s outside a transaction", what)
	}
	return tx, nil
}

// Find reads the members and the invitations in one snapshot: in the transaction of the context if there is one, otherwise in a read-only one of its own.
func (s *Store) Find(ctx context.Context, workspace domain.WorkspaceID) (*domain.WorkspaceMembership, error) {
	if tx, ok := ctx.Value(txKey{}).(pgx.Tx); ok {
		return find(ctx, New(tx), workspace)
	}
	var membership *domain.WorkspaceMembership
	err := pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		var err error
		membership, err = find(ctx, New(tx), workspace)
		return err
	})
	return membership, err
}

func find(ctx context.Context, q *Queries, workspace domain.WorkspaceID) (*domain.WorkspaceMembership, error) {
	rows, err := q.ListMembers(ctx, string(workspace))
	if err != nil {
		return nil, fmt.Errorf("load the members of workspace %s: %w", workspace, err)
	}
	if len(rows) == 0 {
		return nil, domain.ErrMembershipNotFound
	}
	members := make([]domain.Member, len(rows))
	for i, row := range rows {
		role, err := domain.NewRole(row.Role)
		if err != nil {
			return nil, fmt.Errorf("member %s of workspace %s: %w", row.UserID, workspace, err)
		}
		members[i] = domain.Member{User: domain.UserID(row.UserID), Role: role}
	}
	invitationRows, err := q.ListInvitations(ctx, string(workspace))
	if err != nil {
		return nil, fmt.Errorf("load the invitations of workspace %s: %w", workspace, err)
	}
	invitations := make([]domain.Invitation, len(invitationRows))
	for i, row := range invitationRows {
		role, err := domain.NewRole(row.Role)
		if err == nil {
			invitations[i], err = domain.NewInvitation(domain.UserID(row.InviteeID), role, domain.UserID(row.InvitedBy))
		}
		if err != nil {
			return nil, fmt.Errorf("invitation of %s to workspace %s: %w", row.InviteeID, workspace, err)
		}
	}
	return domain.RestoreWorkspaceMembership(workspace, members, invitations...), nil
}

func (s *Store) WorkspacesOf(ctx context.Context, user domain.UserID) ([]app.WorkspaceRole, error) {
	rows, err := New(s.pool).ListWorkspacesOfUser(ctx, string(user))
	if err != nil {
		return nil, fmt.Errorf("load the workspaces of user %s: %w", user, err)
	}
	workspaces := make([]app.WorkspaceRole, len(rows))
	for i, row := range rows {
		role, err := domain.NewRole(row.Role)
		if err != nil {
			return nil, fmt.Errorf("member %s of workspace %s: %w", user, row.WorkspaceID, err)
		}
		workspaces[i] = app.WorkspaceRole{Workspace: domain.WorkspaceID(row.WorkspaceID), Role: role, Pending: row.Pending}
	}
	return workspaces, nil
}

// Save writes the members and the pending invitations the membership has now in place of those stored.
func (s *Store) Save(ctx context.Context, membership *domain.WorkspaceMembership) error {
	tx, err := tx(ctx, "save a membership")
	if err != nil {
		return err
	}
	q := New(tx)
	workspace := string(membership.Workspace())
	if err := q.DeleteMembers(ctx, workspace); err != nil {
		return err
	}
	for _, m := range membership.Members() {
		if err := q.InsertMember(ctx, InsertMemberParams{WorkspaceID: workspace, UserID: string(m.User), Role: m.Role.String()}); err != nil {
			return fmt.Errorf("insert member %s: %w", m.User, err)
		}
	}
	if err := q.DeleteInvitations(ctx, workspace); err != nil {
		return err
	}
	for _, i := range membership.Invitations() {
		if err := q.InsertInvitation(ctx, InsertInvitationParams{WorkspaceID: workspace, InviteeID: string(i.Invitee()), Role: i.Role().String(), InvitedBy: string(i.InvitedBy())}); err != nil {
			return fmt.Errorf("insert the invitation of %s: %w", i.Invitee(), err)
		}
	}
	return nil
}

func (s *Store) Delete(ctx context.Context, workspace domain.WorkspaceID) error {
	tx, err := tx(ctx, "delete a membership")
	if err != nil {
		return err
	}
	q := New(tx)
	if err := q.DeleteInvitations(ctx, string(workspace)); err != nil {
		return err
	}
	return q.DeleteMembers(ctx, string(workspace))
}

func (s *Store) PublishMemberJoined(ctx context.Context, e domain.MemberJoined) error {
	return s.publish(ctx, "MemberJoined", e.Workspace, MemberJoinedV1{WorkspaceId: string(e.Workspace), UserId: string(e.User), Role: MemberJoinedV1Role(e.Role.String())})
}

func (s *Store) PublishMemberInvited(ctx context.Context, e domain.MemberInvited) error {
	return s.publish(ctx, "MemberInvited", e.Workspace, MemberInvitedV1{WorkspaceId: string(e.Workspace), InviteeId: string(e.Invitee), Role: MemberInvitedV1Role(e.Role.String()), InvitedBy: string(e.InvitedBy)})
}

func (s *Store) PublishMemberRoleChanged(ctx context.Context, e domain.MemberRoleChanged) error {
	return s.publish(ctx, "MemberRoleChanged", e.Workspace, MemberRoleChangedV1{WorkspaceId: string(e.Workspace), UserId: string(e.User), Role: MemberRoleChangedV1Role(e.Role.String())})
}

func (s *Store) PublishMemberRemoved(ctx context.Context, e domain.MemberRemoved) error {
	return s.publish(ctx, "MemberRemoved", e.Workspace, MemberRemovedV1{WorkspaceId: string(e.Workspace), UserId: string(e.User)})
}

func (s *Store) PublishMemberLeft(ctx context.Context, e domain.MemberLeft) error {
	return s.publish(ctx, "MemberLeft", e.Workspace, MemberLeftV1{WorkspaceId: string(e.Workspace), UserId: string(e.User)})
}

func (s *Store) PublishWorkspaceMembershipDeleted(ctx context.Context, e domain.WorkspaceMembershipDeleted) error {
	return s.publish(ctx, "WorkspaceMembershipDeleted", e.Workspace, WorkspaceMembershipDeletedV1{WorkspaceId: string(e.Workspace)})
}

// publish writes the event with body, generated from its schema, into the outbox, keyed by its workspace.
func (s *Store) publish(ctx context.Context, eventType string, workspace domain.WorkspaceID, body any) error {
	tx, err := tx(ctx, "publish "+eventType)
	if err != nil {
		return err
	}
	envelope, err := event.NewEnvelope(eventType, string(workspace), body)
	if err != nil {
		return err
	}
	if err := outbox.Publish(ctx, tx, Topic, envelope); err != nil {
		return fmt.Errorf("write %s of workspace %s into the outbox: %w", eventType, workspace, err)
	}
	return nil
}

// FellowsAmong returns the users among those asked who share a workspace with user, in the order of their identities.
func (s *Store) FellowsAmong(ctx context.Context, user domain.UserID, among []domain.UserID) ([]domain.UserID, error) {
	asked := make([]string, len(among))
	for i, id := range among {
		asked[i] = string(id)
	}
	rows, err := New(s.pool).ListFellowsAmong(ctx, ListFellowsAmongParams{UserID: string(user), Among: asked})
	if err != nil {
		return nil, fmt.Errorf("load the fellows of user %s: %w", user, err)
	}
	fellows := make([]domain.UserID, len(rows))
	for i, id := range rows {
		fellows[i] = domain.UserID(id)
	}
	return fellows, nil
}
