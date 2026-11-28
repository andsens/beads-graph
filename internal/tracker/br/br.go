// Package br implements tracker.Tracker on top of the br CLI (beads_rust). It reads through br's JSON output and
// writes only through br commands, never through the database or the JSONL directly.
package br

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/andsens/beads-graph/internal/tracker"
)

// Tracker runs br. Bin is the binary (default "br"). DB is passed as --db when set; otherwise br finds its database
// the usual way (BEADS_DB, then .beads/ upwards from Dir). Actor names who writes.
type Tracker struct {
	Bin   string
	DB    string
	Dir   string
	Actor string
	// Poll is how often Changes looks at the JSONL (default 1 s)
	Poll time.Duration
}

var _ tracker.Tracker = (*Tracker)(nil)

func (t *Tracker) run(ctx context.Context, args ...string) ([]byte, error) {
	bin := t.Bin
	if bin == "" {
		bin = "br"
	}
	if t.DB != "" {
		args = append(args, "--db", t.DB)
	}
	if t.Actor != "" {
		args = append(args, "--actor", t.Actor)
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = t.Dir
	cmd.Env = append(os.Environ(), "RUST_LOG=error")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("br %s: %w: %s", args[0], err, strings.TrimSpace(stderr.String()))
	}
	return out, nil
}

func (t *Tracker) runJSON(ctx context.Context, v any, args ...string) error {
	out, err := t.run(ctx, append(args, "--json")...)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(out, v); err != nil {
		return fmt.Errorf("br %s: decoding its JSON: %w", args[0], err)
	}
	return nil
}

type issue struct {
	ID          string   `json:"id"`
	Title       string   `json:"title"`
	IssueType   string   `json:"issue_type"`
	Status      string   `json:"status"`
	Priority    int      `json:"priority"`
	Assignee    string   `json:"assignee"`
	Labels      []string `json:"labels"`
	Description string   `json:"description"`
	Notes       string   `json:"notes"`
	Parent      string   `json:"parent"`
	Deps        []struct {
		ID   string `json:"id"`
		Type string `json:"dependency_type"`
	} `json:"dependencies"`
}

// showBatch bounds the argument list of one br show call
const showBatch = 100

// Graph reads every issue with its edges: the IDs from br list, the details and edges from br show in batches, and
// readiness from br ready.
func (t *Tracker) Graph(ctx context.Context) (tracker.Graph, error) {
	var list struct {
		Issues []struct {
			ID string `json:"id"`
		} `json:"issues"`
	}
	if err := t.runJSON(ctx, &list, "list", "--all", "--limit", "0"); err != nil {
		return tracker.Graph{}, err
	}
	var ready []struct {
		ID string `json:"id"`
	}
	if err := t.runJSON(ctx, &ready, "ready", "--limit", "0"); err != nil {
		return tracker.Graph{}, err
	}
	isReady := make(map[string]bool, len(ready))
	for _, r := range ready {
		isReady[r.ID] = true
	}
	var g tracker.Graph
	for i := 0; i < len(list.Issues); i += showBatch {
		args := []string{"show"}
		for _, it := range list.Issues[i:min(i+showBatch, len(list.Issues))] {
			args = append(args, it.ID)
		}
		var issues []issue
		if err := t.runJSON(ctx, &issues, args...); err != nil {
			return tracker.Graph{}, err
		}
		for _, is := range issues {
			g.Nodes = append(g.Nodes, tracker.Node{
				ID: is.ID, Title: is.Title, Type: is.IssueType, Status: is.Status, Priority: is.Priority,
				Assignee: is.Assignee, Labels: is.Labels, Description: is.Description, Notes: is.Notes,
				Parent: is.Parent, Ready: isReady[is.ID],
			})
			for _, d := range is.Deps {
				g.Edges = append(g.Edges, tracker.Edge{From: is.ID, To: d.ID, Type: d.Type})
			}
		}
	}
	return g, nil
}

// Changes polls the modification time of br's JSONL, which br rewrites after every write, and sends when it moves.
func (t *Tracker) Changes(ctx context.Context) (<-chan struct{}, error) {
	var where struct {
		JSONL string `json:"jsonl_path"`
	}
	if err := t.runJSON(ctx, &where, "where"); err != nil {
		return nil, err
	}
	poll := t.Poll
	if poll == 0 {
		poll = time.Second
	}
	mtime := func() time.Time {
		if fi, err := os.Stat(where.JSONL); err == nil {
			return fi.ModTime()
		}
		return time.Time{}
	}
	ch := make(chan struct{}, 1)
	go func() {
		defer close(ch)
		last := mtime()
		tick := time.NewTicker(poll)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				if m := mtime(); !m.Equal(last) {
					last = m
					select {
					case ch <- struct{}{}:
					default:
					}
				}
			}
		}
	}()
	return ch, nil
}

// Create makes an issue and returns its ID.
func (t *Tracker) Create(ctx context.Context, is tracker.NewIssue) (string, error) {
	args := []string{"create", is.Title, "--silent"}
	if is.Type != "" {
		args = append(args, "-t", is.Type)
	}
	if is.Description != "" {
		args = append(args, "-d", is.Description)
	}
	if is.Parent != "" {
		args = append(args, "--parent", is.Parent)
	}
	if len(is.Labels) > 0 {
		args = append(args, "-l", strings.Join(is.Labels, ","))
	}
	out, err := t.run(ctx, args...)
	return strings.TrimSpace(string(out)), err
}

// SetStatus changes an open issue's status; closing goes through Close.
func (t *Tracker) SetStatus(ctx context.Context, id, status string) error {
	_, err := t.run(ctx, "update", id, "-s", status, "-q")
	return err
}

// Close closes an issue with a reason.
func (t *Tracker) Close(ctx context.Context, id, reason string) error {
	_, err := t.run(ctx, "close", id, "-r", reason, "-q")
	return err
}

// AddEdge makes from depend on to with the given type (blocks when empty).
func (t *Tracker) AddEdge(ctx context.Context, from, to, typ string) error {
	args := []string{"dep", "add", from, to, "-q"}
	if typ != "" {
		args = append(args, "-t", typ)
	}
	_, err := t.run(ctx, args...)
	return err
}
