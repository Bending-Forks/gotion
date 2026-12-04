// Package password hashes the passwords with Argon2id, the first choice of the OWASP Password Storage Cheat Sheet, and encodes each hash with its salt and parameters in the PHC string format.
package password

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"

	"golang.org/x/crypto/argon2"

	"github.com/Bending-Forks/gotion/services/account/internal/app"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

// The minimum parameters OWASP recommends for Argon2id: 19 MiB of memory, 2 passes, 1 lane.
const (
	memoryKiB = 19 * 1024
	passes    = 2
	lanes     = 1
	saltBytes = 16
	keyBytes  = 32
)

// Argon2id hashes each password with a random salt of its own.
type Argon2id struct{}

var (
	_ app.PasswordHasher   = Argon2id{}
	_ app.PasswordVerifier = Argon2id{}
)

func (Argon2id) Hash(_ context.Context, password string) (domain.PasswordHash, error) {
	salt := make([]byte, saltBytes)
	rand.Read(salt)
	key := argon2.IDKey([]byte(password), salt, passes, memoryKiB, lanes, keyBytes)
	b64 := base64.RawStdEncoding
	return domain.NewPasswordHash(fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, memoryKiB, passes, lanes, b64.EncodeToString(salt), b64.EncodeToString(key)))
}

// Verify hashes password again with the salt and parameters stored in hash, so a hash made with older parameters still verifies.
func (Argon2id) Verify(_ context.Context, hash domain.PasswordHash, password string) (bool, error) {
	fields := strings.Split(hash.String(), "$")
	var version int
	var memory, passes uint32
	var parallelism uint8
	if len(fields) != 6 || fields[1] != "argon2id" {
		return false, errors.New("the password hash is not a PHC string of Argon2id")
	}
	if _, err := fmt.Sscanf(fields[2], "v=%d", &version); err != nil || version != argon2.Version {
		return false, fmt.Errorf("the password hash has version %q, want %d", fields[2], argon2.Version)
	}
	if _, err := fmt.Sscanf(fields[3], "m=%d,t=%d,p=%d", &memory, &passes, &parallelism); err != nil {
		return false, fmt.Errorf("the parameters of the password hash: %w", err)
	}
	// argon2.IDKey panics below one pass or one lane.
	if passes < 1 || parallelism < 1 {
		return false, fmt.Errorf("the password hash has %d passes and %d lanes, want at least one of each", passes, parallelism)
	}
	b64 := base64.RawStdEncoding
	salt, err := b64.DecodeString(fields[4])
	if err != nil {
		return false, fmt.Errorf("the salt of the password hash: %w", err)
	}
	key, err := b64.DecodeString(fields[5])
	if err != nil {
		return false, fmt.Errorf("the key of the password hash: %w", err)
	}
	if len(key) == 0 {
		return false, errors.New("the password hash has no key")
	}
	again := argon2.IDKey([]byte(password), salt, passes, memory, parallelism, uint32(len(key)))
	return subtle.ConstantTimeCompare(again, key) == 1, nil
}
