package rest

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"

	"github.com/google/uuid"

	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

// Server answers the client API with the application services; it turns their refusals into the status codes of the specification.
type Server struct {
	register *app.Register
	// registered gets User Registered once the user is committed.
	registered func(ctx context.Context, e domain.UserRegistered)
}

var _ StrictServerInterface = (*Server)(nil)

func NewServer(register *app.Register, registered func(ctx context.Context, e domain.UserRegistered)) *Server {
	return &Server{register: register, registered: registered}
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

func problem(status int, detail string) Problem {
	return Problem{Title: http.StatusText(status), Status: status, Detail: &detail}
}

func writeProblem(w http.ResponseWriter, p Problem) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.Status)
	_ = json.NewEncoder(w).Encode(p)
}
