package main

import (
	"fmt"
	"log/slog"
	"net/http"
	"testing"

	"github.com/Bending-Forks/gotion/packages/chassis/consumer"
	"github.com/Bending-Forks/gotion/packages/chassis/contracttest"
	"github.com/Bending-Forks/gotion/services/discussion/internal/adapters/kafka"
	pg "github.com/Bending-Forks/gotion/services/discussion/internal/adapters/postgres"
	"github.com/Bending-Forks/gotion/services/discussion/internal/app"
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

// The events that Discussion expects of Editing, in its api/contracts/discussion/, delete the threads of their anchor, applied by the router of the chassis
// with the handlers that main.go registers: Page Deleted those of the page, Block Deleted only the one on the block.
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
			logger := slog.New(slog.DiscardHandler)
			router := consumer.NewRouter(nil, "discussion", s.pool, logger)
			kafka.Register(router, app.NewDeleteThreads(pg.NewStore(s.pool)), logger)
			if err := router.Deliver(t.Context(), kafka.Topic, example.Raw); err != nil {
				t.Fatal(err)
			}
			switch threads := s.threads(alice); e.Type {
			case "BlockDeleted":
				if len(threads) != 1 || threads[0].ThreadID != onPage {
					t.Errorf("threads = %+v, want only the one on the page", threads)
				}
			case "PageDeleted":
				if len(threads) != 0 {
					t.Errorf("threads = %+v, want none", threads)
				}
			default:
				t.Fatalf("the test does not say what %s does", e.Type)
			}
		})
	}
}
