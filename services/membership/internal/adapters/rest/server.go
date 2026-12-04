package rest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"

	"github.com/google/uuid"

	"github.com/Bending-Forks/gotion/services/membership/internal/app"
	"github.com/Bending-Forks/gotion/services/membership/internal/domain"
)

// Server answers the API with the application services; it turns their refusals into the status codes of the specification.
type Server struct {
	roleOf       *app.RoleOf
	membersAmong *app.MembersAmong
	workspacesOf *app.WorkspacesOfUser
	listMembers  *app.ListMembers
	changeRole   *app.ChangeMemberRole
	remove       *app.RemoveMember
	leave        *app.LeaveWorkspace
}

var _ StrictServerInterface = (*Server)(nil)

func NewServer(roleOf *app.RoleOf, membersAmong *app.MembersAmong, workspacesOf *app.WorkspacesOfUser, listMembers *app.ListMembers, changeRole *app.ChangeMemberRole, remove *app.RemoveMember, leave *app.LeaveWorkspace) *Server {
	return &Server{roleOf: roleOf, membersAmong: membersAmong, workspacesOf: workspacesOf, listMembers: listMembers, changeRole: changeRole, remove: remove, leave: leave}
}

// maxBody is far above the largest valid body, so a client cannot make a command read an endless one.
const maxBody = 4 << 10

// NewHandler routes the API to s. A request that does not match the specification, or whose body runs past maxBody, gets 400, and an unexpected failure 500, logged with logger.
func NewHandler(s *Server, mux *http.ServeMux, logger *slog.Logger) http.Handler {
	badRequest := func(w http.ResponseWriter, _ *http.Request, err error) {
		writeProblem(w, problem(http.StatusBadRequest, err.Error()))
	}
	strict := NewStrictHandlerWithOptions(s, nil, StrictHTTPServerOptions{
		RequestErrorHandlerFunc: badRequest,
		ResponseErrorHandlerFunc: func(w http.ResponseWriter, r *http.Request, err error) {
			logger.ErrorContext(r.Context(), "request failed", "method", r.Method, "path", r.URL.Path, "error", err)
			writeProblem(w, problem(http.StatusInternalServerError, "the request failed"))
		},
	})
	return http.MaxBytesHandler(HandlerWithOptions(strict, StdHTTPServerOptions{BaseRouter: mux, ErrorHandlerFunc: badRequest}), maxBody)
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
	body := GetUserWorkspaces200JSONResponse{}
	body.Workspaces = make([]struct {
		Role        Role `json:"role"`
		WorkspaceId Id   `json:"workspaceId"`
	}, len(workspaces))
	for i, w := range workspaces {
		body.Workspaces[i].Role = Role(w.Role.String())
		body.Workspaces[i].WorkspaceId = uuid.MustParse(string(w.Workspace))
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

func problem(status int, detail string) Problem {
	return Problem{Title: http.StatusText(status), Status: status, Detail: &detail}
}

func writeProblem(w http.ResponseWriter, p Problem) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.Status)
	_ = json.NewEncoder(w).Encode(p)
}
