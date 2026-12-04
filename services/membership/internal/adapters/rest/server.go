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
}

var _ StrictServerInterface = (*Server)(nil)

func NewServer(roleOf *app.RoleOf, membersAmong *app.MembersAmong, workspacesOf *app.WorkspacesOfUser) *Server {
	return &Server{roleOf: roleOf, membersAmong: membersAmong, workspacesOf: workspacesOf}
}

// NewHandler routes the API to s. A request that does not match the specification gets 400, and an unexpected failure 500, logged with logger.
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
	return HandlerWithOptions(strict, StdHTTPServerOptions{BaseRouter: mux, ErrorHandlerFunc: badRequest})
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
	body := FindMembers200JSONResponse{Members: make([]Member, len(members))}
	for i, m := range members {
		// The identity cannot be malformed: the database keeps it as a UUID.
		body.Members[i] = Member{UserId: uuid.MustParse(string(m.User)), Role: Role(m.Role.String())}
	}
	return body, nil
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

func problem(status int, detail string) Problem {
	return Problem{Title: http.StatusText(status), Status: status, Detail: &detail}
}

func writeProblem(w http.ResponseWriter, p Problem) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.Status)
	_ = json.NewEncoder(w).Encode(p)
}
