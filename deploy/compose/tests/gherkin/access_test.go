package gherkin

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

type pageEntry struct {
	ID     string `json:"pageId"`
	Parent string `json:"parentId"`
	Title  string `json:"title"`
}

func (s *membershipScenario) pages(ctx context.Context, who actor) ([]pageEntry, error) {
	var result struct{ Pages []pageEntry }
	err := s.query(ctx, who, s.workspacePath("/pages"), &result)
	return result.Pages, err
}

func (s *membershipScenario) findRootPage(ctx context.Context) error {
	return waitFor(ctx, "the Research root page", func(ctx context.Context) error {
		pages, err := s.pages(ctx, s.admin)
		if err != nil {
			return err
		}
		for _, page := range pages {
			if page.Parent == "" && page.ID != "" {
				s.page = page.ID
				return nil
			}
		}
		return fmt.Errorf("no root page in %+v", pages)
	})
}

func (s *membershipScenario) pagePath(suffix string) string {
	return "/v1/pages/" + s.page + suffix
}

func (s *membershipScenario) changeBobRole(ctx context.Context, role string) error {
	if err := s.findRootPage(ctx); err != nil {
		return err
	}
	if err := s.command(ctx, s.bob, http.MethodPut, s.pagePath("/metadata"), map[string]string{"title": "Viewer edit"}, http.StatusForbidden); err != nil {
		return err
	}
	return s.command(ctx, s.alice, http.MethodPut, s.workspacePath("/members/"+s.bob.id+"/role"), map[string]string{"role": role}, http.StatusNoContent)
}

func (s *membershipScenario) bobCanEdit(ctx context.Context) error {
	const title = "Edited by Bob"
	if err := waitFor(ctx, "Bob's metadata edit", func(ctx context.Context) error {
		return s.command(ctx, s.bob, http.MethodPut, s.pagePath("/metadata"), map[string]string{"title": title}, http.StatusNoContent)
	}); err != nil {
		return err
	}
	pages, err := s.pages(ctx, s.bob)
	if err != nil {
		return err
	}
	if !slices.ContainsFunc(pages, func(p pageEntry) bool { return p.ID == s.page && p.Title == title }) {
		return fmt.Errorf("edited page %s has no title %q in %+v", s.page, title, pages)
	}
	return waitFor(ctx, "Bob's block edit", func(ctx context.Context) error {
		return s.submitBlock(ctx, map[string]string{"type": "text"})
	})
}

func (s *membershipScenario) openWorkspace(ctx context.Context, who actor, id string) error {
	if err := s.command(ctx, who, http.MethodPost, "/v1/workspaces/"+id+"/open", nil, http.StatusNoContent); err != nil {
		return err
	}
	return checkMainWorkspace(ctx, who, id)
}

func checkMainWorkspace(ctx context.Context, who actor, want string) error {
	got, err := mainWorkspace(ctx, who)
	if err == nil && got != want {
		err = fmt.Errorf("Account main workspace for %s: got %q, want %q", who.email, got, want)
	}
	return err
}

func (s *membershipScenario) openTeaching(ctx context.Context) error {
	var err error
	if s.teaching, err = s.firstWorkspace(ctx, s.bob); err != nil {
		return err
	}
	if err := s.command(ctx, s.bob, http.MethodPatch, "/v1/workspaces/"+s.teaching, map[string]string{"name": "Teaching"}, http.StatusNoContent); err != nil {
		return err
	}
	if err := s.openWorkspace(ctx, s.bob, s.teaching); err != nil {
		return err
	}
	if s.witness, err = s.register(ctx, "witness@example.com"); err != nil {
		return err
	}
	if err := s.join(ctx, s.witness, "Viewer"); err != nil {
		return err
	}
	if err := s.openWorkspace(ctx, s.witness, s.research); err != nil {
		return err
	}
	return s.prepareDiscussion(ctx)
}

func (s *membershipScenario) removeBob(ctx context.Context) error {
	return s.command(ctx, s.alice, http.MethodDelete, s.workspacePath("/members/"+s.bob.id), nil, http.StatusNoContent)
}

func (s *membershipScenario) teachingRemainsMain(ctx context.Context) error {
	// The removals share a Kafka partition and Account handles them in order.
	if err := s.command(ctx, s.alice, http.MethodDelete, s.workspacePath("/members/"+s.witness.id), nil, http.StatusNoContent); err != nil {
		return err
	}
	if err := waitFor(ctx, "Account to clear the witness's main workspace", func(ctx context.Context) error {
		return checkMainWorkspace(ctx, s.witness, "")
	}); err != nil {
		return err
	}
	return checkMainWorkspace(ctx, s.bob, s.teaching)
}

func (s *membershipScenario) openOnlyResearch(ctx context.Context) error {
	if err := s.deleteBobsFirstWorkspace(ctx); err != nil {
		return err
	}
	entries, err := s.directory(ctx, s.bob)
	if err != nil {
		return err
	}
	if len(entries) != 1 || entries[0].ID != s.research || entries[0].Name != "Research" {
		return fmt.Errorf("Research should be Bob's only workspace, got %+v", entries)
	}
	if err := s.openWorkspace(ctx, s.bob, s.research); err != nil {
		return err
	}
	return s.prepareDiscussion(ctx)
}

func (s *membershipScenario) leaveResearch(ctx context.Context) error {
	return s.command(ctx, s.bob, http.MethodPost, s.workspacePath("/leave"), nil, http.StatusNoContent)
}

func (s *membershipScenario) bobMainCleared(ctx context.Context) error {
	return waitFor(ctx, "Account to clear Bob's main workspace", func(ctx context.Context) error {
		return checkMainWorkspace(ctx, s.bob, "")
	})
}

type threadEntry struct {
	ID string `json:"threadId"`
}

func (s *membershipScenario) threads(ctx context.Context, who actor) ([]threadEntry, error) {
	var result struct{ Threads []threadEntry }
	err := s.query(ctx, who, s.pagePath("/threads"), &result)
	if err == nil && result.Threads == nil {
		err = fmt.Errorf("page %s response has no threads array", s.page)
	}
	return result.Threads, err
}

func (s *membershipScenario) prepareDiscussion(ctx context.Context) error {
	if err := s.findRootPage(ctx); err != nil {
		return err
	}
	if err := waitFor(ctx, "Bob to read the root page", func(ctx context.Context) error {
		pages, err := s.pages(ctx, s.bob)
		if err != nil {
			return err
		}
		if !slices.ContainsFunc(pages, func(p pageEntry) bool { return p.ID == s.page }) {
			return fmt.Errorf("root page %s missing from %+v", s.page, pages)
		}
		return nil
	}); err != nil {
		return err
	}
	res, err := s.call(ctx, s.admin, http.MethodPost, s.pagePath("/threads"), map[string]string{"text": "A thread for members"})
	if err != nil {
		return err
	}
	var thread threadEntry
	if err := res.json(http.StatusCreated, &thread); err != nil {
		return err
	}
	if thread.ID == "" {
		return fmt.Errorf("created discussion did not return a thread ID")
	}
	s.thread = thread.ID
	threads, err := s.threads(ctx, s.bob)
	if err == nil && !slices.Contains(threads, thread) {
		err = fmt.Errorf("Bob could not read discussion %s before losing membership, got %+v", s.thread, threads)
	}
	return err
}

func (s *membershipScenario) bobCannotEditOrRead(ctx context.Context) error {
	if err := waitFor(ctx, "Editing to deny Bob's metadata edit", func(ctx context.Context) error {
		return s.command(ctx, s.bob, http.MethodPut, s.pagePath("/metadata"), map[string]string{"title": "Unauthorized edit"}, http.StatusNotFound)
	}); err != nil {
		return err
	}
	return s.bobCannotRead(ctx)
}

func (s *membershipScenario) bobCannotRead(ctx context.Context) error {
	if err := waitFor(ctx, "Editing to deny Bob access to the page tree", func(ctx context.Context) error {
		return s.command(ctx, s.bob, http.MethodGet, s.workspacePath("/pages"), nil, http.StatusNotFound)
	}); err != nil {
		return err
	}
	if err := waitFor(ctx, "Editing to deny Bob's page session", s.sessionDenied); err != nil {
		return err
	}
	threads, err := s.threads(ctx, s.bob)
	if err != nil {
		return err
	}
	if len(threads) != 0 {
		return fmt.Errorf("Bob still reads discussions: %+v", threads)
	}
	return s.command(ctx, s.bob, http.MethodPost, "/v1/threads/"+s.thread+"/comments", map[string]string{"text": "Unauthorized comment"}, http.StatusNotFound)
}

const editingProtocolVersion = 2

type operationID struct {
	Replica int `json:"replica"`
	Counter int `json:"counter"`
}

type sessionMessage struct {
	Type    string      `json:"type"`
	Replica int         `json:"replica"`
	ID      operationID `json:"id"`
	Seq     int         `json:"seq"`
	Reason  string      `json:"reason"`
}

func joinPage(ctx context.Context, conn *websocket.Conn) (sessionMessage, error) {
	err := wsjson.Write(ctx, conn, map[string]any{"type": "joinSession", "version": editingProtocolVersion})
	if err != nil {
		return sessionMessage{}, err
	}
	var msg sessionMessage
	err = wsjson.Read(ctx, conn, &msg)
	return msg, err
}

func (s *membershipScenario) dialPage(ctx context.Context) (*websocket.Conn, error) {
	conn, _, err := websocket.Dial(ctx, s.url+s.pagePath("/session"), &websocket.DialOptions{
		HTTPClient: s.http,
		HTTPHeader: http.Header{"Origin": {s.url}, "Cookie": {s.bob.cookie.Name + "=" + s.bob.cookie.Value}},
	})
	return conn, err
}

func (s *membershipScenario) sessionDenied(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, err := s.dialPage(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = conn.CloseNow() }()
	msg, err := joinPage(ctx, conn)
	if websocket.CloseStatus(err) != 4403 {
		return fmt.Errorf("expected page session close 4403, got message %+v and error %v", msg, err)
	}
	return nil
}

func (s *membershipScenario) submitBlock(ctx context.Context, content map[string]string) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, err := s.dialPage(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = conn.CloseNow() }()
	joined, err := joinPage(ctx, conn)
	if err != nil {
		return fmt.Errorf("join Bob's Editing session: %w", err)
	}
	if joined.Type != "sessionJoined" || joined.Replica < 1 {
		return fmt.Errorf("expected Bob to join the session with a replica, got %+v", joined)
	}
	id := operationID{Replica: joined.Replica, Counter: 1}
	operation := map[string]any{
		"type": "insertBlock", "version": editingProtocolVersion, "id": id,
		"at":      map[string]any{"parent": nil, "side": "right"},
		"place":   map[string]any{"parent": nil, "key": "a0"},
		"content": content,
	}
	if err := wsjson.Write(ctx, conn, map[string]any{"type": "submitEdit", "operation": operation}); err != nil {
		return fmt.Errorf("submit Bob's block: %w", err)
	}
	var last sessionMessage
	for {
		var msg sessionMessage
		if err := wsjson.Read(ctx, conn, &msg); err != nil {
			return fmt.Errorf("wait for block %v acknowledgement: %w (last message: %+v)", id, err, last)
		}
		switch msg.Type {
		case "ack":
			if msg.ID != id || msg.Seq < 1 {
				return fmt.Errorf("expected acknowledgement of block %v, got %+v", id, msg)
			}
			return nil
		case "refused":
			return fmt.Errorf("Bob's block %v was refused: %s", id, msg.Reason)
		}
		last = msg
	}
}
