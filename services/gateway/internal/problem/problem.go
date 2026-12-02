// Package problem writes the error body of every service, as in RFC 9457, for the answers the gateway gives itself.
package problem

import (
	"fmt"
	"net/http"
)

// Write answers status with a problem body titled title.
func Write(w http.ResponseWriter, status int, title string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	fmt.Fprintf(w, `{"title":%q,"status":%d}`, title, status)
}

// NotFound answers a path of no resource.
var NotFound = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
	Write(w, http.StatusNotFound, "No such resource")
})
