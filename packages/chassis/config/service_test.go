package config_test

import (
	"testing"

	"github.com/Bending-Forks/gotion/packages/chassis/config"
)

func TestServiceURL(t *testing.T) {
	t.Run("the URL of a service is read from its variable", func(t *testing.T) {
		t.Setenv("MEMBERSHIP_URL", "http://membership:8080")
		url, err := config.ServiceURL("membership")
		if err != nil || url != "http://membership:8080" {
			t.Fatalf("ServiceURL = %q, %v", url, err)
		}
	})
	for _, value := range []string{"", "membership:8080", "/internal", "ftp://membership", "http://:8080"} {
		t.Run("refuses "+value, func(t *testing.T) {
			t.Setenv("MEMBERSHIP_URL", value)
			if url, err := config.ServiceURL("membership"); err == nil {
				t.Fatalf("ServiceURL = %q with MEMBERSHIP_URL=%q", url, value)
			}
		})
	}
}
