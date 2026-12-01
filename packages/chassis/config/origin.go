package config

import (
	"errors"
	"net/url"
	"os"
)

// PublicOrigin reads PUBLIC_ORIGIN, the origin the client of Gotion is served from, written as a browser sends it in the Origin header. Only the gateway needs it.
func PublicOrigin() (string, error) {
	value := os.Getenv("PUBLIC_ORIGIN")
	u, err := url.Parse(value)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.Scheme+"://"+u.Host != value {
		return "", errors.New("PUBLIC_ORIGIN must be an origin in lower case, with no path, such as https://gotion.example")
	}
	return value, nil
}
