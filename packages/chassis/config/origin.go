package config

import (
	"errors"
	"net/url"
	"os"
	"strconv"
	"strings"
)

// PublicOrigin reads PUBLIC_ORIGIN, the origin the client of Gotion is served from, written as a browser sends it in the Origin header. Only the gateway needs it.
func PublicOrigin() (string, error) {
	value := os.Getenv("PUBLIC_ORIGIN")
	u, err := url.Parse(value)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || value != serialize(u) {
		return "", errors.New("PUBLIC_ORIGIN must be an origin as a browser writes it, in lower case, with no path and no default port, such as https://gotion.example")
	}
	return value, nil
}

// serialize writes the origin of u as a browser does: in lower case, with the port only if it is not the default one of the scheme.
func serialize(u *url.URL) string {
	origin := u.Scheme + "://" + strings.ToLower(u.Hostname())
	port, err := strconv.Atoi(u.Port())
	if err == nil && port > 0 && port < 1<<16 && port != map[string]int{"http": 80, "https": 443}[u.Scheme] {
		origin += ":" + strconv.Itoa(port)
	}
	return origin
}
