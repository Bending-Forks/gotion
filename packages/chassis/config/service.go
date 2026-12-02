package config

import (
	"fmt"
	"net/url"
	"os"
	"strings"
)

// ServiceURL reads the base URL of another service, which the service queries, from <SERVICE>_URL (MEMBERSHIP_URL for "membership"), which has no default.
func ServiceURL(service string) (string, error) {
	name := strings.ToUpper(service) + "_URL"
	value := os.Getenv(name)
	u, err := url.Parse(value)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return "", fmt.Errorf("%s must be an http or https URL, such as http://%s:8080", name, service)
	}
	return value, nil
}
