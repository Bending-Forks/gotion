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

	"github.com/Bending-Forks/gotion/packages/chassis/server"
	"github.com/Bending-Forks/gotion/packages/chassis/token"
	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

// Server answers the client API and the queries of the other services with the application services; it turns their refusals into the status codes of the specification.
type Server struct {
	register *app.Register
	// registered runs the idempotent first-workspace policy for a user.
	registered      func(ctx context.Context, e domain.UserRegistered)
	signIn          *app.SignIn
	createWorkspace *app.CreateWorkspace
	renameWorkspace *app.RenameWorkspace
	deleteWorkspace *app.DeleteWorkspace
	openWorkspace   *app.OpenWorkspace
	findUser        *app.FindUserByEmail
	workspaceNames  *app.WorkspaceNamesOf
	mainWorkspace   *app.MainWorkspaceOf
	profiles        *app.Profiles
	changeName      *app.ChangeName
	signer          *token.Signer
	failed          prometheus.Counter
	throttled       prometheus.Counter
}

var _ StrictServerInterface = (*Server)(nil)

// NewServer registers on registerer the counters of the failed and the throttled sign-ins.
func NewServer(register *app.Register, registered func(ctx context.Context, e domain.UserRegistered), signIn *app.SignIn, createWorkspace *app.CreateWorkspace, renameWorkspace *app.RenameWorkspace, deleteWorkspace *app.DeleteWorkspace, openWorkspace *app.OpenWorkspace, findUser *app.FindUserByEmail, workspaceNames *app.WorkspaceNamesOf, mainWorkspace *app.MainWorkspaceOf, profiles *app.Profiles, changeName *app.ChangeName, signer *token.Signer, registerer prometheus.Registerer) *Server {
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
		profiles:        profiles,
		changeName:      changeName,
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
func NewHandler(s *Server, logger *slog.Logger) http.Handler {
	strict := NewStrictHandlerWithOptions(s, nil, StrictHTTPServerOptions{RequestErrorHandlerFunc: server.BadRequest, ResponseErrorHandlerFunc: server.Failed(logger)})
	return http.MaxBytesHandler(jsonOnly(HandlerWithOptions(strict, StdHTTPServerOptions{ErrorHandlerFunc: server.BadRequest})), maxBody)
}

// jsonOnly answers 400 to a body that is not application/json. A form that another site posts goes out as text/plain without the browser asking, and could otherwise sign the user in as someone else.
func jsonOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ContentLength != 0 {
			if media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || media != "application/json" {
				server.WriteProblem(w, http.StatusBadRequest, "the body must be application/json")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) Register(ctx context.Context, req RegisterRequestObject) (RegisterResponseObject, error) {
	var first, last string
	if req.Body.FirstName != nil {
		first = *req.Body.FirstName
	}
	if req.Body.LastName != nil {
		last = *req.Body.LastName
	}
	registered, err := s.register.Handle(ctx, req.Body.Email, req.Body.Password, first, last)
	switch {
	case errors.Is(err, domain.ErrInvalidEmail), errors.Is(err, domain.ErrInvalidPassword), errors.Is(err, domain.ErrInvalidPersonName):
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

// maxUsers is the maxItems of the userId of listProfiles, which the generated code does not check.
const maxUsers = 100

func (s *Server) ListProfiles(ctx context.Context, req ListProfilesRequestObject) (ListProfilesResponseObject, error) {
	if len(req.Params.UserId) > maxUsers {
		return ListProfiles400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, fmt.Sprintf("at most %d users", maxUsers)))}, nil
	}
	ids := make([]domain.UserID, len(req.Params.UserId))
	for i, id := range req.Params.UserId {
		ids[i] = domain.UserID(id.String())
	}
	users, err := s.profiles.Handle(ctx, domain.UserID(req.Params.XUserId.String()), ids)
	if errors.Is(err, app.ErrUnavailable) {
		return ListProfiles503ApplicationProblemPlusJSONResponse{UnavailableApplicationProblemPlusJSONResponse(unavailable)}, nil
	}
	if err != nil {
		return nil, err
	}
	body := ListProfiles200JSONResponse{Profiles: make([]Profile, len(users))}
	for i, u := range users {
		body.Profiles[i] = profile(u)
	}
	return body, nil
}

func (s *Server) GetOwnProfile(ctx context.Context, req GetOwnProfileRequestObject) (GetOwnProfileResponseObject, error) {
	me := domain.UserID(req.Params.XUserId.String())
	// Reading only their own profile, the user asks nothing of Membership.
	users, err := s.profiles.Handle(ctx, me, []domain.UserID{me})
	if err != nil {
		return nil, err
	}
	if len(users) == 0 {
		return GetOwnProfile404ApplicationProblemPlusJSONResponse{NoSuchUserApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, domain.ErrUserNotFound.Error()))}, nil
	}
	return GetOwnProfile200JSONResponse(profile(users[0])), nil
}

func (s *Server) ChangeName(ctx context.Context, req ChangeNameRequestObject) (ChangeNameResponseObject, error) {
	user, err := s.changeName.Handle(ctx, domain.UserID(req.Params.XUserId.String()), req.Body.FirstName, req.Body.LastName)
	switch {
	case errors.Is(err, domain.ErrInvalidPersonName):
		return ChangeName400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, err.Error()))}, nil
	case errors.Is(err, domain.ErrUserNotFound):
		return ChangeName404ApplicationProblemPlusJSONResponse{NoSuchUserApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, err.Error()))}, nil
	case err != nil:
		return nil, err
	}
	return ChangeName200JSONResponse(profile(user)), nil
}

// UnmarshalJSON reads a name with both parts: an empty part removes it, while one left out or null, which the generated
// type would read as empty, is refused, so a mistaken body does not erase the name.
func (n *PersonName) UnmarshalJSON(data []byte) error {
	var parts struct {
		FirstName *NamePart `json:"firstName"`
		LastName  *NamePart `json:"lastName"`
	}
	if err := json.Unmarshal(data, &parts); err != nil {
		return err
	}
	if parts.FirstName == nil || parts.LastName == nil {
		return errors.New("a name has both firstName and lastName, empty to leave one out")
	}
	*n = PersonName{FirstName: *parts.FirstName, LastName: *parts.LastName}
	return nil
}

func profile(u *domain.User) Profile {
	// The identity cannot be malformed: the database keeps it as a UUID.
	return Profile{UserId: uuid.MustParse(string(u.ID())), Email: u.Email().String(), FirstName: u.Name().First(), LastName: u.Name().Last()}
}

// SignIn sets the token of the user in token.Cookie, which lasts as long as the token, and retries the idempotent first-workspace policy in case it failed after registration.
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
	s.registered(ctx, domain.UserRegistered{UserID: user})
	cookie := sessionCookie(signed, int(token.TTL/time.Second))
	return SignIn204Response{Headers: SignIn204ResponseHeaders{SetCookie: &cookie}}, nil
}

// SignOut expires the cookie in this browser. The signed token itself lasts until its expiry.
func (s *Server) SignOut(context.Context, SignOutRequestObject) (SignOutResponseObject, error) {
	cookie := sessionCookie("", -1)
	return SignOut204Response{Headers: SignOut204ResponseHeaders{SetCookie: &cookie}}, nil
}

func sessionCookie(value string, maxAge int) string {
	return (&http.Cookie{
		Name:     token.Cookie,
		Value:    value,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	}).String()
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
