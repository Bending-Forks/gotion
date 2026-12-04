package rest

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"

	"github.com/google/uuid"

	"github.com/Bending-Forks/gotion/services/notification/internal/app"
	"github.com/Bending-Forks/gotion/services/notification/internal/domain"
)

// Server answers the client API with the application services; it turns their refusals into the status codes of the specification.
type Server struct {
	deliver *app.DeliverNotifications
	read    *app.MarkAsRead
}

var _ StrictServerInterface = (*Server)(nil)

func NewServer(deliver *app.DeliverNotifications, read *app.MarkAsRead) *Server {
	return &Server{deliver: deliver, read: read}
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

func (s *Server) ListNotifications(ctx context.Context, req ListNotificationsRequestObject) (ListNotificationsResponseObject, error) {
	notifications, err := s.deliver.Handle(ctx, domain.UserID(req.Params.XUserId.String()))
	if err != nil {
		return nil, err
	}
	body := ListNotifications200JSONResponse{Notifications: make([]Notification, len(notifications))}
	for i, n := range notifications {
		body.Notifications[i] = toNotification(n)
	}
	return body, nil
}

func (s *Server) MarkAsRead(ctx context.Context, req MarkAsReadRequestObject) (MarkAsReadResponseObject, error) {
	err := s.read.Handle(ctx, domain.NotificationID(req.NotificationId.String()), domain.UserID(req.Params.XUserId.String()))
	switch {
	case err == nil:
		return MarkAsRead204Response{}, nil
	// The same answer for both, so that a user cannot tell whether a notification of someone else exists.
	case errors.Is(err, domain.ErrNotificationNotFound), errors.Is(err, domain.ErrNotRecipient):
		return MarkAsRead404ApplicationProblemPlusJSONResponse{NotificationNotFoundApplicationProblemPlusJSONResponse(problem(http.StatusNotFound, domain.ErrNotificationNotFound.Error()))}, nil
	default:
		return nil, err
	}
}

// toNotification parses identities that cannot be malformed: PostgreSQL keeps them as uuid.
func toNotification(n *domain.Notification) Notification {
	subject := n.Subject()
	notification := Notification{
		NotificationId: uuid.MustParse(string(n.ID())),
		Subject:        Invitation,
		WorkspaceId:    uuid.MustParse(string(subject.Workspace())),
		From:           uuid.MustParse(string(subject.By())),
		Read:           n.Status() == domain.Read,
	}
	if page, thread, comment, ok := subject.Comment(); ok {
		notification.Subject = Mention
		notification.PageId, notification.ThreadId, notification.CommentId = new(uuid.MustParse(string(page))), new(uuid.MustParse(string(thread))), new(uuid.MustParse(string(comment)))
	}
	return notification
}

func problem(status int, detail string) Problem {
	return Problem{Title: http.StatusText(status), Status: status, Detail: &detail}
}

func writeProblem(w http.ResponseWriter, p Problem) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.Status)
	_ = json.NewEncoder(w).Encode(p)
}
