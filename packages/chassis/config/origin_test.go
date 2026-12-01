package config_test

import (
	"testing"

	"github.com/Bending-Forks/gotion/packages/chassis/config"
)

func TestPublicOrigin(t *testing.T) {
	for _, value := range []string{"https://gotion.example", "http://localhost:5173", "https://gotion.example:8443", "http://[::1]:5173", "http://127.0.0.1:5173"} {
		t.Run("reads "+value, func(t *testing.T) {
			t.Setenv("PUBLIC_ORIGIN", value)
			if origin, err := config.PublicOrigin(); err != nil || origin != value {
				t.Fatalf("PublicOrigin = %q, %v", origin, err)
			}
		})
	}
	for _, value := range []string{"", "gotion.example", "https://", "ftp://gotion.example", "https://gotion.example/", "https://gotion.example/app", "https://gotion.example?x=1", "https://user@gotion.example", "HTTPS://Gotion.example", "https://Gotion.example", "https://gotion.example:443", "http://gotion.example:80", "https://gotion.example:0443", "https://gotion.example:", "https://gotion.example:99999", "http://127.1:5173", "http://[0:0::1]:5173", "http://[::1"} {
		t.Run("refuses "+value, func(t *testing.T) {
			t.Setenv("PUBLIC_ORIGIN", value)
			if origin, err := config.PublicOrigin(); err == nil {
				t.Fatalf("PublicOrigin = %q with PUBLIC_ORIGIN=%q", origin, value)
			}
		})
	}
}
