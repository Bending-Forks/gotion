package rest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"mime"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/Bending-Forks/gotion/packages/chassis/token"
	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

// TokenCookie carries the sign-in token. The prefix __Host- makes the browser keep it only from a secure origin, for this host and every path.
const TokenCookie = "__Host-gotion-token"

// Server answers the client API and the queries of the other services with the application services; it turns their refusals into the status codes of the specification.
type Server struct {
	register *app.Register
	// registered gets User Registered once the user is committed.
	registered      func(ctx context.Context, e domain.UserRegistered)
	signIn          *app.SignIn
	createWorkspace *app.CreateWorkspace
	renameWorkspace *app.RenameWorkspace
	deleteWorkspace *app.DeleteWorkspace
	openWorkspace   *app.OpenWorkspace
	findUser        *app.FindUserByEmail
	workspaceNames  *app.WorkspaceNamesOf
	mainWorkspace   *app.MainWorkspaceOf
	signer          *token.Signer
	failed          prometheus.Counter
	throttled       prometheus.Counter
}

var _ StrictServerInterface = (*Server)(nil)

// NewServer registers on registerer the counters of the failed and the throttled sign-ins.
func NewServer(register *app.Register, registered func(ctx context.Context, e domain.UserRegistered), signIn *app.SignIn, createWorkspace *app.CreateWorkspace, renameWorkspace *app.RenameWorkspace, deleteWorkspace *app.DeleteWorkspace, openWorkspace *app.OpenWorkspace, findUser *app.FindUserByEmail, workspaceNames *app.WorkspaceNamesOf, mainWorkspace *app.MainWorkspaceOf, signer *token.Signer, registerer prometheus.Registerer) *Server {
	s := &Server{
		register:        register,
		registered:      registered,
		signIn:          signIn,
		createWorkspace: createWorkspace,
		renameWorkspace: renameWorkspace,
		deleteWorkspace: deleteWorkspace,
		openWorkspace:   openWorkspace,
		findUser:        findUser,
		workspaceNames:  workspaceNames,
		mainWorkspace:   mainWorkspace,
		signer:          signer,
		failed: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "account_failed_sign_ins_total",
			Help: "Sign-ins refused for an unknown email address or a wrong password.",
		}),
		throttled: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "account_throttled_sign_ins_total",
			Help: "Sign-ins refused because their account had too many failed ones.",
		}),
	}
	registerer.MustRegister(s.failed, s.throttled)
	return s
}

// maxBody is far above the largest valid credentials, so a client cannot make Register read an endless body.
const maxBody = 4 << 10

// NewHandler routes the client API to s. A request that does not match the specification, whose body is not JSON or whose JSON runs past maxBody, gets 400, and an unexpected failure 500, logged with logger.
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
	return http.MaxBytesHandler(jsonOnly(HandlerWithOptions(strict, StdHTTPServerOptions{BaseRouter: mux, ErrorHandlerFunc: badRequest})), maxBody)
}

// jsonOnly answers 400 to a body that is not application/json. A form that another site posts goes out as text/plain without the browser asking, and could otherwise sign the user in as someone else.
func jsonOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ContentLength != 0 {
			if media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || media != "application/json" {
				writeProblem(w, problem(http.StatusBadRequest, "the body must be application/json"))
				return
			}
		}
		next.ServeHTTP(w, r)
	})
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

// SignIn sets the token of the user in TokenCookie, which lasts as long as the token.
func (s *Server) SignIn(ctx context.Context, req SignInRequestObject) (SignInResponseObject, error) {
	user, err := s.signIn.Handle(ctx, req.Body.Email, req.Body.Password)
	if throttled, ok := errors.AsType[*domain.SignInThrottledError](err); ok {
		s.throttled.Inc()
		retryAfter := int((throttled.RetryAfter + time.Second - 1) / time.Second)
		return SignIn429ApplicationProblemPlusJSONResponse{Body: problem(http.StatusTooManyRequests, err.Error()), Headers: SignIn429ResponseHeaders{RetryAfter: &retryAfter}}, nil
	}
	switch {
	case errors.Is(err, domain.ErrInvalidEmail), errors.Is(err, domain.ErrInvalidPassword):
		return SignIn400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, err.Error()))}, nil
	case errors.Is(err, domain.ErrWrongCredentials):
		s.failed.Inc()
		return SignIn401ApplicationProblemPlusJSONResponse(problem(http.StatusUnauthorized, err.Error())), nil
	case err != nil:
		return nil, err
	}
	signed, err := s.signer.Sign(string(user), time.Now())
	if err != nil {
		return nil, fmt.Errorf("sign the token of %s: %w", user, err)
	}
	cookie := (&http.Cookie{
		Name:     TokenCookie,
		Value:    signed,
		Path:     "/",
		MaxAge:   int(token.TTL / time.Second),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	}).String()
	return SignIn204Response{Headers: SignIn204ResponseHeaders{SetCookie: &cookie}}, nil
}

func (s *Server) CreateWorkspace(ctx context.Context, req CreateWorkspaceRequestObject) (CreateWorkspaceResponseObject, error) {
	workspace, err := s.createWorkspace.Handle(ctx, domain.UserID(req.Params.XUserId.String()), req.Body.Name)
	if errors.Is(err, domain.ErrInvalidWorkspaceName) {
		return CreateWorkspace400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, err.Error()))}, nil
	}
	if err != nil {
		return nil, err
	}
	// The identity cannot be malformed: CreateWorkspace creates it as a UUID.
	return CreateWorkspace201JSONResponse{WorkspaceId: uuid.MustParse(string(workspace.ID())), Name: workspace.Name().String()}, nil
}

func (s *Server) RenameWorkspace(ctx context.Context, req RenameWorkspaceRequestObject) (RenameWorkspaceResponseObject, error) {
	err := s.renameWorkspace.Handle(ctx, domain.WorkspaceID(req.WorkspaceId.String()), domain.UserID(req.Params.XUserId.String()), req.Body.Name)
	switch {
	case err == nil:
		return RenameWorkspace204Response{}, nil
	case errors.Is(err, domain.ErrInvalidWorkspaceName):
		return RenameWorkspace400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, err.Error()))}, nil
	case errors.Is(err, domain.ErrNotAdmin):
		return RenameWorkspace403ApplicationProblemPlusJSONResponse{NotAdminApplicationProblemPlusJSONResponse(notAdmin)}, nil
	case isNotFound(err):
		return RenameWorkspace404ApplicationProblemPlusJSONResponse{NotFoundApplicationProblemPlusJSONResponse(notFound)}, nil
	case errors.Is(err, app.ErrUnavailable):
		return RenameWorkspace503ApplicationProblemPlusJSONResponse{UnavailableApplicationProblemPlusJSONResponse(unavailable)}, nil
	}
	return nil, err
}

func (s *Server) DeleteWorkspace(ctx context.Context, req DeleteWorkspaceRequestObject) (DeleteWorkspaceResponseObject, error) {
	err := s.deleteWorkspace.Handle(ctx, domain.WorkspaceID(req.WorkspaceId.String()), domain.UserID(req.Params.XUserId.String()))
	switch {
	case err == nil:
		return DeleteWorkspace204Response{}, nil
	case errors.Is(err, domain.ErrNotAdmin):
		return DeleteWorkspace403ApplicationProblemPlusJSONResponse{NotAdminApplicationProblemPlusJSONResponse(notAdmin)}, nil
	case isNotFound(err):
		return DeleteWorkspace404ApplicationProblemPlusJSONResponse{NotFoundApplicationProblemPlusJSONResponse(notFound)}, nil
	case errors.Is(err, app.ErrUnavailable):
		return DeleteWorkspace503ApplicationProblemPlusJSONResponse{UnavailableApplicationProblemPlusJSONResponse(unavailable)}, nil
	}
	return nil, err
}

func (s *Server) OpenWorkspace(ctx context.Context, req OpenWorkspaceRequestObject) (OpenWorkspaceResponseObject, error) {
	err := s.openWorkspace.Handle(ctx, domain.WorkspaceID(req.WorkspaceId.String()), domain.UserID(req.Params.XUserId.String()))
	switch {
	case err == nil:
		return OpenWorkspace204Response{}, nil
	case isNotFound(err):
		return OpenWorkspace404ApplicationProblemPlusJSONResponse{NotFoundApplicationProblemPlusJSONResponse(notFound)}, nil
	case errors.Is(err, app.ErrUnavailable):
		return OpenWorkspace503ApplicationProblemPlusJSONResponse{UnavailableApplicationProblemPlusJSONResponse(unavailable)}, nil
	}
	return nil, err
}

// The refusals of the workspace commands carry fixed details, so a workspace the user is not a member of, one that does not exist and one that is deleted get the same answer.
var (
	notAdmin    = problem(http.StatusForbidden, domain.ErrNotAdmin.Error())
	notFound    = problem(http.StatusNotFound, domain.ErrWorkspaceNotFound.Error())
	unavailable = problem(http.StatusServiceUnavailable, app.ErrUnavailable.Error())
)

func isNotFound(err error) bool {
	return errors.Is(err, domain.ErrWorkspaceNotFound) || errors.Is(err, domain.ErrWorkspaceDeleted)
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
