package app

import (
	"context"
	"fmt"
	"slices"

	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

// UserProfiles reads the users for the profiles the client asks for.
type UserProfiles interface {
	// Among returns the users among ids that Account knows, in the order of ids.
	Among(ctx context.Context, ids []domain.UserID) ([]*domain.User, error)
}

// FellowLookup asks Membership who shares a workspace with a user.
type FellowLookup interface {
	// FellowsAmong returns the users among those asked who share a workspace with user: both members of it, or one a member and the other invited to it.
	FellowsAmong(ctx context.Context, user domain.UserID, among []domain.UserID) ([]domain.UserID, error)
}

// Profiles is the query of the email address and name of a batch of users, for the client: a user reads their own and those of their fellows.
type Profiles struct {
	users   UserProfiles
	fellows FellowLookup
}

func NewProfiles(users UserProfiles, fellows FellowLookup) *Profiles {
	return &Profiles{users: users, fellows: fellows}
}

// Handle leaves out the users that reader may not read, as those Account does not know, so the answer does not tell them apart.
func (q *Profiles) Handle(ctx context.Context, reader domain.UserID, ids []domain.UserID) ([]*domain.User, error) {
	var visible, others []domain.UserID
	for _, id := range ids {
		switch {
		case id == reader:
			if !slices.Contains(visible, id) {
				visible = append(visible, id)
			}
		case !slices.Contains(others, id):
			others = append(others, id)
		}
	}
	if len(others) > 0 {
		fellows, err := q.fellows.FellowsAmong(ctx, reader, others)
		if err != nil {
			return nil, fmt.Errorf("ask Membership for the fellows of %s: %w", reader, err)
		}
		for _, id := range others {
			if slices.Contains(fellows, id) {
				visible = append(visible, id)
			}
		}
	}
	return q.users.Among(ctx, visible)
}

// ChangeName is Change name, by the user themselves.
type ChangeName struct {
	users UserRepository
	tx    UserTransactor
}

func NewChangeName(users UserRepository, tx UserTransactor) *ChangeName {
	return &ChangeName{users: users, tx: tx}
}

// Handle saves the name under the lock of the user, so that it does not overwrite a main workspace opened meanwhile.
func (s *ChangeName) Handle(ctx context.Context, user domain.UserID, first, last string) (*domain.User, error) {
	name, err := domain.NewPersonName(first, last)
	if err != nil {
		return nil, err
	}
	var changed *domain.User
	err = s.tx.WithUser(ctx, user, func(ctx context.Context) error {
		u, err := s.users.FindByID(ctx, user)
		if err != nil {
			return err
		}
		u.ChangeName(name)
		changed = u
		return s.users.Save(ctx, u)
	})
	if err != nil {
		return nil, err
	}
	return changed, nil
}
