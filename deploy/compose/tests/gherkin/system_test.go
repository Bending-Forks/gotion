package gherkin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"time"
)

type system struct {
	url  string
	http *http.Client
}

func composeSystem() system {
	url := os.Getenv("GOTION_URL")
	if url == "" {
		url = "http://localhost:8080"
	}
	return system{url: strings.TrimRight(url, "/"), http: &http.Client{Timeout: 5 * time.Second}}
}

type actor struct {
	id     string
	email  string
	cookie *http.Cookie
}

type response struct {
	request string
	status  int
	body    []byte
	cookies []*http.Cookie
	header  http.Header
}

func (s system) call(ctx context.Context, who actor, method, path string, body map[string]string) (response, error) {
	var payload io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return response{}, err
		}
		payload = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, s.url+path, payload)
	if err != nil {
		return response{}, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if who.cookie != nil {
		req.AddCookie(who.cookie)
	}
	res, err := s.http.Do(req)
	if err != nil {
		return response{}, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	return response{method + " " + path, res.StatusCode, data, res.Cookies(), res.Header}, err
}

func (r response) expect(status int) error {
	if r.status != status {
		return fmt.Errorf("%s returned %d, want %d, body %q", r.request, r.status, status, r.body)
	}
	return nil
}

func (r response) json(status int, result any) error {
	if err := r.expect(status); err != nil {
		return err
	}
	if err := json.Unmarshal(r.body, result); err != nil {
		return fmt.Errorf("decode %s response %q: %w", r.request, r.body, err)
	}
	return nil
}

func (s system) command(ctx context.Context, who actor, method, path string, body map[string]string, status int) error {
	res, err := s.call(ctx, who, method, path, body)
	if err != nil {
		return err
	}
	return res.expect(status)
}

func (s system) query(ctx context.Context, who actor, path string, result any) error {
	res, err := s.call(ctx, who, http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	return res.json(http.StatusOK, result)
}

func mainWorkspace(ctx context.Context, who actor) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	// Only the gateway is published. The web container can reach Account's internal API.
	cmd := exec.CommandContext(ctx, "docker", "compose", "exec", "-T", "web", "wget", "-O-", "http://account:8080/internal/v1/users/"+who.id+"/main-workspace")
	cmd.Dir = "../.."
	data, err := cmd.Output()
	if err != nil {
		if exit, ok := errors.AsType[*exec.ExitError](err); ok && len(exit.Stderr) > 0 {
			return "", fmt.Errorf("query Account main workspace for %s: %w: %s", who.id, err, strings.TrimSpace(string(exit.Stderr)))
		}
		return "", fmt.Errorf("query Account main workspace for %s: %w", who.id, err)
	}
	var result *struct {
		ID string `json:"workspaceId"`
	}
	if err := json.Unmarshal(data, &result); err != nil {
		return "", fmt.Errorf("decode Account main workspace %q: %w", data, err)
	}
	if result == nil {
		return "", fmt.Errorf("Account main workspace for %s returned %q", who.id, data)
	}
	return result.ID, nil
}

func waitFor(ctx context.Context, what string, check func(context.Context) error) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	ticker := time.NewTicker(150 * time.Millisecond)
	defer ticker.Stop()
	var last error
	for {
		if err := check(ctx); err == nil {
			return nil
		} else if ctx.Err() == nil || last == nil {
			last = err
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("wait for %s: %w (last observation: %v)", what, ctx.Err(), last)
		case <-ticker.C:
		}
	}
}
