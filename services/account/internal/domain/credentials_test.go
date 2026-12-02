package domain_test

import (
	"testing"

	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

func TestOneAddressInAnyCaseIsOneEmail(t *testing.T) {
	t.Parallel()
	for address, want := range map[string]string{
		"alice@example.com":    "alice@example.com",
		"alice@EXAMPLE.com":    "alice@example.com",
		"Alice@Example.COM":    "alice@example.com",
		"ALICE@sub.EXAMPLE.ch": "alice@sub.example.ch",
	} {
		email, err := domain.NewEmail(address)
		if err != nil || email.String() != want {
			t.Errorf("NewEmail(%q) = (%q, %v), want %q", address, email, err, want)
		}
	}
}
