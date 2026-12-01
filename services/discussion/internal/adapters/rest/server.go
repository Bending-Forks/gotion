package rest

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"

	"github.com/google/uuid"

	"github.com/Bending-Forks/gotion/services/discussion/internal/app"
	"github.com/Bending-Forks/gotion/services/discussion/internal/domain"
)

// Server answers the client API with the application services; it turns their refusals into the status codes of the specification.
type Server struct {
	open    *app.OpenThread
	post    *app.PostComment
	resolve *app.ResolveThread
	list    *app.ThreadsOfPage
}

var _ StrictServerInterface = (*Server)(nil)

func NewServer(open *app.OpenThread, post *app.PostComment, resolve *app.ResolveThread, list *app.ThreadsOfPage) *Server {
	return &Server{open: open, post: post, resolve: resolve, list: list}
}

// NewHandler routes the client API to s. A request that does not match the specification gets 400, and an unexpected failure 500, logged with logger.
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

func (s *Server) ListThreads(ctx context.Context, req ListThreadsRequestObject) (ListThreadsResponseObject, error) {
	threads, err := s.list.Handle(ctx, domain.PageID(req.PageId.String()), user(req.Params.XUserId))
	if errors.Is(err, app.ErrUnavailable) {
		return ListThreads503ApplicationProblemPlusJSONResponse{UnavailableApplicationProblemPlusJSONResponse(unavailable())}, nil
	}
	if err != nil {
		return nil, err
	}
	body := ListThreads200JSONResponse{Threads: make([]Thread, len(threads))}
	for i, t := range threads {
		body.Threads[i] = toThread(t)
	}
	return body, nil
}

func (s *Server) OpenThread(ctx context.Context, req OpenThreadRequestObject) (OpenThreadResponseObject, error) {
	anchor := domain.PageAnchor(domain.PageID(req.PageId.String()))
	if b := req.Body.BlockId; b != nil {
		block, err := domain.NewBlockID(b.Replica, b.Counter)
		if err != nil {
			return OpenThread400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, err.Error()))}, nil
		}
		anchor = domain.BlockAnchor(anchor.Page(), block)
	}
	thread, err := s.open.Handle(ctx, anchor, user(req.Params.XUserId), req.Body.Text, mentions(req.Body.Mentions))
	switch {
	case err == nil:
		return OpenThread201JSONResponse(toThread(thread)), nil
	case invalid(err):
		return OpenThread400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, err.Error()))}, nil
	case errors.Is(err, domain.ErrPageNotFound):
		return OpenThread404ApplicationProblemPlusJSONResponse{PageNotFoundApplicationProblemPlusJSONResponse(notFound(domain.ErrPageNotFound))}, nil
	case errors.Is(err, domain.ErrMentionNotMember):
		return OpenThread422ApplicationProblemPlusJSONResponse{NotMemberApplicationProblemPlusJSONResponse(problem(http.StatusUnprocessableEntity, err.Error()))}, nil
	case errors.Is(err, app.ErrUnavailable):
		return OpenThread503ApplicationProblemPlusJSONResponse{UnavailableApplicationProblemPlusJSONResponse(unavailable())}, nil
	default:
		return nil, err
	}
}

func (s *Server) PostComment(ctx context.Context, req PostCommentRequestObject) (PostCommentResponseObject, error) {
	comment, err := s.post.Handle(ctx, domain.ThreadID(req.ThreadId.String()), user(req.Params.XUserId), req.Body.Text, mentions(req.Body.Mentions))
	switch {
	case err == nil:
		return PostComment201JSONResponse(toComment(comment)), nil
	case invalid(err):
		return PostComment400ApplicationProblemPlusJSONResponse{BadRequestApplicationProblemPlusJSONResponse(problem(http.StatusBadRequest, err.Error()))}, nil
	case errors.Is(err, domain.ErrThreadNotFound):
		return PostComment404ApplicationProblemPlusJSONResponse{ThreadNotFoundApplicationProblemPlusJSONResponse(notFound(domain.ErrThreadNotFound))}, nil
	case errors.Is(err, domain.ErrThreadResolved):
		return PostComment409ApplicationProblemPlusJSONResponse{ResolvedApplicationProblemPlusJSONResponse(problem(http.StatusConflict, err.Error()))}, nil
	case errors.Is(err, domain.ErrMentionNotMember):
		return PostComment422ApplicationProblemPlusJSONResponse{NotMemberApplicationProblemPlusJSONResponse(problem(http.StatusUnprocessableEntity, err.Error()))}, nil
	case errors.Is(err, app.ErrUnavailable):
		return PostComment503ApplicationProblemPlusJSONResponse{UnavailableApplicationProblemPlusJSONResponse(unavailable())}, nil
	default:
		return nil, err
	}
}

func (s *Server) ResolveThread(ctx context.Context, req ResolveThreadRequestObject) (ResolveThreadResponseObject, error) {
	err := s.resolve.Handle(ctx, domain.ThreadID(req.ThreadId.String()), user(req.Params.XUserId))
	switch {
	case err == nil:
		return ResolveThread204Response{}, nil
	case errors.Is(err, domain.ErrThreadNotFound):
		return ResolveThread404ApplicationProblemPlusJSONResponse{ThreadNotFoundApplicationProblemPlusJSONResponse(notFound(domain.ErrThreadNotFound))}, nil
	case errors.Is(err, domain.ErrThreadResolved):
		return ResolveThread409ApplicationProblemPlusJSONResponse{ResolvedApplicationProblemPlusJSONResponse(problem(http.StatusConflict, err.Error()))}, nil
	case errors.Is(err, app.ErrUnavailable):
		return ResolveThread503ApplicationProblemPlusJSONResponse{UnavailableApplicationProblemPlusJSONResponse(unavailable())}, nil
	default:
		return nil, err
	}
}

func invalid(err error) bool {
	return errors.Is(err, domain.ErrInvalidCommentText) || errors.Is(err, domain.ErrTooManyMentions) || errors.Is(err, domain.ErrRepeatedMention)
}

func user(id XUserId) domain.UserID { return domain.UserID(id.String()) }

func mentions(ids *[]Id) []domain.UserID {
	if ids == nil {
		return nil
	}
	users := make([]domain.UserID, len(*ids))
	for i, id := range *ids {
		users[i] = domain.UserID(id.String())
	}
	return users
}

// toThread and toComment parse identities that cannot be malformed: the client API parses every identity it takes, and PostgreSQL keeps them as uuid.
func toThread(t *domain.CommentThread) Thread {
	thread := Thread{
		ThreadId: uuid.MustParse(string(t.ID())),
		PageId:   uuid.MustParse(string(t.Anchor().Page())),
		Resolved: t.Resolved(),
	}
	if block, ok := t.Anchor().Block(); ok {
		thread.BlockId = &BlockId{Replica: block.Replica(), Counter: block.Counter()}
	}
	for _, c := range t.Comments() {
		thread.Comments = append(thread.Comments, toComment(c))
	}
	return thread
}

func toComment(c domain.Comment) Comment {
	comment := Comment{
		CommentId: uuid.MustParse(string(c.ID())),
		AuthorId:  uuid.MustParse(string(c.Author())),
		Text:      c.Text().String(),
		Mentions:  []Id{},
	}
	for _, m := range c.Mentions() {
		comment.Mentions = append(comment.Mentions, uuid.MustParse(string(m)))
	}
	return comment
}

func problem(status int, detail string) Problem {
	return Problem{Title: http.StatusText(status), Status: status, Detail: &detail}
}

// notFound gives the message of the domain error alone, so that a non-member cannot tell from the detail whether the page or the thread exists.
func notFound(err error) Problem { return problem(http.StatusNotFound, err.Error()) }

func unavailable() Problem {
	return problem(http.StatusServiceUnavailable, "Membership or Editing did not answer, so the command is refused")
}

func writeProblem(w http.ResponseWriter, p Problem) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.Status)
	_ = json.NewEncoder(w).Encode(p)
}
