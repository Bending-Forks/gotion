package domain_test

import (
	"errors"
	"testing"

	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

func TestCreateWorkspaceMembershipRejectsMissingIdentities(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		workspace domain.WorkspaceID
		creator   domain.UserID
		want      error
	}{
		{"", "alice", domain.ErrInvalidWorkspaceID},
		{"research", "", domain.ErrInvalidUserID},
	} {
		membership, joined, err := domain.CreateWorkspaceMembership(tc.workspace, tc.creator)
		if !errors.Is(err, tc.want) || membership != nil || joined != (domain.MemberJoined{}) {
			t.Fatalf("CreateWorkspaceMembership(%q, %q) returned (%v, %+v, %v), want %v", tc.workspace, tc.creator, membership, joined, err, tc.want)
		}
	}
}
