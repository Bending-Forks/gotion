// Package password hashes the passwords with Argon2id, the first choice of the OWASP Password Storage Cheat Sheet, and encodes each hash with its salt and parameters in the PHC string format.
package password

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"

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

var _ app.PasswordHasher = Argon2id{}

func (Argon2id) Hash(_ context.Context, password string) (domain.PasswordHash, error) {
	salt := make([]byte, saltBytes)
	rand.Read(salt)
	key := argon2.IDKey([]byte(password), salt, passes, memoryKiB, lanes, keyBytes)
	b64 := base64.RawStdEncoding
	return domain.NewPasswordHash(fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, memoryKiB, passes, lanes, b64.EncodeToString(salt), b64.EncodeToString(key)))
}
