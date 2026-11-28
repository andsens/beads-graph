// Package tracker is the seam between the graph view and the issue tracker behind it. The view only sees these types;
// another tracker replaces br by implementing Tracker.
package tracker

import (
	"context"
	"slices"
	"strings"
)

// Node is one issue.
type Node struct {
	ID          string   `json:"id"`
	Title       string   `json:"title"`
	Type        string   `json:"type"`
	Status      string   `json:"status"`
	Priority    int      `json:"priority"`
	Assignee    string   `json:"assignee,omitempty"`
	Labels      []string `json:"labels,omitempty"`
	Description string   `json:"description,omitempty"`
	Notes       string   `json:"notes,omitempty"`
	Parent      string   `json:"parent,omitempty"`
	// Ready: open, unblocked and not deferred, as the tracker itself decides it
	Ready bool `json:"ready"`
}

// Edge points from the issue that depends to the one it depends on. Type is the tracker's own: blocks, related,
// parent-child, supersedes and so on.
type Edge struct {
	From string `json:"from"`
	To   string `json:"to"`
	Type string `json:"type"`
}

// Graph is every node and edge at one point in time.
type Graph struct {
	Nodes []Node `json:"nodes"`
	Edges []Edge `json:"edges"`
}

// NewIssue is what Create needs.
type NewIssue struct {
	Title       string
	Type        string
	Description string
	Parent      string
	Labels      []string
}

// Tracker reads the graph and writes only through the tracker's own interface.
type Tracker interface {
	Graph(ctx context.Context) (Graph, error)
	// Changes sends after each change to the tracker's data, until ctx ends.
	Changes(ctx context.Context) (<-chan struct{}, error)
	Create(ctx context.Context, issue NewIssue) (string, error)
	SetStatus(ctx context.Context, id, status string) error
	Close(ctx context.Context, id, reason string) error
	AddEdge(ctx context.Context, from, to, typ string) error
}

// RepoLabel is the label that ties an issue to a repository: repo:owner--name, since labels can't hold a slash.
func RepoLabel(repo string) string { return "repo:" + strings.ReplaceAll(repo, "/", "--") }

// ForRepo returns the part of the graph that belongs to one repository: the nodes labelled with it, the descendants
// of those that carry no repository label of their own, and the ancestors of all of them for context.
func (g Graph) ForRepo(repo string) Graph {
	label := RepoLabel(repo)
	byID := make(map[string]*Node, len(g.Nodes))
	children := map[string][]string{}
	for i := range g.Nodes {
		n := &g.Nodes[i]
		byID[n.ID] = n
		if n.Parent != "" {
			children[n.Parent] = append(children[n.Parent], n.ID)
		}
	}
	hasRepo := func(n *Node) bool {
		return slices.ContainsFunc(n.Labels, func(l string) bool { return strings.HasPrefix(l, "repo:") })
	}
	keep := map[string]bool{}
	var down func(id string)
	down = func(id string) {
		keep[id] = true
		for _, c := range children[id] {
			if n := byID[c]; n != nil && !hasRepo(n) {
				down(c)
			}
		}
	}
	for i := range g.Nodes {
		if slices.Contains(g.Nodes[i].Labels, label) {
			down(g.Nodes[i].ID)
		}
	}
	for id := range keep {
		for p := byID[id].Parent; p != "" && byID[p] != nil && !keep[p]; p = byID[p].Parent {
			keep[p] = true
		}
	}
	var out Graph
	for _, n := range g.Nodes {
		if keep[n.ID] {
			out.Nodes = append(out.Nodes, n)
		}
	}
	for _, e := range g.Edges {
		if keep[e.From] && keep[e.To] {
			out.Edges = append(out.Edges, e)
		}
	}
	return out
}
