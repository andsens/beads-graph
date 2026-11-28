package br

import (
	"context"
	"os"
	"os/exec"
	"slices"
	"testing"
	"time"

	"github.com/andsens/beads-graph/internal/tracker"
)

// newTracker initialises a throwaway br workspace; it needs br on PATH.
func newTracker(t *testing.T) *Tracker {
	t.Helper()
	if _, err := exec.LookPath("br"); err != nil {
		t.Skip("br not on PATH")
	}
	dir := t.TempDir()
	t.Setenv("BEADS_DB", "")
	os.Unsetenv("BEADS_DB")
	cmd := exec.Command("br", "init", "--prefix", "t", "-q")
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("br init: %v: %s", err, out)
	}
	return &Tracker{Dir: dir, Actor: "test", Poll: 50 * time.Millisecond}
}

func create(t *testing.T, tr *Tracker, is tracker.NewIssue) string {
	t.Helper()
	id, err := tr.Create(context.Background(), is)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func node(g tracker.Graph, id string) *tracker.Node {
	for i := range g.Nodes {
		if g.Nodes[i].ID == id {
			return &g.Nodes[i]
		}
	}
	return nil
}

func TestGraph(t *testing.T) {
	tr := newTracker(t)
	ctx := context.Background()
	epic := create(t, tr, tracker.NewIssue{Title: "plan", Type: "epic", Labels: []string{tracker.RepoLabel("andsens/x")}})
	a := create(t, tr, tracker.NewIssue{Title: "step a", Parent: epic})
	b := create(t, tr, tracker.NewIssue{Title: "step b", Parent: epic})
	other := create(t, tr, tracker.NewIssue{Title: "elsewhere", Labels: []string{tracker.RepoLabel("andsens/y")}})
	if err := tr.AddEdge(ctx, b, a, ""); err != nil {
		t.Fatal(err)
	}
	if err := tr.AddEdge(ctx, other, a, "related"); err != nil {
		t.Fatal(err)
	}

	g, err := tr.Graph(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(g.Nodes) != 4 {
		t.Fatalf("got %d nodes, want 4", len(g.Nodes))
	}
	if n := node(g, b); n == nil || n.Parent != epic || n.Ready {
		t.Errorf("step b: %+v, want parent %s and not ready", n, epic)
	}
	if n := node(g, a); n == nil || !n.Ready {
		t.Errorf("step a: %+v, want ready", n)
	}
	for _, want := range []tracker.Edge{{From: b, To: a, Type: "blocks"}, {From: other, To: a, Type: "related"}, {From: a, To: epic, Type: "parent-child"}} {
		if !slices.Contains(g.Edges, want) {
			t.Errorf("edge %+v missing from %+v", want, g.Edges)
		}
	}

	sub := g.ForRepo("andsens/x")
	var ids []string
	for _, n := range sub.Nodes {
		ids = append(ids, n.ID)
	}
	slices.Sort(ids)
	want := []string{a, b, epic}
	slices.Sort(want)
	if !slices.Equal(ids, want) {
		t.Errorf("ForRepo(andsens/x) = %v, want %v", ids, want)
	}
	for _, e := range sub.Edges {
		if e.From == other || e.To == other {
			t.Errorf("ForRepo kept an edge to a node outside it: %+v", e)
		}
	}

	if err := tr.Close(ctx, a, "done"); err != nil {
		t.Fatal(err)
	}
	if g, err = tr.Graph(ctx); err != nil {
		t.Fatal(err)
	}
	if n := node(g, b); !n.Ready {
		t.Errorf("step b not ready after its blocker closed: %+v", n)
	}
}

func TestChanges(t *testing.T) {
	tr := newTracker(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ch, err := tr.Changes(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// mtime granularity: let the clock move past the init write
	time.Sleep(20 * time.Millisecond)
	create(t, tr, tracker.NewIssue{Title: "x"})
	select {
	case <-ch:
	case <-ctx.Done():
		t.Fatal("no change seen after a write")
	}
}
