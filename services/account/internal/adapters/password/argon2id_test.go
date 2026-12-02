package password_test

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"strings"
	"testing"

	"golang.org/x/crypto/argon2"

	"github.com/Bending-Forks/gotion/services/account/internal/adapters/password"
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
