package config

import (
	"fmt"
	"net/url"
	"os"
	"strings"
)

// InstanceURLs reads the base URLs of the instances of a service that runs as a StatefulSet from <SERVICE>_INSTANCES (EDITING_INSTANCES for "editing"), separated by commas in the order of their ordinals. Unset, the service has one instance, at <SERVICE>_URL.
func InstanceURLs(service string) ([]string, error) {
	name := strings.ToUpper(service) + "_INSTANCES"
	value := os.Getenv(name)
	if value == "" {
		one, err := ServiceURL(service)
		if err != nil {
			return nil, err
		}
		return []string{one}, nil
	}
	urls := strings.Split(value, ",")
	for _, raw := range urls {
		u, err := url.Parse(raw)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
			return nil, fmt.Errorf("%s must list http or https URLs separated by commas, such as http://%s-0.%s:8080,http://%s-1.%s:8080", name, service, service, service, service)
		}
	}
	return urls, nil
}
