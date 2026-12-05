package password

import (
	"context"
	"errors"
	"testing"
)

func TestAHashWaitsForAFreeSlotOnlyAsLongAsItsContext(t *testing.T) {
	hash, err := Argon2id{}.Hash(t.Context(), "a valid password")
	if err != nil {
		t.Fatal(err)
	}
	for range cap(derivations) {
		derivations <- struct{}{}
	}
	t.Cleanup(func() {
		for range cap(derivations) {
			<-derivations
		}
	})
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := (Argon2id{}).Hash(ctx, "a valid password"); !errors.Is(err, context.Canceled) {
		t.Errorf("Hash = %v with every slot taken, want the end of its context", err)
	}
	if _, err := (Argon2id{}).Verify(ctx, hash, "a valid password"); !errors.Is(err, context.Canceled) {
		t.Errorf("Verify = %v with every slot taken, want the end of its context", err)
	}
}
