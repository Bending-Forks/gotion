package proxy_test

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"fmt"
	"hash/fnv"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/Bending-Forks/gotion/services/gateway/internal/proxy"
)

// key is the Sec-WebSocket-Key of the handshake, and accept the Sec-WebSocket-Accept that answers it (RFC 6455).
const key = "dGhlIHNhbXBsZSBub25jZQ=="

func accept(key string) string {
	sum := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	return base64.StdEncoding.EncodeToString(sum[:])
}

// fakeInstance starts an instance of Editing that accepts the upgrade of a WebSocket, then writes its name and the X-User-Id it got, and closes.
func fakeInstance(t *testing.T, name string) *url.URL {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, buf, err := http.NewResponseController(w).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		fmt.Fprintf(buf, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: %s\r\n\r\n%s %s %s",
			accept(r.Header.Get("Sec-WebSocket-Key")), name, r.URL.Path, r.Header.Get("X-User-Id"))
		buf.Flush()
	}))
	t.Cleanup(srv.Close)
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

// openSession opens the WebSocket of page through the gateway at addr, as alice, and returns what the instance that took it wrote.
func openSession(t *testing.T, addr, page string) string {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	fmt.Fprintf(conn, "GET /v1/pages/%s/session HTTP/1.1\r\nHost: gotion.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: %s\r\nX-User-Id: %s\r\n\r\n", page, key, alice)
	reader := bufio.NewReader(conn)
	resp, err := http.ReadResponse(reader, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols || resp.Header.Get("Sec-WebSocket-Accept") != accept(key) {
		t.Fatalf("page %s: status %d, Sec-WebSocket-Accept %q", page, resp.StatusCode, resp.Header.Get("Sec-WebSocket-Accept"))
	}
	got, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	return string(got)
}

func TestSessionOfAPageReachesTheInstanceOfItsHash(t *testing.T) {
	pages := []string{
		"7a9e0000-0000-4000-8000-000000000001",
		"7a9e0000-0000-4000-8000-000000000002",
		"7a9e0000-0000-4000-8000-000000000003",
		"7a9e0000-0000-4000-8000-000000000004",
		"7a9e0000-0000-4000-8000-000000000005",
		"7a9e0000-0000-4000-8000-000000000006",
		"6a8c0e2f-5b7d-4f9a-8c1e-4d6f8a0c2e97",
	}
	for _, n := range []int{1, 3} {
		t.Run(fmt.Sprint("N = ", n), func(t *testing.T) {
			var instances []*url.URL
			for k := range n {
				instances = append(instances, fakeInstance(t, fmt.Sprint("editing-", k)))
			}
			got := &arrivals{}
			rest := fakeService(t, "editing", got, noContent)
			gateway := httptest.NewServer(proxy.New(proxy.Services{
				Account: rest, Membership: rest, Editing: rest, Discussion: rest, EditingInstances: instances,
			}, timeout, slog.New(slog.DiscardHandler)))
			t.Cleanup(gateway.Close)

			taken := map[string]bool{}
			for _, page := range pages {
				h := fnv.New32a()
				h.Write([]byte(page))
				want := fmt.Sprintf("editing-%d /v1/pages/%s/session %s", h.Sum32()%uint32(n), page, alice)

				if answer := openSession(t, strings.TrimPrefix(gateway.URL, "http://"), page); answer != want {
					t.Fatalf("page %s: the instance wrote %q, want %q", page, answer, want)
				}
				// Editing reads the page id in lower case, so its spelling in upper case is the same page, on the same instance.
				if answer := openSession(t, strings.TrimPrefix(gateway.URL, "http://"), strings.ToUpper(page)); answer[:len("editing-0")] != want[:len("editing-0")] {
					t.Fatalf("page %s in upper case: the instance wrote %q, want %q", page, answer, want[:len("editing-0")])
				}
				taken[want[:len("editing-0")]] = true
			}
			if len(taken) != n || len(got.all()) != 0 {
				t.Fatalf("instances that took a page %v, requests to the Service of Editing %+v", taken, got.all())
			}
		})
	}
}
