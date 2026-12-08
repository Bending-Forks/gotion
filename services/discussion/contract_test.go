package main

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/Bending-Forks/gotion/packages/chassis/contracttest"
)

// Every example a consumer keeps in api/contracts/ must be in what Discussion publishes.
func TestTheContractsOfTheConsumers(t *testing.T) {
	t.Parallel()
	// The scenario of the events: Bob opens a thread, and Alice replies mentioning him.
	s := newService(t)
	id := s.open(bob)
	if code := s.do(http.MethodPost, "/v1/threads/"+id+"/comments", alice, fmt.Sprintf(`{"text":"@Bob what do you think?","mentions":[%q]}`, bob), nil); code != http.StatusCreated {
		t.Fatalf("reply: status %d", code)
	}
	published := contracttest.Outbox(t, s.pool)

	for _, example := range contracttest.Examples(t, "api/contracts/*/*.json") {
		t.Run(example.Name, func(t *testing.T) {
			contracttest.Published(t, "api", published, example)
		})
	}
}

// The events that Discussion expects of Editing, in its api/contracts/discussion/, delete the threads of their anchor:
// Page Deleted those of the page, Block Deleted only the one on the block.
func TestTheContractWithEditing(t *testing.T) {
	t.Parallel()
	for _, example := range contracttest.Examples(t, "../editing/api/contracts/discussion/*.json") {
		if example.Query != nil {
			continue
		}
		t.Run(example.Name, func(t *testing.T) {
			t.Parallel()
			e := example.Envelope(t)
			if e.Data["pageId"] != page {
				t.Fatalf("the example deletes %v, want the page of the threads, %s", e.Data["pageId"], page)
			}
			block, ok := e.Data["blockId"].(map[string]any)
			if !ok {
				block = map[string]any{"replica": 1, "counter": 1}
			}
			s := newService(t)
			onPage := s.open(alice)
			if code := s.do(http.MethodPost, "/v1/pages/"+page+"/threads", bob, fmt.Sprintf(`{"text":"And this?","blockId":{"replica":%v,"counter":%v}}`, block["replica"], block["counter"]), nil); code != http.StatusCreated {
				t.Fatalf("open a thread on the block: status %d", code)
			}
			if err := s.consume(s.handlers[e.Type], e); err != nil {
				t.Fatal(err)
			}
			threads := s.threads(alice)
			if e.Type == "BlockDeleted" && (len(threads) != 1 || threads[0].ThreadID != onPage) {
				t.Errorf("threads = %+v, want only the one on the page", threads)
			}
			if e.Type == "PageDeleted" && len(threads) != 0 {
				t.Errorf("threads = %+v, want none", threads)
			}
		})
	}
}
