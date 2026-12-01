---
# Generated from memos/agent-text.memo by paseo/scripts/build-agent-text.mjs (npm run agent-text). Don't edit.
name: filing-issues
description: How to write the title and description of a beads issue so the beads-graph view stays readable. Use whenever you create or retitle an issue in a beads store (br or bd, CLI or MCP).
---

# Filing issues for beads-graph

beads-graph draws a beads store as a graph. Every issue is a node with its title
on it, and the first lines of its description on its card. A long title or a
description that opens with background turns the graph into a wall of text, so
every issue you create or edit follows these rules.

## Title

At most 40 characters. Say what the issue is, in your own words.

Make the first word count: tabs and lists cut titles short. Lead with the
distinctive thing, a noun or a name: "Upload retries", not "Retry failed
uploads"; "Placer progress in the view", not "Show where a placer is looking".

- No generic verb or filler first: "Add", "Fix", "Show", "Make", "The".
- No prefix such as "View:" or "Bug:". The type and the parent say that.
- No date: the issue already records when it was created.
- No quote of the user or of an error message. Put quotes in the description.
- Name the thing to do or to know, not the conversation it came from.

## Description

Open with a summary of at most 160 characters, then a blank line, then the
rest.

The view shows the summary on the node card and the full description in its
side panel. The summary should tell a reader who sees only the card what the
issue is about and why it exists. Background, quotes, links and acceptance
details go below the blank line.

Put the user's own words in as a markdown quote: a line with who said it and
the date, then their words with `> ` at the start of every line.

## Decisions

An issue of type `decision` gets the decision itself as its title: "Layout is
manual; agents place nodes", not "Decide on layout" and not "2026-11-28 layout".
The date is already in the issue.

## Placement

You don't need to place new issues in the graph. beads-graph puts each new node
beside its parent and its placers lay it out. If the session gave you layout
tools and asked you to place what you file, follow the guidance those tools
come with.

## Model and effort

When you file an issue someone will build, record the model and effort you'd
pick for it, so a session started from the graph begins on them:

`br update <id> --agent-context '{"suggest": {"model": "<provider/model>", "effort": "<effort>"}}'`

Keep any other keys in agent_context. Leave it out for ideas and decisions to
talk through, and when unsure.

## Example

```sh
br create --type task --parent bg-12 \
  --title "Upload retries" \
  --description-file - <<'EOF'
Uploads that fail on a network error are dropped; retry them three times with backoff.

Seen on 2026-11-27 when the Wi-Fi dropped mid-sync: the log said
"upload failed: connection reset" and the file never arrived.
EOF
```

## Icons

A new idea (an issue with no parent) gets a project icon, drawn on its base in
the graph. If you filed one and have the beads-graph MCP tools, draw its icon
with graph_icon_set, following that tool's description; without those tools,
leave it.
