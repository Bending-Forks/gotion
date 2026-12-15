package rest

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"

	"github.com/google/uuid"

	"github.com/Bending-Forks/gotion/packages/chassis/server"
	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

// Server answers the API with the application services; it turns their refusals into the status codes of the specification.
type Server struct {
	roleOf       *app.RoleOf
	membersAmong *app.MembersAmong
	workspacesOf *app.WorkspacesOfUser
	fellowsOf    *app.FellowsOf
	listMembers  *app.ListMembers
	changeRole   *app.ChangeMemberRole
	remove       *app.RemoveMember
	leave        *app.LeaveWorkspace
	invitations  *app.ListInvitations
	invite       *app.InviteMember
	accept       *app.AcceptInvitation
	decline      *app.DeclineInvitation
}

var _ StrictServerInterface = (*Server)(nil)

func NewServer(roleOf *app.RoleOf, membersAmong *app.MembersAmong, workspacesOf *app.WorkspacesOfUser, fellowsOf *app.FellowsOf, listMembers *app.ListMembers, changeRole *app.ChangeMemberRole, remove *app.RemoveMember, leave *app.LeaveWorkspace,
	invitations *app.ListInvitations, invite *app.InviteMember, accept *app.AcceptInvitation, decline *app.DeclineInvitation) *Server {
	return &Server{roleOf: roleOf, membersAmong: membersAmong, workspacesOf: workspacesOf, fellowsOf: fellowsOf, listMembers: listMembers, changeRole: changeRole, remove: remove, leave: leave,
		invitations: invitations, invite: invite, accept: accept, decline: decline}
}

// maxBody is far above the largest valid body, so a client cannot make a command read an endless one.
const maxBody = 4 << 10

// NewHandler routes the API to s. A request that does not match the specification, or whose JSON runs past maxBody, gets 400, and an unexpected failure 500, logged with logger.
func NewHandler(s *Server, logger *slog.Logger) http.Handler {
	strict := NewStrictHandlerWithOptions(s, nil, StrictHTTPServerOptions{RequestErrorHandlerFunc: server.BadRequest, ResponseErrorHandlerFunc: server.Failed(logger)})
	return http.MaxBytesHandler(HandlerWithOptions(strict, StdHTTPServerOptions{ErrorHandlerFunc: server.BadRequest}), maxBody)
}

func (s *Server) GetRole(ctx context.Context, req GetRoleRequestObject) (GetRoleResponseObject, error) {
	role, err := s.roleOf.Handle(ctx, domain.WorkspaceID(req.WorkspaceId.String()), domain.UserID(req.MemberId.String()))
	if errors.Is(err, domain.ErrNotMember) {
		return GetRole404ApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, err.Error())), nil
	}
	if err != nil {
		return nil, err
	}
	return GetRole200JSONResponse{Role: Role(role.String())}, nil
}

// maxUsers is the maxItems of the userId of findMembers, which the generated code does not check.
const maxUsers = 100

func (s *Server) FindMembers(ctx context.Context, req FindMembersRequestObject) (FindMembersResponseObject, error) {
	if len(req.Params.UserId) > maxUsers {
		return FindMembers400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, fmt.Sprintf("at most %d users", maxUsers)))}, nil
	}
	users := make([]domain.UserID, len(req.Params.UserId))
	for i, u := range req.Params.UserId {
		users[i] = domain.UserID(u.String())
	}
	members, err := s.membersAmong.Handle(ctx, domain.WorkspaceID(req.WorkspaceId.String()), users)
	if err != nil {
		return nil, err
	}
	return FindMembers200JSONResponse(membersBody(members)), nil
}

func membersBody(members []domain.Member) Members {
	body := Members{Members: make([]Member, len(members))}
	for i, m := range members {
		// The identity cannot be malformed: the database keeps it as a UUID.
		body.Members[i] = Member{UserId: uuid.MustParse(string(m.User)), Role: Role(m.Role.String())}
	}
	return body
}

func (s *Server) GetUserWorkspaces(ctx context.Context, req GetUserWorkspacesRequestObject) (GetUserWorkspacesResponseObject, error) {
	workspaces, err := s.workspacesOf.Handle(ctx, domain.UserID(req.UserId.String()))
	if err != nil {
		return nil, err
	}
	body := GetUserWorkspaces200JSONResponse{Workspaces: []WorkspaceRole{}}
	var pending []WorkspaceRole
	for _, w := range workspaces {
		entry := WorkspaceRole{Role: Role(w.Role.String()), WorkspaceId: uuid.MustParse(string(w.Workspace))}
		if w.Pending {
			pending = append(pending, entry)
		} else {
			body.Workspaces = append(body.Workspaces, entry)
		}
	}
	if len(pending) > 0 {
		body.Invitations = &pending
	}
	return body, nil
}

func (s *Server) FindFellows(ctx context.Context, req FindFellowsRequestObject) (FindFellowsResponseObject, error) {
	if len(req.Params.UserId) > maxUsers {
		return FindFellows400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, fmt.Sprintf("at most %d users", maxUsers)))}, nil
	}
	users := make([]domain.UserID, len(req.Params.UserId))
	for i, u := range req.Params.UserId {
		users[i] = domain.UserID(u.String())
	}
	fellows, err := s.fellowsOf.Handle(ctx, domain.UserID(req.UserId.String()), users)
	if err != nil {
		return nil, err
	}
	body := FindFellows200JSONResponse{Fellows: make([]struct {
		UserId Id `json:"userId"`
	}, len(fellows))}
	for i, f := range fellows {
		body.Fellows[i].UserId = uuid.MustParse(string(f))
	}
	return body, nil
}

func (s *Server) ListMembers(ctx context.Context, req ListMembersRequestObject) (ListMembersResponseObject, error) {
	members, err := s.listMembers.Handle(ctx, domain.WorkspaceID(req.WorkspaceId.String()), domain.UserID(req.Params.XUserId.String()))
	if errors.Is(err, domain.ErrNotMember) {
		return ListMembers404ApplicationProblemPlusJSONResponse{NotFoundApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, err.Error()))}, nil
	}
	if err != nil {
		return nil, err
	}
	return ListMembers200JSONResponse(membersBody(members)), nil
}

func (s *Server) ChangeMemberRole(ctx context.Context, req ChangeMemberRoleRequestObject) (ChangeMemberRoleResponseObject, error) {
	role, err := domain.NewRole(string(req.Body.Role))
	if err != nil {
		return ChangeMemberRole400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, err.Error()))}, nil
	}
	err = s.changeRole.Handle(ctx, domain.WorkspaceID(req.WorkspaceId.String()), domain.UserID(req.Params.XUserId.String()), domain.UserID(req.MemberId.String()), role)
	switch {
	case errors.Is(err, domain.ErrNotMember):
		return ChangeMemberRole404ApplicationProblemPlusJSONResponse{NotFoundApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, err.Error()))}, nil
	case errors.Is(err, domain.ErrNotAdmin):
		return ChangeMemberRole403ApplicationProblemPlusJSONResponse{NotAdminApplicationProblemPlusJSONResponse(problem(http.StatusForbidden, err.Error()))}, nil
	case errors.Is(err, domain.ErrLastAdmin):
		return ChangeMemberRole409ApplicationProblemPlusJSONResponse{LastAdminApplicationProblemPlusJSONResponse(problem(http.StatusConflict, err.Error()))}, nil
	case err != nil:
		return nil, err
	}
	return ChangeMemberRole204Response{}, nil
}

func (s *Server) RemoveMember(ctx context.Context, req RemoveMemberRequestObject) (RemoveMemberResponseObject, error) {
	err := s.remove.Handle(ctx, domain.WorkspaceID(req.WorkspaceId.String()), domain.UserID(req.Params.XUserId.String()), domain.UserID(req.MemberId.String()))
	switch {
	case errors.Is(err, domain.ErrNotMember):
		return RemoveMember404ApplicationProblemPlusJSONResponse{NotFoundApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, err.Error()))}, nil
	case errors.Is(err, domain.ErrNotAdmin):
		return RemoveMember403ApplicationProblemPlusJSONResponse{NotAdminApplicationProblemPlusJSONResponse(problem(http.StatusForbidden, err.Error()))}, nil
	case errors.Is(err, domain.ErrLastAdmin):
		return RemoveMember409ApplicationProblemPlusJSONResponse{LastAdminApplicationProblemPlusJSONResponse(problem(http.StatusConflict, err.Error()))}, nil
	case err != nil:
		return nil, err
	}
	return RemoveMember204Response{}, nil
}

func (s *Server) LeaveWorkspace(ctx context.Context, req LeaveWorkspaceRequestObject) (LeaveWorkspaceResponseObject, error) {
	err := s.leave.Handle(ctx, domain.WorkspaceID(req.WorkspaceId.String()), domain.UserID(req.Params.XUserId.String()))
	switch {
	case errors.Is(err, domain.ErrNotMember):
		return LeaveWorkspace404ApplicationProblemPlusJSONResponse{NotFoundApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, err.Error()))}, nil
	case errors.Is(err, domain.ErrLastAdmin):
		return LeaveWorkspace409ApplicationProblemPlusJSONResponse{LastAdminApplicationProblemPlusJSONResponse(problem(http.StatusConflict, err.Error()))}, nil
	case err != nil:
		return nil, err
	}
	return LeaveWorkspace204Response{}, nil
}

func invitationBody(i domain.Invitation) Invitation {
	// The identities cannot be malformed: the invitee comes from Account as a UUID, and the database keeps both as UUIDs.
	return Invitation{InviteeId: uuid.MustParse(string(i.Invitee())), Role: Role(i.Role().String()), InvitedBy: uuid.MustParse(string(i.InvitedBy()))}
}

func (s *Server) ListInvitations(ctx context.Context, req ListInvitationsRequestObject) (ListInvitationsResponseObject, error) {
	invitations, err := s.invitations.Handle(ctx, domain.WorkspaceID(req.WorkspaceId.String()), domain.UserID(req.Params.XUserId.String()))
	if errors.Is(err, domain.ErrNotMember) {
		return ListInvitations404ApplicationProblemPlusJSONResponse{NotFoundApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, err.Error()))}, nil
	}
	if err != nil {
		return nil, err
	}
	body := ListInvitations200JSONResponse{Invitations: make([]Invitation, len(invitations))}
	for i, invitation := range invitations {
		body.Invitations[i] = invitationBody(invitation)
	}
	return body, nil
}

// maxEmail is the maxLength of the email of inviteMember, which the generated code does not check.
const maxEmail = 254

func (s *Server) InviteMember(ctx context.Context, req InviteMemberRequestObject) (InviteMemberResponseObject, error) {
	role, err := domain.NewRole(string(req.Body.Role))
	switch {
	case err != nil:
	// A body without email decodes to an empty address, which the generated code lets through.
	case req.Body.Email == "":
		err = errors.New("an invitation needs an email address")
	case len(req.Body.Email) > maxEmail:
		err = fmt.Errorf("an email address has at most %d characters", maxEmail)
	}
	if err != nil {
		return InviteMember400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, err.Error()))}, nil
	}
	invitation, err := s.invite.Handle(ctx, domain.WorkspaceID(req.WorkspaceId.String()), domain.UserID(req.Params.XUserId.String()), string(req.Body.Email), role)
	switch {
	case errors.Is(err, domain.ErrNotMember):
		return InviteMember404ApplicationProblemPlusJSONResponse{NotFoundApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, err.Error()))}, nil
	case errors.Is(err, domain.ErrNotAdmin):
		return InviteMember403ApplicationProblemPlusJSONResponse{NotAdminApplicationProblemPlusJSONResponse(problem(http.StatusForbidden, err.Error()))}, nil
	case errors.Is(err, domain.ErrAlreadyMember), errors.Is(err, domain.ErrAlreadyInvited):
		return InviteMember409ApplicationProblemPlusJSONResponse(problem(http.StatusConflict, err.Error())), nil
	case errors.Is(err, app.ErrNotRegistered):
		return InviteMember422ApplicationProblemPlusJSONResponse(problem(http.StatusUnprocessableEntity, err.Error())), nil
	case errors.Is(err, app.ErrUnavailable):
		return InviteMember503ApplicationProblemPlusJSONResponse(problem(http.StatusServiceUnavailable, app.ErrUnavailable.Error())), nil
	case err != nil:
		return nil, err
	}
	return InviteMember201JSONResponse(invitationBody(invitation)), nil
}

func (s *Server) AcceptInvitation(ctx context.Context, req AcceptInvitationRequestObject) (AcceptInvitationResponseObject, error) {
	err := answer(ctx, s.accept.Handle, req.WorkspaceId, req.InviteeId, req.Params.XUserId)
	if errors.Is(err, domain.ErrNoInvitation) {
		return AcceptInvitation404ApplicationProblemPlusJSONResponse{NoInvitationApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, err.Error()))}, nil
	}
	if err != nil {
		return nil, err
	}
	return AcceptInvitation204Response{}, nil
}

func (s *Server) DeclineInvitation(ctx context.Context, req DeclineInvitationRequestObject) (DeclineInvitationResponseObject, error) {
	err := answer(ctx, s.decline.Handle, req.WorkspaceId, req.InviteeId, req.Params.XUserId)
	if errors.Is(err, domain.ErrNoInvitation) {
		return DeclineInvitation404ApplicationProblemPlusJSONResponse{NoInvitationApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, err.Error()))}, nil
	}
	if err != nil {
		return nil, err
	}
	return DeclineInvitation204Response{}, nil
}

// answer runs the answer of the signed-in user to the invitation of invitee; the invitation of someone else is one the user does not have.
func answer(ctx context.Context, handle func(context.Context, domain.WorkspaceID, domain.UserID) error, workspace, invitee, user Id) error {
	if invitee != user {
		return domain.ErrNoInvitation
	}
	return handle(ctx, domain.WorkspaceID(workspace.String()), domain.UserID(user.String()))
}

func problem(status int, detail string) Problem {
	return Problem{Title: http.StatusText(status), Status: status, Detail: &detail}
}
