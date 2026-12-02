package config_test

import (
	"slices"
	"testing"

	"github.com/Bending-Forks/gotion/packages/chassis/config"
)

func TestInstanceURLs(t *testing.T) {
	t.Run("the instances are read in the order of their ordinals", func(t *testing.T) {
		t.Setenv("EDITING_URL", "http://editing:8080")
		t.Setenv("EDITING_INSTANCES", "http://editing-0.editing:8080,http://editing-1.editing:8080,http://editing-2.editing:8080")
		urls, err := config.InstanceURLs("editing")
		if err != nil || !slices.Equal(urls, []string{"http://editing-0.editing:8080", "http://editing-1.editing:8080", "http://editing-2.editing:8080"}) {
			t.Fatalf("InstanceURLs = %q, %v", urls, err)
		}
	})
	t.Run("unset, the one instance is the service", func(t *testing.T) {
		t.Setenv("EDITING_URL", "http://editing:8080")
		t.Setenv("EDITING_INSTANCES", "")
		urls, err := config.InstanceURLs("editing")
		if err != nil || !slices.Equal(urls, []string{"http://editing:8080"}) {
			t.Fatalf("InstanceURLs = %q, %v", urls, err)
		}
	})
	for _, value := range []string{",", "http://editing-0.editing:8080,", "editing-0:8080", "http://:8080", "http://editing-0.editing:8080, http://editing-1.editing:8080"} {
		t.Run("refuses "+value, func(t *testing.T) {
			t.Setenv("EDITING_URL", "http://editing:8080")
			t.Setenv("EDITING_INSTANCES", value)
			if urls, err := config.InstanceURLs("editing"); err == nil {
				t.Fatalf("InstanceURLs = %q with EDITING_INSTANCES=%q", urls, value)
			}
		})
	}
	t.Run("unset, the service needs its URL", func(t *testing.T) {
		t.Setenv("EDITING_URL", "")
		t.Setenv("EDITING_INSTANCES", "")
		if urls, err := config.InstanceURLs("editing"); err == nil {
			t.Fatalf("InstanceURLs = %q with neither variable", urls)
		}
	})
}
