package config

import (
	"errors"
	"net/url"
	"os"
	"strings"
)

// PublicOrigin reads PUBLIC_ORIGIN, the origin the client of Gotion is served from, written as a browser sends it in the Origin header. Only the gateway needs it.
func PublicOrigin() (string, error) {
	value := os.Getenv("PUBLIC_ORIGIN")
	u, err := url.Parse(value)
	// A browser writes the origin in lower case and leaves out the default port of its scheme.
	defaultPort := map[string]string{"http": "80", "https": "443"}
	if err != nil || defaultPort[u.Scheme] == "" || u.Host == "" || u.Scheme+"://"+u.Host != value ||
		value != strings.ToLower(value) || u.Port() == defaultPort[u.Scheme] {
		return "", errors.New("PUBLIC_ORIGIN must be an origin in lower case, with no path and no default port, such as https://gotion.example")
	}
	return value, nil
}
