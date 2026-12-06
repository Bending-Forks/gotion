package server

import (
	"encoding/json"
	"log/slog"
	"net/http"
)

// problem is the error body of every service, as in RFC 9457, in the field order of the type oapi-codegen generates from api/ of each service.
type problem struct {
	Detail string `json:"detail"`
	Status int    `json:"status"`
	Title  string `json:"title"`
}

// WriteProblem answers status with a problem body that tells detail.
func WriteProblem(w http.ResponseWriter, status int, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(problem{Detail: detail, Status: status, Title: http.StatusText(status)})
}

// BadRequest answers err with 400: the handler of a request that does not match the specification, for the server that oapi-codegen generates.
func BadRequest(w http.ResponseWriter, _ *http.Request, err error) {
	WriteProblem(w, http.StatusBadRequest, err.Error())
}

// Failed returns the handler of an unexpected failure, for the server that oapi-codegen generates: it logs the error with logger and answers 500 with nothing of its cause.
func Failed(logger *slog.Logger) func(http.ResponseWriter, *http.Request, error) {
	return func(w http.ResponseWriter, r *http.Request, err error) {
		logger.ErrorContext(r.Context(), "request failed", "method", r.Method, "path", r.URL.Path, "error", err)
		WriteProblem(w, http.StatusInternalServerError, "the request failed")
	}
}
