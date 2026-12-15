package main

import (
	"net/http"
	"slices"
	"strings"
	"testing"
)

const dave = "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d"

// emails returns the email address of each profile of an answer, in its order.
func emails(r response) []string {
	var found []string
	profiles, _ := r.body["profiles"].([]any)
	for _, p := range profiles {
		found = append(found, p.(map[string]any)["email"].(string))
	}
	return found
}

func TestAUserReadsAndChangesTheirOwnProfile(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	if r := a.do(t, http.MethodGet, "/v1/users/me", alice, ""); r.status != http.StatusOK || r.body["userId"] != alice || r.body["email"] != "alice@example.com" || r.body["firstName"] != "" || r.body["lastName"] != "" {
		t.Fatalf("GET /v1/users/me = %d %v; want the profile of Alice, with no name", r.status, r.body)
	}
	if r := a.do(t, http.MethodPut, "/v1/users/me", alice, `{"firstName":" Alice ","lastName":"Liddell"}`); r.status != http.StatusOK || r.body["firstName"] != "Alice" || r.body["lastName"] != "Liddell" {
		t.Fatalf("PUT /v1/users/me = %d %v; want the new name, trimmed", r.status, r.body)
	}
	if r := a.do(t, http.MethodGet, "/v1/users/me", alice, ""); r.body["firstName"] != "Alice" || r.body["lastName"] != "Liddell" {
		t.Errorf("GET /v1/users/me = %d %v; want the name saved", r.status, r.body)
	}
	if main := mainWorkspace(t, a.pool, alice); main != research {
		t.Errorf("main workspace %q after the name changed; want Research still", main)
	}
}

func TestAnInvalidNameIsRefused(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	if r := a.do(t, http.MethodPut, "/v1/users/me", alice, `{"firstName":"Alice","lastName":"Liddell"}`); r.status != http.StatusOK {
		t.Fatalf("PUT /v1/users/me = %d %v; want 200", r.status, r.body)
	}
	// An empty part removes it, while a part left out or null is a mistake of the client, which must not erase the name.
	for _, body := range []string{
		`{"firstName":"Al\nice","lastName":""}`,
		`{"firstName":"` + strings.Repeat("a", 101) + `","lastName":""}`,
		`{}`,
		`null`,
		`{"firstName":"Alice"}`,
		`{"firstName":null,"lastName":""}`,
	} {
		if r := a.do(t, http.MethodPut, "/v1/users/me", alice, body); r.status != http.StatusBadRequest {
			t.Errorf("PUT /v1/users/me %s = %d %v; want 400", body, r.status, r.body)
		}
	}
	if r := a.do(t, http.MethodGet, "/v1/users/me", alice, ""); r.body["firstName"] != "Alice" || r.body["lastName"] != "Liddell" {
		t.Errorf("GET /v1/users/me = %d %v; want the name as it was", r.status, r.body)
	}
}

func TestARegisteredUserHasTheNameTheyGave(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	r := a.do(t, http.MethodPost, "/v1/users", "", `{"email":"dave@example.com","password":"Dave's password","firstName":"Dave","lastName":"Bowman"}`)
	if r.status != http.StatusCreated {
		t.Fatalf("POST /v1/users = %d %v; want 201", r.status, r.body)
	}
	if me := a.do(t, http.MethodGet, "/v1/users/me", r.body["userId"].(string), ""); me.body["firstName"] != "Dave" || me.body["lastName"] != "Bowman" {
		t.Errorf("GET /v1/users/me = %d %v; want Dave Bowman", me.status, me.body)
	}
}

func TestAUserReadsTheProfilesOfThoseWhoShareAWorkspaceWithThem(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	// Dave is registered but shares no workspace with anyone
	if _, err := a.pool.Exec(t.Context(), "INSERT INTO users (user_id, email, password_hash, first_name, last_name) VALUES ($1, 'dave@example.com', 'hash', 'Dave', 'Bowman')", dave); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		reader string
		asked  []string
		want   []string
	}{
		{alice, []string{bob, alice, dave, missing}, []string{"alice@example.com", "bob@example.com"}},
		{bob, []string{alice}, []string{"alice@example.com"}},
		{dave, []string{alice, bob, dave}, []string{"dave@example.com"}},
	} {
		r := a.do(t, http.MethodGet, "/v1/users?userId="+strings.Join(c.asked, "&userId="), c.reader, "")
		if got := emails(r); r.status != http.StatusOK || !slices.Equal(got, c.want) {
			t.Errorf("%s asks %v: %d %v; want %v", c.reader, c.asked, r.status, got, c.want)
		}
	}
}

func TestProfilesAreRefusedWhenMembershipIsDownOrTooManyAreAsked(t *testing.T) {
	t.Parallel()
	a := newAccount(t)
	if r := a.do(t, http.MethodGet, "/v1/users?userId="+strings.Repeat(bob+"&userId=", 100)+bob, alice, ""); r.status != http.StatusBadRequest {
		t.Errorf("101 users asked: %d %v; want 400", r.status, r.body)
	}
	a.membership.fail()
	if r := a.do(t, http.MethodGet, "/v1/users?userId="+bob, alice, ""); r.status != http.StatusServiceUnavailable {
		t.Errorf("Membership down: %d %v; want 503", r.status, r.body)
	}
	if r := a.do(t, http.MethodGet, "/v1/users?userId="+alice, alice, ""); r.status != http.StatusOK || !slices.Equal(emails(r), []string{"alice@example.com"}) {
		t.Errorf("own profile with Membership down: %d %v; want it", r.status, r.body)
	}
}
