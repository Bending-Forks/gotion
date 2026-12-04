package password_test

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"strings"
	"testing"

	"golang.org/x/crypto/argon2"

	"github.com/Bending-Forks/gotion/services/account/internal/adapters/password"
	"github.com/Bending-Forks/gotion/services/account/internal/domain"
)

func TestHashKeepsTheSaltAndParametersThatGiveTheKeyAgain(t *testing.T) {
	t.Parallel()
	first, err := password.Argon2id{}.Hash(t.Context(), "a valid password")
	if err != nil {
		t.Fatal(err)
	}
	second, err := password.Argon2id{}.Hash(t.Context(), "a valid password")
	if err != nil {
		t.Fatal(err)
	}
	if first == second {
		t.Fatal("two hashes of one password are equal: the salt is not random")
	}

	fields := strings.Split(first.String(), "$")
	if len(fields) != 6 || fields[1] != "argon2id" || fields[2] != fmt.Sprintf("v=%d", argon2.Version) {
		t.Fatalf("%q is not a PHC string of Argon2id", first)
	}
	var memory, passes uint32
	var lanes uint8
	if _, err := fmt.Sscanf(fields[3], "m=%d,t=%d,p=%d", &memory, &passes, &lanes); err != nil {
		t.Fatalf("parameters %q: %v", fields[3], err)
	}
	salt, err := base64.RawStdEncoding.DecodeString(fields[4])
	if err != nil {
		t.Fatal(err)
	}
	key, err := base64.RawStdEncoding.DecodeString(fields[5])
	if err != nil {
		t.Fatal(err)
	}
	if again := argon2.IDKey([]byte("a valid password"), salt, passes, memory, lanes, uint32(len(key))); !bytes.Equal(again, key) {
		t.Error("the salt and parameters in the hash do not give its key again")
	}
	if strings.Contains(first.String(), "a valid password") {
		t.Error("the hash contains the password")
	}
}

func TestVerifyAcceptsOnlyThePasswordOfTheHash(t *testing.T) {
	t.Parallel()
	hash, err := password.Argon2id{}.Hash(t.Context(), "a valid password")
	if err != nil {
		t.Fatal(err)
	}
	for pw, want := range map[string]bool{"a valid password": true, "a valid passwore": false, "": false} {
		if ok, err := (password.Argon2id{}).Verify(t.Context(), hash, pw); ok != want || err != nil {
			t.Errorf("Verify(%q) = (%t, %v), want %t", pw, ok, err, want)
		}
	}
}

func TestVerifyUsesTheParametersStoredInTheHash(t *testing.T) {
	t.Parallel()
	salt := []byte("sixteen byte salt")
	key := argon2.IDKey([]byte("a valid password"), salt, 3, 8*1024, 2, 24)
	b64 := base64.RawStdEncoding
	hash, err := domain.NewPasswordHash(fmt.Sprintf("$argon2id$v=%d$m=8192,t=3,p=2$%s$%s", argon2.Version, b64.EncodeToString(salt), b64.EncodeToString(key)))
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := (password.Argon2id{}).Verify(t.Context(), hash, "a valid password"); !ok || err != nil {
		t.Errorf("Verify = (%t, %v), want a match with the parameters of an older hash", ok, err)
	}
}

func TestVerifyRefusesAHashItCannotRead(t *testing.T) {
	t.Parallel()
	for _, encoded := range []string{
		"not a PHC string",
		"$argon2i$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0c2FsdA$a2V5",
		"$argon2id$v=18$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0c2FsdA$a2V5",
		"$argon2id$v=19$m=19456,t=2$c2FsdHNhbHRzYWx0c2FsdA$a2V5",
		"$argon2id$v=19$m=19456,t=2,p=1$not base64!$a2V5",
		"$argon2id$v=19$m=19456,t=0,p=1$c2FsdHNhbHRzYWx0c2FsdA$a2V5",
		"$argon2id$v=19$m=19456,t=2,p=0$c2FsdHNhbHRzYWx0c2FsdA$a2V5",
	} {
		hash, err := domain.NewPasswordHash(encoded)
		if err != nil {
			t.Fatal(err)
		}
		if ok, err := (password.Argon2id{}).Verify(t.Context(), hash, "a valid password"); ok || err == nil {
			t.Errorf("Verify against %q = (%t, %v), want an error", encoded, ok, err)
		}
	}
}
