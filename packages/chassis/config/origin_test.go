package config_test

import (
	"testing"

	"github.com/Bending-Forks/gotion/packages/chassis/config"
)

func TestPublicOrigin(t *testing.T) {
	for _, value := range []string{"https://gotion.example", "http://localhost:5173"} {
		t.Run("reads "+value, func(t *testing.T) {
			t.Setenv("PUBLIC_ORIGIN", value)
			if origin, err := config.PublicOrigin(); err != nil || origin != value {
				t.Fatalf("PublicOrigin = %q, %v", origin, err)
			}
		})
	}
	for _, value := range []string{"", "gotion.example", "https://", "ftp://gotion.example", "https://gotion.example/", "https://gotion.example/app", "https://gotion.example?x=1", "https://user@gotion.example", "HTTPS://Gotion.example"} {
		t.Run("refuses "+value, func(t *testing.T) {
			t.Setenv("PUBLIC_ORIGIN", value)
			if origin, err := config.PublicOrigin(); err == nil {
				t.Fatalf("PublicOrigin = %q with PUBLIC_ORIGIN=%q", origin, value)
			}
		})
	}
}
