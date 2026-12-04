package rest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"

	"github.com/google/uuid"

	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

// Server answers the client API and the queries of the other services with the application services; it turns their refusals into the status codes of the specification.
type Server struct {
	register *app.Register
	// registered gets User Registered once the user is committed.
	registered     func(ctx context.Context, e domain.UserRegistered)
	findUser       *app.FindUserByEmail
	workspaceNames *app.WorkspaceNamesOf
	mainWorkspace  *app.MainWorkspaceOf
}

var _ StrictServerInterface = (*Server)(nil)

func NewServer(register *app.Register, registered func(ctx context.Context, e domain.UserRegistered), findUser *app.FindUserByEmail, workspaceNames *app.WorkspaceNamesOf, mainWorkspace *app.MainWorkspaceOf) *Server {
	return &Server{register: register, registered: registered, findUser: findUser, workspaceNames: workspaceNames, mainWorkspace: mainWorkspace}
}

// maxBody is far above the largest valid credentials, so a client cannot make Register read an endless body.
const maxBody = 4 << 10

// NewHandler routes the client API to s. A request that does not match the specification, or whose JSON runs past maxBody, gets 400, and an unexpected failure 500, logged with logger.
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

func (s *Server) Register(ctx context.Context, req RegisterRequestObject) (RegisterResponseObject, error) {
	registered, err := s.register.Handle(ctx, req.Body.Email, req.Body.Password)
	switch {
	case errors.Is(err, domain.ErrInvalidEmail), errors.Is(err, domain.ErrInvalidPassword):
		return Register400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, err.Error()))}, nil
	case errors.Is(err, domain.ErrEmailInUse):
		return Register409ApplicationProblemPlusJSONResponse(problem(http.StatusConflict, err.Error())), nil
	case err != nil:
		return nil, err
	}
	s.registered(ctx, registered)
	// The identity cannot be malformed: Register creates it as a UUID.
	return Register201JSONResponse{UserId: uuid.MustParse(string(registered.UserID))}, nil
}

func (s *Server) FindUserByEmail(ctx context.Context, req FindUserByEmailRequestObject) (FindUserByEmailResponseObject, error) {
	user, err := s.findUser.Handle(ctx, req.Params.Email)
	if errors.Is(err, domain.ErrUserNotFound) {
		return FindUserByEmail404ApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, err.Error())), nil
	}
	if err != nil {
		return nil, err
	}
	// The identity cannot be malformed: the database keeps it as a UUID.
	return FindUserByEmail200JSONResponse{UserId: uuid.MustParse(string(user))}, nil
}

// maxWorkspaces is the maxItems of the id of getWorkspaceNames, which the generated code does not check.
const maxWorkspaces = 100

func (s *Server) GetWorkspaceNames(ctx context.Context, req GetWorkspaceNamesRequestObject) (GetWorkspaceNamesResponseObject, error) {
	if len(req.Params.Id) > maxWorkspaces {
		return GetWorkspaceNames400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, fmt.Sprintf("at most %d workspaces", maxWorkspaces)))}, nil
	}
	ids := make([]domain.WorkspaceID, len(req.Params.Id))
	for i, id := range req.Params.Id {
		ids[i] = domain.WorkspaceID(id.String())
	}
	workspaces, err := s.workspaceNames.Handle(ctx, ids)
	if err != nil {
		return nil, err
	}
	body := GetWorkspaceNames200JSONResponse{Workspaces: make([]Workspace, len(workspaces))}
	for i, w := range workspaces {
		body.Workspaces[i] = Workspace{WorkspaceId: uuid.MustParse(string(w.ID())), Name: w.Name().String()}
	}
	return body, nil
}

func (s *Server) GetMainWorkspace(ctx context.Context, req GetMainWorkspaceRequestObject) (GetMainWorkspaceResponseObject, error) {
	main, err := s.mainWorkspace.Handle(ctx, domain.UserID(req.UserId.String()))
	switch {
	case errors.Is(err, domain.ErrUserNotFound):
		return GetMainWorkspace404ApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, err.Error())), nil
	case err != nil:
		return nil, err
	case main == "":
		return GetMainWorkspace200JSONResponse{}, nil
	}
	id := uuid.MustParse(string(main))
	return GetMainWorkspace200JSONResponse{WorkspaceId: &id}, nil
}

func problem(status int, detail string) Problem {
	return Problem{Title: http.StatusText(status), Status: status, Detail: &detail}
}

func writeProblem(w http.ResponseWriter, p Problem) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.Status)
	_ = json.NewEncoder(w).Encode(p)
}
