// beads-graph serves an interactive view of an issue graph. For now it only dumps the graph the tracker adapter reads.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"

	"github.com/andsens/beads-graph/internal/tracker"
	"github.com/andsens/beads-graph/internal/tracker/br"
)

func main() {
	fs := flag.NewFlagSet("beads-graph", flag.ExitOnError)
	db := fs.String("db", "", "br database (default: br's own discovery)")
	repo := fs.String("repo", "", "only the part of the graph that belongs to this repository (owner/name)")
	fs.Usage = func() {
		fmt.Fprintln(os.Stderr, "usage: beads-graph dump [--db PATH] [--repo OWNER/NAME]")
		fs.PrintDefaults()
	}
	if len(os.Args) < 2 || os.Args[1] != "dump" {
		fs.Usage()
		os.Exit(2)
	}
	_ = fs.Parse(os.Args[2:])
	var t tracker.Tracker = &br.Tracker{DB: *db}
	g, err := t.Graph(context.Background())
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if *repo != "" {
		g = g.ForRepo(*repo)
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	_ = enc.Encode(g)
}
