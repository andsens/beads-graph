# Contracts

The interfaces between the parts of beads-graph. Each part is built and tested against these, not against another
part's implementation. A change here is a change for every part: say so in the commit message.

The parts:

- **core** (Rust): reads and writes the issue graph through beads_rust, serves the web view and its API.
- **view** (web/): the graph in the browser, on canvas. Knows nothing about any harness.
- **host bridge** (paseo/ for Paseo): embeds the view and carries harness actions (sessions) between the view and
  the harness. One bridge exists; a shared bridge abstraction waits for the second one.
- **placing agents**: lay the graph out by hand through the core's MCP server (section 6).

```
issue tracker (br) ── core ──HTTP──▶ view ◀──postMessage──▶ host bridge ── harness (Paseo)
                       ▲
                       └──MCP── placing agents
```

## 1. Graph JSON

What the core serves at `GET /api/graph` and `GET /api/archive`, and what `beads-graph dump` prints (`dump` lists
archived issues too). Schema:
[`graph.schema.json`](graph.schema.json). A real snapshot for tests and development:
[`fixtures/graph.json`](fixtures/graph.json) (167 nodes, 132 edges, taken 2026-11-28).

```json
{
  "nodes": [
    {
      "id": "aim-fal.3",
      "title": "Graph UI: radial layout, pan, zoom, minimap",
      "type": "task",
      "status": "open",
      "priority": 2,
      "assignee": "claude",
      "labels": ["acct:shared"],
      "description": "…",
      "notes": "…",
      "parent": "aim-fal",
      "ready": false
    }
  ],
  "edges": [{ "from": "aim-fal.3", "to": "aim-fal.7", "type": "blocks" }]
}
```

- `id`, `title`, `type`, `status`, `priority`, `ready` are always present. `assignee`, `labels`, `description`,
  `notes`, `acceptance`, `parent` are left out when empty.
- `acceptance`: the acceptance criteria as the tracker holds them (br: markdown, usually a `- [ ]` / `- [x]`
  checklist). The view shows them read-only.
- `type`: the tracker's issue type (`task`, `bug`, `feature`, `epic`, `decision`, `chore`, `docs`, `question`, …).
  Unknown values are allowed; show them like `task`.
- `status`: `open`, `in_progress`, `blocked`, `deferred`, `closed`, or a project-defined one. `closed` is done.
- `ready`: the tracker's own answer to "open, unblocked, not deferred". The view never computes readiness itself.
- `blocked`: `true` when the tracker counts the issue as held up by open blockers (br: its blocked set, as `br blocked`
  lists it); left out otherwise. The view never computes it itself either.
- `suggest`: the model and effort whoever filed the issue suggests for a session on it (aim-fal.87), `{"model":
  "provider/model", "effort": "<thinking option ID>"}`, either part left out when missing; the whole field left out
  without either. br keeps it in the issue's `agent_context` JSON under the key `suggest`
  (`br update --agent-context '{"suggest": {...}}'`), beside whatever other keys are there. A start from the view
  preselects it (section 4).
- An edge points from the issue that depends to the one it depends on. `type`: `blocks` (only these define
  dependency depth), `parent-child` (from child to parent; mirrors `parent`), `related`, `supersedes`,
  `duplicates`, `waits-for`, `caused-by`, or others. Unknown types are drawn like `related`. The view draws
  `related` and the other types only while one of their ends is selected or hovered; `blocks` and `parent-child`
  always (aim-fal.22).
- Labels with meaning: `acct:<account>` (whose work), `repo:<owner>--<name>` (which repository; `/` can't be in a
  label), `idea` (an idea, not yet a plan), `open-decision` (a decision waiting on someone).
- "Waits on Anders" in the view means `assignee == "anders"` and status not `closed`. The name comes from the view's
  configuration, not from the data.

## 2. Core HTTP API

Served on `127.0.0.1` with a port the core picks; it prints `listening <url>` as the first line on stdout, so a
bridge that starts it can read the URL.

| Method and path | Answer |
|---|---|
| `GET /` | the view (embedded static files) |
| `GET /api/graph` | Graph JSON, the whole graph without its archived issues (label `archived`, aim-fal.83.1) and the edges that touch them. Placement, locks and the layout MCP tools work on this graph too |
| `GET /api/graph?repo=<owner>/<name>` | Graph JSON, the part that belongs to that repository: nodes labelled `repo:<owner>--<name>`, their descendants without a `repo:` label of their own, and the ancestors of all of them |
| `GET /api/events` | server-sent events; `event: graph` with an empty data line after every change to the graph, `event: layout` after every change to the layout (below), `event: placement` when unplaced nodes wait for a placer (below), `event: attention` after every layout MCP call that names a region or nodes (section 6), `event: highlight` when an agent highlights part of the graph or highlights are dropped (section 6), `event: sections` after every change to the sections (below), `event: icons` with `{"id": "<root>"}` after a project icon was set or dropped (below), `event: locks` with the body of `GET /api/locks` after every change to the locks (below; empty data after a client fell behind: fetch them), and in dev mode `event: reload` after every rebuild of the view |
| `GET /api/layout` | `{"positions": {"<id>": {"x": 0.0, "y": 0.0, "pinned": false}}, "routes": {"<from> <to>": [{"x": 0.0, "y": 0.0}]}}`; `routes` left out when there are none |
| `PUT /api/layout` | the same shape; replaces the stored positions and routes |
| `PATCH /api/layout` | `{"positions": {"<id>": {"x": 0.0, "y": 0.0, "pinned": true}, "<id>": null}, "routes": {"<from> <to>": [{"x": 0.0, "y": 0.0}], "<from> <to>": null}}`, either part optional; sets the positions and routes named, drops those given as `null` (a route also as `[]`), keeps the rest; routes follow their ends (below) |
| `GET /api/sections` | `{"sections": [{"id": "<name>", "label": "…", "scheme": "…", "ids": ["<id>", …]}]}`: the sections placers defined (below), in the order they were first set |
| `GET /api/bases` | `{"bases": [{"id": "<root>", "title": "…", "outline": [[0.0, 0.0], …], "nodes": 12}]}`: the project bases (below) as the layout has them now, in graph order; `outline` a closed polygon in layout units, `nodes` how many placed nodes are on it; `collapsed` (`{"x", "y", "width", "height"}`, left out when not) on a collapsed idea (section 2): where its node goes and its full size |
| `GET /api/icons` | `{"icons": {"<root>": "<svg …>…</svg>"}, "colors": {"<root>": "#rrggbb"}, "accents": {"<root>": "#rrggbb"}, "missing": ["<root>", …]}`: the stored project icons, the base colours and the accent colours chosen with them (below; icons set before accents have none), and the project roots without an icon, in graph order |
| `GET /api/highlights` | `{"highlights": [<the data of event: highlight>, …]}`: the highlights still showing, oldest first, each with the `seconds` it has left, `"held": true` while its countdown waits, and `age`, the whole seconds since it came (section 6); kept in memory only, so a view that opens later shows them too |
| `POST /api/highlights/countdown` | `{"run": true}`: the user is active on a view, every held highlight counts down from what it has left; `{"run": false}`: the user points at the log, every highlight counting down holds where it is (section 6); `204` |
| `DELETE /api/highlights` | drops every highlight (the log's `Clear all`, section 6) and sends `event: highlight` with their IDs in `clear` (none when none showed); `204` |
| `DELETE /api/highlights/{id}` | drops that highlight (an `×` in the log, section 6) and sends `event: highlight` with `clear: [<id>]`; `204`, or `404` when it no longer shows |
| `GET /api/locks` | `{"locks": [{"id": "l3", "holder": "<agent ID>", "name": "Placer (aim-fal)", "job": "rearrange", "scope": "idea:aim-fal", "ids": ["<id>", …], "age": 40, "expires": 112, "box": {"x0": 0.0, "y0": 0.0, "x1": 0.0, "y1": 0.0}}], "lease": 120}`: the scope locks that hold (below), oldest first; `name` left out when none was given, `ids` only for the scope `nodes`, `box` left out when none of the lock's nodes is placed; `age` and `expires` in whole seconds; `lease` the seconds a lock holds without a renewal |
| `POST /api/locks` | `{"holder": "<agent ID>", "name": "…", "job": "rearrange" \| "placement" \| "icons" \| "manual", "scope": "everything" \| "idea:<id>" \| "repo:<owner>/<name>" \| "nodes", "ids": ["<id>", …]}` (`name` optional, `ids` for `nodes`): takes a lock; `201` and the lock as listed; `409` `{"error": "<who holds what since when>", "conflicts": [<locks>], "ids": ["<id>", …]}` when its scope shares a node with another holder's lock (`ids`: for `nodes`, those of the named nodes in the way); `400` `{"error": …}` for an unknown scope, no IDs, or an issue not in the graph |
| `PATCH /api/locks/{id}` | `{}` renews the lock's lease, `{"holder": "<agent ID>"}` also hands it to that agent; `200` and the lock, `404` when it doesn't hold (released, run out, or the core restarted) |
| `DELETE /api/locks/{id}` | releases the lock; `204`, `404` when it doesn't hold |
| `PUT /api/placement` | `{"auto": true}` or `false`: the placement mode (below), stored in the graph files (below); applies to nodes that turn up from then on |
| `GET /api/placement` | `{"unplaced": ["<id>", …], "auto": true, "workspace": "<dir>"}`: the unplaced nodes (below), in graph order, the placement mode, and the directory of the graph's br workspace (the one holding `.beads`), where a placer runs; `workspace` is left out when the core doesn't know it |
| `GET /api/workspace` | `{"dir": "<dir>", "repo": "<owner>/<name>"}`: the directory of the graph's br workspace and the repository it is in (its git remote `origin`, read from the git config, so the core needs no git); each left out when unknown |
| `POST /mcp` | the layout's MCP server (section 6) |
| `GET /api/camera?view=<view>` | `{"x": 0.0, "y": 0.0, "zoom": 1.0}`, where that view was left; 404 when none is stored |
| `PUT /api/camera?view=<view>` | the same shape; stores it for that view, leaving the other views' cameras as they are |
| `GET /api/comments?id=<id>` | `{"comments": [{"author": "anders", "text": "…", "createdAt": "<RFC 3339>", "steering": true}]}`, the issue's comments oldest first; 404 for an unknown issue |
| `POST /api/comments` | `{"id": "<id>", "text": "…", "steering": false}`; files the comment through the tracker as the user (section on writes by hand below) and answers it in the shape above; 400 without text, 404 for an unknown issue |
| `POST /api/decisions/answer` | `{"id": "<id>", "text": "…"}`; answers an open decision (Anders, on aim-fal.53): files the text as a comment through the tracker as the user (section on writes by hand below), verbatim apart from surrounding whitespace, then takes the `open-decision` label off, and answers the comment in the shape above. The issue stays open: whoever picks it up acts on the answer. 400 without text, 404 for an unknown issue, 409 for an issue that isn't a decision with the `open-decision` label |
| `POST /api/issues/title` | `{"id": "<id>", "title": "…"}`; renames the issue through the tracker as the user (below), surrounding whitespace dropped; `204`. 400 without a title, 404 for an unknown issue, 409 with br's words when br refuses (longer than its 500 characters). The filing rule's 40 characters are the view's hint, not a refusal |
| `GET /api/issues/status?id=<id>` | `{"status": "open", "targets": ["in_progress", "blocked", "deferred"], "close": true, "reopen": false, "blockers": ["<id>", …]}`: what the user may do with the issue's state now (below). `targets`, the other statuses `POST /api/issues/status` takes from here: the statuses of br's workflow policy when it enforces a set (`.beads/policy.yaml`, `workflow.strict`), else `open`, `in_progress`, `blocked` and `deferred`; only those its transition rules allow from the status now, never `closed` or `tombstone`, no `in_progress` while open blockers keep it from starting (`blockers`, left out when none); empty for a closed issue. `close`: the issue isn't closed and the workflow lets it close from here (br's close gates still decide). `reopen`: the issue is closed and the workflow lets it open again. 404 for an unknown issue |
| `POST /api/issues/status` | `{"id": "<id>", "status": "<status>"}`; changes the status through br's storage as the user, with br's checks (the workflow's statuses and transitions, no starting blocked work); `204`. Closing and reopening have their own: 409 for `closed` or `tombstone` and for a closed issue. 400 without a status, 404 for an unknown issue, 409 with br's words when br refuses |
| `POST /api/issues/close` | `{"id": "<id>", "reason": "…"}`; closes through br's close command as the user, so br's close-policy gates apply and it refuses a blocked issue as `br close` does; the reason is br's close reason; `204`. 400 without a reason, 404 for an unknown issue, 409 with br's words when br refuses |
| `POST /api/issues/reopen` | `{"id": "<id>", "reason": "…"}` (`reason` optional); opens a closed issue again as the user, with what `br reopen` writes: status `open`, the close and defer fields cleared, the reason as br's transition comment `Reopened: <reason>`; the workflow's transition rules apply; `204`. 404 for an unknown issue, 409 for an issue that isn't closed or when br refuses |
| `GET /api/archive` | Graph JSON of the archived issues and the edges between them (aim-fal.83.1) |
| `POST /api/archive` | `{"id": "<id>", "archived": true, "dryRun": false}` (`archived` and `dryRun` optional); archives the issue with its whole subtree (every issue below it by parent), or with `archived: false` brings the subtree back, by putting the `archived` label on every issue of it or taking it off, as the user; `200` with `{"ids": [...], "open": [...]}`: the subtree, and those of it that aren't closed, for a confirmation before archiving work that isn't done. `dryRun` answers the same and writes nothing. Archived issues keep their stored positions; bringing them back drops those first, so the core places the subtree again beside its parent like new issues and announces it to a placer. 404 for an unknown issue, 409 with br's words when br refuses |

Writes by hand (aim-fal.75, Anders, 2026-11-30: "There should be the ability to manually rename a node, and change
its state (e.g. close it)"): the side panel renames an issue and changes its state through the four `/api/issues/`
calls above, and every one goes through br, so its audit trail and policies apply. They carry the user as their actor
in br's audit trail: `$USER` of the core, else br's configured actor. Comments and decision answers from the view carry
the same actor (Anders, 2026-12-01, on aim-fal.75: "Assuming you didn't hard code my name into the code and this is
simply something you do without instruction that's fine"), so a decision answer no longer starts with the `User: ` of
aim-fal.53; answers filed before that keep it as plain text. New issues from the marker tool keep br's configured
actor. In the panel the title opens a field on a click
or on its pencil (Enter saves, Esc cancels) with a count against the filing rule's 40 characters that turns orange past
it but saves a longer title all the same; below the chips a choice of the status, holding the status now and the
`targets`, changes it on the spot; `Close…` opens a box for the reason, which closing needs; a closed issue has
`Reopen` instead; why the issue can't start, while blockers keep it, shows under the choice with links to them. A
refusal shows in br's words under the control and the panel keeps what it showed. The card stays as it is.

Positions are the view's state, not the tracker's: the core keeps them in its own file, keyed by issue ID.

Scope locks (aim-fal.73, Anders, 2026-11-30: "sounds like a lock tbh", "And it replaces those "manual" highlights by
the agent"): every job that writes the layout holds a lock on its scope in the core, so two jobs never arrange the
same nodes at once, and the view shows each lock as where work happens (section 6). A lock has a holder (the agent ID
from `?agent=` on the MCP URL), a scope and a lease of 120 s. Scopes: `everything`; `idea:<id>`, the issue and its
descendants through `parent`; `repo:<owner>/<name>`, the nodes labelled `repo:<owner>--<name>` and their descendants
without a `repo:` label of their own (no ancestors); `nodes`, the IDs given, and for the job `placement` also their
siblings (the other children of their parent, which a placer may move a little to make room). A lock's nodes follow
the graph as it is at each check. A holder holds one lock; taking another replaces it. Locks of different holders
whose scopes share a node refuse each other (`409`, saying who holds what, for what, since when); `everything` shares
with any. Each MCP call of the holder renews the lease, and so does `PATCH`; a lock nobody renews for a lease runs out.
Locks are in memory only: a restarted core holds none.

A layout write through the MCP server (`layout_place`, `layout_move`, `layout_arrange` with `place`, `layout_route`,
`graph_icon_set`) goes through only inside the caller's own lock: every node written in its scope (a move with
`subtree` counts the subtree; a route needs one end in it), and none in another holder's lock. Otherwise it is
refused as a tool error that says why and changes nothing: no lock (with how to take one, `layout_lock`, section 6,
or, for a lock that ran out, when and how to take it again), the nodes outside, or the other lock. Reads need no lock.
The core's own writes (new nodes beside their parent, the push of neighbours, aim-fal.46) and the view's
(`PUT`/`PATCH /api/layout`, the user's hand) need none either.

The graph files (aim-fal.62, Anders, 2026-11-30: "Go for it"): what describes the graph lives in the repository
beside the br store, in `.beads/graph/`, so it travels with the issues between machines and users: `layout.json`
(positions and routes), `icons.json` (section 2, project icons), `placement.json` (the placement mode) and
`sections.json`. They sit where the store sits, with no absolute path in them. The core writes them atomically (a temporary
`.<file>.<pid>.<n>.tmp` beside, synced to the disk, renamed over, the directory synced: a crash leaves the old file or
the new one, whole; aim-fal.68) and stably for git: keys sorted, the top two levels one entry per line (a node's
position, a route, an icon on one line each), deeper levels on the line of their entry, a newline at the end. It reads
them on every request and looks at them every second for changes it didn't write (a commit from another machine
pulled into the repository); after one it sends `event: layout`, `event: icons` or `event: sections` with an empty
data line, and the clients fetch that whole; a changed file that is empty or doesn't parse (half written) counts only once
it parses. A file that is empty or broken never replaces good data (aim-fal.68): while running, the core serves and
builds on the last copy that parsed and says so on stderr, and the next change writes that copy back with the change;
at start it restores the file from the newest version in git that parses, else from the old backup below, and says
so; with neither, reads fail (500) and nothing writes over the file but `PUT /api/layout`. `GET /api/layout` failing
or empty, the view draws no positions of its own: before its first layout it shows a quiet "Waiting for the layout"
and tries again every 2 s, after it keeps the positions it has. The cameras stay per machine under `$XDG_STATE_HOME/beads-graph/`
(default `~/.local/state/beads-graph/`), in `<name>.cameras.json`, `<name>` being the canonical path of the `.beads`
directory with `%` and `/` percent-encoded. Before aim-fal.62 the graph files were there too (`<name>.json`,
`<name>.icons.json`, `<name>.placement.json`, `<name>.sections.json`); on start the core copies each into
`.beads/graph/` where that file is missing there and the old one exists, and leaves the old one as a backup. Committing
the graph files is the job of whoever commits `issues.jsonl` (on the machines of Anders the unit `agent-beads-commit`).
Coordinates are in layout units, x to the right and y downwards. `pinned` says someone placed the node (through MCP;
the view writes no positions, aim-fal.24), as opposed to a position nobody chose. `auto: true` (left out when false) marks a
spot the core chose by its simple rule (below).

Edge routes (aim-fal.23, Anders, 2026-11-29): the agent that places nodes also routes edges, by storing bend points
(waypoints) per edge in the same file, keyed `"<from> <to>"` with the edge's ends as in graph JSON (a parent link runs
from the child). The view draws an edge from `from` through the waypoints in order to `to` as a polyline with rounded
corners, and straight where it has none; either way it ends at the node outlines. A straight edge meets them along
its line. A routed one ends on a side of a box its end segment comes in square to (aim-fal.25): where the waypoint
next to an end lies level with the box (beside it, within its height), at the left or right side at the waypoint's
height; where it lies straight above or below the box (within its width), at the top or bottom at the waypoint's x;
otherwise along its last segment towards the centre, cut at the outline. The crossings checks (section 6) take routed
edges the same way.
Waypoints are free points, no grid; the guidance asks for horizontal and vertical segments where the nodes allow them.
A route follows its ends (decided 2026-11-29): a write that moves both ends of a routed edge by the same offset moves
its waypoints along; a write that moves or drops one end on its own (or moves the two by different offsets) drops
the route. A place, move or placing arrange (section 6) also drops the routes it leaves running through something
they didn't run through before it (aim-fal.84): the box of a node other than the edge's ends, or the base of a project
neither end is on (a collapsed idea: its node); the answer names them in `unrouted`, as for a moved end. A route that
already ran through something stays. What followed is part of the write's change, in its `event: layout`. Routes of edges that left the graph
stay stored, and nobody reads them.

Unplaced nodes (Anders, A and B, 2026-11-29): a node is unplaced when it has no stored position or its position has
`auto: true`. The 1341 positions stored before this (radial output, `pinned: false`, no `auto`) count as placed. After
every change to the graph, and once at its start, the core gives every node without a stored position a spot of its
own with `auto: true`. Where depends on the placement mode (Anders, 2026-11-29; `PUT /api/placement`, true when never
set):

- Automatic placement on: beside its parent, else beside a node it shares an edge with, else on an island in free
  space near the origin, keeping the clearance of section 6 from everything placed (an island 150 units). Parents go
  before their children. A placer places them (section 4).
- Automatic placement off: in the to-be-placed area, a grid of slots 6 wide, 160 units apart across and 70 down,
  starting 300 units right of the rightmost node someone placed (no `auto`) and level with the topmost one; each node
  takes the first free slot, in graph order. Nobody places them on their own: a Rearrange places those in its scope, or
  a placer someone starts. That is a layout write like any other, with its `event: layout`. A node stays unplaced until a writer
stores a position for it without `auto` (`layout_place` or `layout_move`).

The core announces unplaced nodes as `event: placement` with `{"ids": ["<id>", …]}`, every unplaced node at that
moment: once new nodes have stopped turning up for 20 s, at most 120 s after the first of a batch, and again every
15 minutes while some stay unplaced. Whoever dispatches placers listens to it (the host bridge, section 4), so a batch
of new nodes gets one placer.

The layout has several writers: agents through MCP, and the core itself (its `auto` spots). The view writes none
(aim-fal.24): nodes can't be dragged, and it only reads the layout and its events. A writer over HTTP sends only what
it changed, with `PATCH`; `PUT` is for replacing the layout whole. After every write the core sends `event: layout` to every client, its data
line the change as JSON on one line: `{"positions": {"<id>": {"x": 0.0, "y": 0.0, "pinned": true}, "<id>": null},
"routes": {"<from> <to>": [{"x": 0.0, "y": 0.0}], "<from> <to>": null}}` (`null`: dropped; `positions` always there,
possibly empty; `routes` only when a route changed, also those that followed a move), or after a `PUT`
`{"replace": true, "positions": {…}, "routes": {…}}` with the whole layout (`routes` left out when there are none). A writer gets its own
change back too. An `event: layout` with an empty data line means the client missed changes (it fell behind the
stream) and fetches `GET /api/layout` whole. A client applies layout events to what it shows and keeps them: a view
that is open while an agent places nodes moves them there and never writes its older positions back over them.

Project bases (aim-fal.46, Anders, 2026-11-29): a node at the top of a tree (no parent in the graph) that some node
names as its parent is the root of a project. The view draws it as the project's base, a smooth shape under all its
descendants, instead of as a box, and draws no edges between it and the nodes on its base, parent links or any other
(Anders, 2026-11-29: they are in the base, the edge is implicit); edges from outside the project end on the base's rim. A root
without children stays a box. The core works the outline out from the positions and never stores it: an iso line of
a blended field round the placed descendants (the root's own box while none is placed), with no straight runs
(Anders, 2026-11-29): each node adds an elliptical blob, its box grown by 30 units, reaching 1.7 times that far, so a
lone node gets 30 units all round, near nodes blend into one shape that bulges round each and dips between them, and
groups too far apart to blend are joined by necks along the shortest links between them: each bows a little to one side
(12 % of its length, at most 90 units, alternating) and narrows from about 48 units wide at its ends to about 34 in
its middle (Anders, 2026-11-29). The
outline is its outer contour at even spacing (about 5 units), lightly smoothed; the push tests a coarser copy of the
same line (about 12 units). `GET /api/bases` serves the outlines; the view
fetches them again shortly after every `event: graph` and `event: layout`. The root keeps its stored position: it
moves with its project, and is where new children land, but is not drawn. The view draws a base under the edges and
nodes in the base colour chosen with the icon (below), faint (fill 10 % in light, 13 % in dark, border 35 % and 40 %),
or a neutral fill without one, with the project icon large and translucent over it (20 %; where it reaches past the
outline it isn't cut off but shows dimmer, at 0.4 of that: Anders, 2026-11-30) and the root's title on its top edge.
The title reads in full (Anders, 2026-11-30: "Sometimes the ellipsis feel a bit overzealous"): past a narrow base,
centred over it, up to 240 px on one line, else on two lines (the second on the edge, the first above it), each up to
240 px; where that would run into the title of another base, slid aside by up to a third of its width, else wrapped
onto two lines within its own base. Only what still doesn't fit is cut with "…".
Zoomed out, over the band where the status rings give way to colour blobs (zoom 1.19 to 0.38), the icon moves from
under the edges and nodes to over them, evenly at 45 % with the dimming past the outline gone, so the blobs and their
pulses still show through it.
A base takes its root's scope (dim, faded). The base itself takes no clicks and shows nothing on hover (Anders,
2026-11-29): a click there is a click on empty canvas. A click on its title selects the root and opens its card,
beside the title (Anders, 2026-11-30: "the base card should open next to the text"): right of it, or left where the
canvas ends, its bottom level with the bottom of the title; the selected root outlines its base.

Collapsed ideas (aim-fal.55, Anders, 2026-11-29): an idea collapses on its own once everything in it is closed, the
root and every node below it, and a new open issue in it expands it again. The core decides it from the statuses and
serves it with the base (`collapsed`, `GET /api/bases`); `layout_read` marks the root `collapsed: true` and each node
on it `folded_into` the root. The view draws a collapsed idea as one node in place of its base and the nodes on it
(Anders, 2026-11-30: "When collapsed, we already have the perfect icon and color to represent that base"): a rounded
box filled with the base colour (30 % into the background in light, 32 % in dark, the neutral base fill without
one), bordered like its base (the accent colour where there is one), the project icon on its left and the title of the root beside it, bold, wrapped as in the box of a
sun epic; 118 units wide (4 + a 22-unit icon + 4 + 84 for the text + 4) and as tall as the title needs, at least 29
(src/boxes.rs `collapsed_size`, web/src/boxes.ts). It sits in the middle of the bounds of the outlines its base goes
round, so it stays where the project was. It is labelled as a done node. An edge between a node on it and a node
outside ends at the collapsed node; edges inside it aren't drawn, and several between the same two ends are drawn once.
The nodes on it keep their stored positions, and its base keeps its room in the checks and the push (section 6) as if
it were open, so it opens exactly as it was, clear of its neighbours.

A click on a collapsed node opens the card of its root, as on any node (Anders, 2026-11-30); it no longer opens the
idea. The card of a project root (collapsed or not) has two buttons beside More: Focus, which scopes the view to the
project (scope=idea with the root as its sun; in that view the button reads "← Everything" and goes back), and
Collapse or Expand. Expand opens a collapsed idea and Collapse folds an open one into its node, also a project that
still has open issues; a project collapsed by hand is drawn the same way, its node worked out by the view in the middle
of the bounds of its outline at the size of `collapsed_size`. Either holds until the button is pressed again. A fly-to
to a node on a collapsed idea opens it for now, and so does a selection that the idea collapses round; such an idea
folds back when a node outside it is selected, and a click on empty canvas leaves it open. Which ideas are open or
collapsed by hand is state of the view alone, kept in the core neither for the checks nor for other tabs: a reload
shows the ideas the core collapses collapsed and the rest open, except one the restored selection is on.

The push (aim-fal.46): after every `layout_place` and `layout_move` (section 6), for every project whose base the
write changed, the units its new base comes too close to and its old base did not move away, whole: another project
(its base, with every node on it and its root) or a root without children (its box). Too close: less than 10 units
between a base and anything, 20 between two boxes. Each unit moves once per push, the shortest way that clears it of
every unit fixed so far (the projects the write changed and the units moved before it), along one of 16 directions or
straight away from its pusher (centre to centre), never more than 90 degrees off straight away, a move off that line
counting as up to 50 % longer (15 % at 45 degrees), so a unit goes the way the project grows unless another way is
clearly shorter; then it pushes in turn. Pairs that were
too close before the write are left as they are. The projects the write changed never move. Tests use the real
shapes; where they give no clear spot within reach (a unit caught in a dent), that search uses the convex hulls.
The moves are part of the write: one `PATCH` with one `event: layout`; routes inside a moved unit move along, routes
between it and the rest are dropped (section 2).

Project icons (aim-fal.46, aim-cxzq): one SVG per root (an issue at the top of a tree), and with it the colour of the
base (`#rrggbb`, Anders, 2026-11-29: the icon model picks it) and an accent colour that goes with it (`#rrggbb`,
Anders, 2026-11-30: "Could we have it decide on base and accent color?!"; the icon may use both, the view draws the
rim of the base in it), stored by the core in a graph file
(`icons.json`, above), set and dropped only through `graph_icon_set` (section 6). The core
accepts one `<svg>` element with a viewBox, at most 12 kB, without scripts, event handlers, foreign objects, images,
entities or links outside the file. The view shows it as an image (which runs and loads nothing) on the project's
base. Who draws it: in Paseo the host bridge (section 4), elsewhere the session that files the idea, by the filing
skill.

Sections (aim-fal.44) are on hold (2026-11-29): the MCP server offers no section tools, `layout_read` answers carry
no `sections`, and the view draws no frames. `GET /api/sections` and `event: sections` stay. What follows is the design
for when they are switched back on.

Sections (aim-fal.44): a placer may group nodes it laid out together by one placement scheme into a section: an
`id` it names (unique in the graph; by convention the root issue first, `aim-fal/core`), a `label`, the `scheme` (free
text, the catalogue in the description of `layout_metrics`) and the node `ids`. The core keeps them per graph in a graph file
apart from the layout (`sections.json`, above), so a `PUT /api/layout` leaves them be. Only the MCP tools write them (section
6). After every change the core sends `event: sections`, its data line the whole list in the shape of `GET
/api/sections`; one with an empty data line means the client missed changes and fetches `GET /api/sections`. A
section keeps IDs that leave the graph; the view skips them. The view draws each section as a light rounded frame
around where its nodes are drawn now (so it follows layout changes as they come), with room below for their titles
and the label on its top edge, under the edges and nodes, in both themes. A frame takes the strongest scope of its
nodes: very dim when all of them are outside the scope, faded when all are context. Frames are not interactive.

The camera is the view's state too, one per view and graph, on the machine (the graph files above): `x` and `y` are the layout point at the
centre of the canvas, `zoom` is CSS pixels per layout unit. `<view>` names the view by its scope: `everything`,
`repo:<owner>/<name>` or `idea:<id>`. The view reads its camera on load (a view never opened starts zoomed to fit;
`focus` in the URL wins over the stored camera) and writes it after the camera comes to rest, so a view reopens where it
was left across restarts of the core and of the host.

Comments: `steering` marks a message for a session that the view held back because the node is blocked (section 4);
it is left out when false. The tracker stores it as the text with the prefix `Steering held back while the node is
blocked: `, so an agent reading the issue (`br show`) sees it was held back, and the core turns that prefix back into
`steering`. A filed comment changes the graph, so `event: graph` follows it.

Other writes to the graph (create, status, close, edges) are not part of the API.

Dev mode, for iterating on the view: `beads-graph serve --dev <web-dir>` serves the view from `<web-dir>/dist` on disk
instead of the embedded copy, rebuilds it on every change to `<web-dir>/src` or `<web-dir>/static` (esbuild), and
sends `event: reload`. The view reloads itself on that event and comes back where it was, from its URL (section 3)
and the stored layout.

Marker tool, dev mode only: the view offers a marker. With it active, a click on the canvas (on a node or on empty
space) opens a text box; the note is posted to `POST /api/dev/annotations` as
`{"text": "…", "nodeId": "aim-…" | null, "x": 0.0, "y": 0.0, "url": "<the view's URL at that moment>"}`, with `x`/`y` in
layout units. The core files each note as an issue in the tracker: type `task`, labels `view-feedback` plus the
account label of the graph's root it sits under (else `acct:shared`), a child of the issue configured with
`--feedback-parent <id>`, the text as title (shortened) and description, and the node, coordinates and URL in the
description, so whoever works on the view finds it with the rest of the work and can open the exact spot. The answer is
`{"id": "<new issue ID>"}`. `GET /api/dev/annotations` answers `{"annotations": [{"id": "aim-…", "text": "…",
"nodeId": "aim-…" | null, "x": 0.0, "y": 0.0, "url": "…"}]}` with the notes filed so far that are still open (issues
labelled `view-feedback` under the feedback parent); the view calls it on load to learn that it runs in dev mode and to
show the open notes as pins. Without `--dev` neither endpoint exists (404), and the view shows no marker.

## 3. View URL

`GET /` takes these query parameters, so a bridge configures the view through the URL it embeds:

| Parameter | Values | Default |
|---|---|---|
| `scope` | `everything`, `repo`, `idea`; a scope highlights its nodes and draws every other node very dim (Anders, aim-fal.28), and the status line counts the issues in scope. `repo` naming the repo of the issue store (`GET /api/workspace`) opens as `everything`; a repo without issues shows everything dim. The status line says which | `everything` |
| `repo` | `<owner>/<name>`, with `scope=repo` | — |
| `id` | an issue ID, with `scope=idea`: that issue's system (it, its descendants, and the nodes they share edges with, faded); the rest dim | — |
| `focus` | an issue ID to fly to and open (below) | — |
| `theme` | `light`, `dark` | the browser's `prefers-color-scheme` |
| `me` | the name "waits on me" matches against `assignee` | `anders` |
| `elevation` | `0` turns off the shadows under nodes, deeper under those with a running or waiting session (a trial, aim-fal.57) | on |
| `crossings` | `0` turns off the gaps where an edge passes under another edge or under a box (a trial, aim-fal.58) | on |
| `arch` | `0` draws related edges flat on the surface instead of as arches that dip under the plane (a trial, aim-fal.76) | on |
| `lift` | `0` draws blocks edges flat on the surface, with crossing gaps, instead of as arches that rise over the plane (a trial, aim-fal.85) | on |

The view's URL is its deep link: the view keeps `scope`, `repo`, `id` and `focus` in its own address
(`history.replaceState`) as you navigate, so a copied URL opens the same view on the same node. A host turns that into
its own deep link (Paseo: a plugin screen opened with the same parameters).

A reload or a remount puts back what the view showed (Anders, on aim-fal.50): the camera, the selection, and its card
or side panel only if one was open. The view keeps that per view in `sessionStorage`, with the `focus` the URL had then
and the one the page loaded with. A `focus` in the URL of a page that wasn't reloaded (a new frame: the Paseo screen
opened on a node from a "Show on graph" pill or a chat link, also again on the node it showed last; aim-fal.70), or
one that is neither of those, is a deep link: the camera starts four times farther out round the node, zooms in to it
and opens the node, as every fly-to does. A remount without a `focus` (a panel) puts back what was there. A project
root drawn as its base is flown to as its base: framed whole, its card opening beside the base title. Without that state (a new tab), `focus` likewise zooms in to its node and opens it; else the view goes to its
stored camera.

## 4. View ↔ host messages

When the view runs in an iframe, it talks to its host with `window.postMessage`. Without a host (opened directly in
a browser) it works read-only and shows no session controls.

Every message is an object:

```json
{ "source": "beads-graph", "version": 1, "type": "…", "…": "…" }
```

Receivers ignore messages with another `source` or a `version` they don't know, and types they don't know.

### Host → view

| Type | Fields | Meaning |
|---|---|---|
| `hello` | `host` (e.g. `"paseo"`), `capabilities`: subset of `open-session`, `start-session`, `send-message`, `sessions`, `reorder`, `answer`, `change-icon`, `auto-archive` | The host is there and what it can do. The view shows only the controls the host supports. |
| `sessions` | `sessions`: list of session objects (below) | The full current list; replaces the previous one. Sent after `hello` and on every change. |
| `placers` | `placers`: list of agent IDs | The placers that still work (running, or waiting for a permission); replaces the previous list. Sent with the `sessions` capability, on every change, and after `sessions` when the list isn't empty. A placer that finished its turn, failed or was archived has left it. The view no longer uses it (aim-fal.73: lock frames, section 6). |
| `focus` | `nodeId` | Fly to this node and open it (e.g. a chat link, aim-fal.5). Paseo holds a focus sent before `ready` and sends it after `hello`. |
| `theme` | `mode`: `light` or `dark` | The host's theme changed. |
| `change-icon-result` | `nodeId`, `ok`: boolean, `message`: text | What came of a `change-icon` (aim-fal.60): `ok` when the agent started; otherwise why not (no icon model set, a redraw of that icon still running, an error). The view shows `message` under the root's Change icon field. |
| `models` | `catalog`: `{models: [{id: "provider/model", label, efforts: [{id, label}], defaultEffort?}], defaultModel?}` | The models a start can pick from and the host's default model (aim-fal.87). Sent with `start-session`, after `hello`, once the host has them. Without it the view starts without a pick. |

A session object:

```json
{
  "id": "7e197f63-…",
  "nodeId": "aim-fal.7",
  "title": "aim-fal.7: Rust port …",
  "state": "running",
  "harness": "paseo",
  "where": "desktop",
  "updatedAt": "2026-11-28T18:35:12.345Z",
  "questions": ["Allow Bash: nix flake check"],
  "prompts": [{ "id": "<request ID>", "kind": "tool", "text": "Allow Bash: nix flake check" }],
  "error": "…"
}
```

`state`: `running`, `waiting` (needs input or a permission), `idle`, `failed`, `done` (finished; in Paseo an archived
or closed agent). The host reports done sessions too, so a node keeps the sessions that worked it. `where` is a human-readable
place (a machine name); the view only displays it. `updatedAt` is the session's last update in the harness, as RFC
3339; the view uses it to pick the most recently updated of several sessions on a node. `questions` (optional, with
`waiting`): what the session asks, one plain-text entry per pending question or permission. `error` (optional, with
`failed`): the error the harness reports. The view shows both short on the node card and in full in the side panel.

`prompts` (optional, with `waiting`; aim-fal.53): what the session asks, structured so the view can answer it, one
per pending question or permission, by the harness's request ID (Paseo: the pending permission's `id`). `kind`:
`question`, `tool`, `plan` or `other`; `text`: its plain-text form, as in `questions`. A question prompt carries
`questions`: `[{"question": "…", "header": "…", "options": [{"label": "…", "description": "…"}], "multiSelect":
false, "other": true}]`, with `header`, `description`, `multiSelect` and `other` optional; `other` means a typed
answer is taken besides the options (always, for a question without options). A prompt with named answers (Paseo: a
plan approval) carries `actions`: `[{"id": "…", "label": "…", "behavior": "allow" | "deny"}]`.

Answering (aim-fal.53), with the `answer` capability: the node card answers at once where one click says it all: an
option of a prompt with one single-choice question, Allow or Deny of a permission, or a named action. A prompt with
several questions, a multiple choice or a typed answer opens the side panel, which shows every question with its
options to pick (several for a multiple choice) and a text field where a typed answer is taken, then Send answer
(once every question has an answer) and Decline. A typed answer replaces the pick of a single choice. After an
answer the prompt shows as sent for 10 s; it leaves with the next `sessions` that no longer lists it, and can be
answered again if it doesn't.

An open decision (a decision with the label `open-decision`) gets an answer box in the side panel and a smaller one
on its card (two rows, the size of a session message box; one draft for both), with or without a host: the typed
answer goes to `POST /api/decisions/answer` (section 2).

Status rings (Anders, on aim-fal.36, 2026-11-29): the ring round a node says its status, and no badge or corner
marker does; the inside of the node is left for other things. In order of precedence: waiting (orange), a session
waits for you or the node is an open decision; failed (red), a session failed; running, dashes running along the
outline; finished (purple), the issue is closed or a session on it is `done`. Idle sessions and in-progress nodes
without a session have no ring. Orange and red rings pulse until the node's card or panel has been opened, then stand
still; the view remembers that per session and what it asks or reports (a new question or error pulses again), and
per open decision. Finished never moves. The ring follows the outline of the node: the box, 3 px outside it
(tighter since Anders, on aim-fal.25), or the diamond of a decision. A moving ring out of view pulses in the canvas edge band, in its colour,
and stops with it.

### View → host

| Type | Fields | Meaning |
|---|---|---|
| `ready` | — | The view has loaded; the host answers with `hello` and `sessions`. Sent on load. |
| `open-session` | `sessionId` | Show this session in the host. |
| `start-session` | `nodeId`; optional `model` (`provider/model`) and `effort` (a thinking option ID of that model) | Start a session working on this node. The host decides how (which agent, which workspace); `model` and `effort`, when given, are what the user picked (aim-fal.87): the node's `suggest` unless changed in its side panel, which offers the `models` catalog. Without them the host's defaults. |
| `send-message` | `sessionId`, `text` | Send this text to the session (steering, without leaving the view). |
| `reorder` | `scope`: `everything`, `repo:<owner>/<name>` or `idea:<id>` (the names of section 2's cameras); optional `level`: `all` (the default) or `areas`; optional `steering`: text; optional `restructure`: `true` | Start an agent that lays out that scope again through the MCP server (section 6). The host decides how, as for `start-session`. At `areas`, projects and roots without children move whole and nothing inside them is rearranged (as the push of section 2). `steering` goes into the agent's prompt (aim-fal.59). With `restructure`, the agent may first change the structure of that scope in the tracker (aim-fal.72, below). The type keeps the name from before the control was called Rearrange. |
| `auto-archive` | `scope`: as for `reorder` | Start an agent that archives the finished work of that scope (aim-fal.83.1, Auto-archive): whole projects or epics that are done, by its own judgement, through `graph_archive` (section 6), reporting each subtree it archived. Undo is Unarchive in the view's archive. The view offers it as Auto-archive… beside Rearrange…, with the same scope choices. In Paseo it starts like a placer (label `beads-graph.placer` = `archive:<scope>`, one at a time per scope, the core's MCP server), without a lock (it writes no layout) and without the standing rules |
| `answer` | `sessionId`, `promptId` (a prompt's `id`), `behavior`: `allow` or `deny`; optional `answers`: question text to answer (an option label, the picked labels joined by `, ` for a multiple choice, or the typed text), optional `actionId` (an action's `id`) | Answer what the session asks (aim-fal.53). Paseo: the agent's `respondToPermission` (@getpaseo/client 0.18.0), with `answers` as `updatedInput.answers` and `actionId` as `selectedActionId`; the daemon's Claude provider refuses a question allowed without answers and keeps it pending. A refusal shows in the host. |
| `change-icon` | `nodeId` (a project root), `text`: the user's request, not blank | Redraw that project's icon following the text (aim-fal.60). The host starts one icon agent for the project with the icon job's prompt for it plus "Redraw this idea's icon, replacing the current one, following this request: <text>", on its icon model; with that setting empty it refuses. It answers with `change-icon-result`. |

The view sends only types the host listed in `capabilities`.

Rearrange (Anders, C, 2026-11-29; called Reorder until aim-fal.72, Anders, 2026-11-30: "A single order is not always
possible, 'arranging' is more generic."): the view's Rearrange control offers its scopes as options, the current
view first and chosen by default, then the selected node with its descendants (`idea:<selected>`), then
`everything`, without repeats; Start sends `reorder` with the one chosen. Below the scopes (aim-fal.59, Anders,
2026-11-30): the level, All nodes (chosen by default) or Only areas, and a text field for steering, sent when not
blank. Then (aim-fal.72, Anders, 2026-11-30) a checkbox Allow restructure, off by default and after every Start,
sent as `restructure: true` when ticked.

Allow restructure (aim-fal.72): the same placer first fixes the structure of the scope in the tracker, following the
steering and the standing rules, then lays out the result as without it. In br, through the br CLI with actor
`claude`: it may add and remove `blocks` and `related` dependencies, create epics as new bases and re-parent issues
of the scope under them. It never closes, deletes, reopens or rewords an issue, and changes no title, description,
status, priority, assignee or label of an existing one. The host tells it where the store is (Paseo: the database
setting when set, else the core's br workspace directory). Its report starts with every change it made in br, each
with the command that undoes it. Unticked, the prompt is the one from before: the placer changes nothing in br.

Standing rules (aim-fal.59, Anders, 2026-11-30): a host setting names a text file with the user's arranging
preferences in free text, a file so they can sync. The host reads it whenever it starts a placer (placements and
reorders, not icon agents) and puts the text in the prompt; empty, missing or unreadable, the placer runs without
rules and the host says so. Standing rules and steering rank above the scheme catalogue (`layout_metrics`) and
the re-layout threshold of the MCP instructions (section 6), within the job's scope and level; the placer names each rule it
couldn't apply in its report.

Icon agents (aim-fal.46): when its icon model is set (a host setting, `provider/model` of a small model, empty by
default), the host follows the core's projects without an icon (`GET /api/icons` when it connects, 20 s after a burst
of `event: graph`, every 10 minutes) and starts one agent for the first five of them, one at a time, with a fixed
prompt: read each idea's subtree titles (`layout_read`), draw its icon and choose its base and accent colours, set all
three with `graph_icon_set`. In Paseo it
carries the placer label `beads-graph.placer` with `icons`, in the core's workspace, with the core's MCP server as for
a placer.

Change icon (aim-fal.60, Anders, 2026-11-30: "A base detail should get a "change icon" prompt input"): with the
`change-icon` capability, the details of a project root (the side panel, and one row on the card) have a text field
and a Change icon button that send `change-icon`. In Paseo the redraw agent carries the placer label with
`icon:<root ID>` (one at a time per project) and the node label with the root ID, so it shows as a session on the
root's card and panel while it runs; the new icon arrives through `event: icons` as any other.

Placers (Anders, B, 2026-11-29): the host dispatches agents for the layout, when its automatic placement is on (a
host setting, off by default; the host sets the core's mode to match, section 2). Nothing in a placer's prompt relies
on the user's own agent setup. It follows the core's unplaced nodes
(section 2: `GET /api/placement` when it connects, then `event: placement`) and starts one placer per announcement,
in the core's `workspace`, unless its last placer still runs; a `reorder` starts one for that scope, one at a time per
scope. Every placer job takes its lock in the core (section 2, aim-fal.73) before its agent starts: a `reorder` its
scope (job `rearrange`), a placement its nodes (`placement`, scope `nodes`), icon agents and redraws their roots
(`icons`, scope `nodes`), named with the agent's title. The host takes it under a placeholder holder and hands it to the
agent (`PATCH` with `holder`) as the agent launches, before its first call (in Paseo from `agent.open.before`); it
renews the lock every 10 s while the agent still works and releases it once the agent finished, failed or was
archived, and takes it again for the agent when the core no longer has it. A refused lock starts no agent: a `reorder`
or a redraw fails with the core's message; announced nodes inside a locked scope (aim-fal.72: a rearrangement
places them) or announced while the last placement placer still runs wait, and the host starts the normal placement
for those still unplaced whenever the core's locks change (`event: locks`), and every minute. The nodes of a refused
announcement outside the locked scopes get a placer of their own. Placers and agents on nodes get the core's MCP server. In Paseo: the placer label `beads-graph.placer`
(`placement` or `reorder:<scope>`), `autoArchive`, and the MCP server as `beads-graph` from the plugin's
`agent.open.before` hook at the core's current address on every launch, with `?agent=<agent ID>` (section 6,
attention), never stored with the agent; a placer needs
the provider of the plugin's settings, as a start does.

Steering on a node that is `blocked` (section 1) doesn't go to the session: the view files the text as a comment with
`steering: true` (section 2) and says so, and the session isn't woken. The node's comments show in the view, and a
held-back one has a control that sends it to the session after all (`send-message`, to the live session that most
needs a look, by the order below without `done`). On any other node steering sends `send-message` as before (Anders,
on aim-fal.29). The view shows the state `waiting` as "needs you", apart from "blocked", which is a node's.

A double click on a node sends `open-session` for its session; of several, the one that most needs a look: `waiting`,
then `running`, then `idle`, before `done` and `failed`, and within a state the latest `updatedAt` (where that's
missing, the later in the host's `sessions` list). So a node whose sessions are all done opens the latest of them
instead of starting a new one (Anders, on aim-fal.4). A double click on a ready node without a session sends
`start-session` for it, the same rule as the view's own start control; on a node that isn't ready it does nothing.
Without the capability the type needs, a double click does nothing beyond what the single click does.

## 5. Sessions and nodes

Which session works on which node is the bridge's knowledge, not the graph's: issues travel between machines and
accounts, session IDs don't. The bridge records the node ID on the session in the harness and reports it through
`sessions`. In Paseo that is the agent label `beads-graph.nodeId`: labels can be set from the plugin SDK, the CLI
(`paseo agent run`/`update`) and the MCP tools alike, while agent metadata only from the plugin SDK. Agents that claim a node in the tracker do so with
`br update <id> --claim --actor claude --harness <harness> --agent-name <agent ID>`, so the graph still says who
works on what, everywhere.

## 6. Layout MCP server

The core serves an MCP server at `POST /mcp` on its own address (the dev server: `http://127.0.0.1:8730/mcp`), for
agents that lay the graph out. Transport: streamable HTTP, stateless. Every request gets one JSON body back,
notifications and responses `202 Accepted`; `GET /mcp` is `405`, as the server opens no stream of its own. A request
with an `Origin` header other than `http://127.0.0.1`, `http://localhost` or `http://[::1]` (any port) is refused with
`403`, so a page elsewhere can't reach the server through the user's browser. Protocol versions: `2025-11-25`,
`2025-06-18`, `2025-03-26`, `2024-11-05`; the server answers `initialize` with the client's when it is one of these,
else the newest.

The layout guidance lives with the server (Anders, 2026-11-28): in the server instructions (`initialize`) and in the
tool descriptions. They are the place to change how agents lay out the graph; `src/mcp.rs` holds both. Claude Code
cuts server instructions, and the description of a tool it loads upfront, at 4,096 characters
(`CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH`; Claude Code docs, MCP, "Tool search for MCP server authors"), so the
guidance is split (aim-fal.61; Anders, 2026-11-30): the instructions keep what the server is, the core rules (sizes,
edge direction, keeping a project's scheme, standing rules and steering, fitting the layout to the subject matter)
and which description holds the rest; `layout_read` holds projects and bases, sections and the rearrange steps,
`layout_place` rules 1 to 7 and the checks, `layout_route` rule 8, `layout_metrics` the scheme catalogue and
`layout_arrange` the shortcut. The instructions stay under 3,072 characters with the link, every description under
3,840 (tests/serve.rs). The instructions end with how to link to a node in a chat (aim-fal.5): `[<id>](http://<host>/?focus=<id>)`, with `<host>`
the request's `Host` header when it is a loopback address (else a placeholder), so the link goes to the view of the
core the agent talks to.

| Tool | Arguments | Answer |
|---|---|---|
| `layout_read` | any of `ids` (issue IDs), `around` (an issue ID) with `depth` (edges out, default 1, at most 6; parent links count), `subtree` (an issue ID: it and its descendants through `parent`), `repo` (`owner/name`: the nodes `GET /api/graph?repo=` answers), `all` (`true`: every node), `region` (`{x0, y0, x1, y1}`: every placed node inside); `margin` (default 150); `offset` (default 0) and `limit` (1 to 150, default 150): the page of the named nodes (aim-fal.69) | `nodes`: the named nodes with `x`, `y` (absent when not stored), `pinned`, `width` and `height` (the outline, below), `title`, `type`, `status`, `parent`, and `base: true` for a project root (section 2), `collapsed: true` for the root of a collapsed idea and `folded_into` (the root) for a node on one; `edges`: those with an end among them, each `from`, `to`, `type` and its route's `waypoints` when it has one; `outside`: where the far ends of those edges are placed; `nearby`: other placed nodes in the named nodes' bounds grown by `margin`; `bounds`; `checks`; `sections` (on hold, absent): the stored sections (section 2) with any of the named nodes, whole; `page` when the named nodes are more than one page or `offset` is set: `offset`, `total` (named nodes), `remaining` (after this page) and `next` (the next page's `offset`, absent on the last page). A page holds the named nodes `offset` to `offset + limit`, and each edge and check item of the whole scope once, on the page of its first named node; `outside` holds the far ends of the page's edges, `bounds` are the whole scope's, `nearby` comes on the first page. Tool results are compact JSON (aim-fal.69): a node costs about 250 characters with its edges, so a full page stays near 45 kB, under Claude Code's 25k-token default |
| `layout_place` | `positions`: issue ID to `{x, y}` | stores them with `pinned: true` and no `auto`, and pushes neighbours of the projects whose bases that changed (section 2); `placed` (a count), `checks` for those nodes, `unrouted`, the routes the place dropped (section 2: an end moved on its own, or the route now runs through a node or base), and `pushed`, the units the push moved (`id`, `dx`, `dy`, `nodes`), each left out when none |
| `layout_move` | `ids`, `dx`, `dy`, `subtree` (default false: with it, each node's descendants through `parent` move too) | adds `dx`, `dy` to their stored positions, `pinned: true` and no `auto`, and pushes as a place does; `moved` (a count), `skipped` (named nodes without a position), `checks` for the moved nodes, `unrouted` and `pushed` as for a place. Routes with both ends among the moved nodes move along |
| `layout_arrange` | `pattern` (`timeline`, `layered`, `spine`, `lanes`, `tree`, `matrix`, `cluster`, `decisions`, `hub`); the nodes by `ids` and/or `children` (an issue ID: its children), and as the pattern takes them: `rows` (matrix: lists of IDs or `null`), `groups` (cluster, lanes: lists of IDs), `roots` (tree; alone, their subtrees), `spine` (spine: the main thread), `hub` (an issue ID, which stays), `arc` (`{from, to}`, degrees clockwise from the right); `direction` (`right`, `down`, `left`, `up`), `order` (`crossings` or `given`), `gap` (default 25), `layer_gap` (default 60), `at` (`{x, y}`: the top left corner of the outlines; hub: the centre), `place` (default false). At most 400 nodes; a project root among them is a tool error | an optional shortcut (aim-fal.42; Anders, 2026-11-30: the placer keeps a free hand, the tool does well-known, often repeated geometry quicker): `positions` (issue ID to `{x, y}`), `routes` (`"<from> <to>"` to waypoints: `layered`/`timeline` edges that skip a column, one bend per column passed), `bounds` of the outlines, `left_out` (spine: no edge to the spine or its branches; tree: not reached), `radius` (hub), `checks` for the nodes as the layout would be with them, and `unrouted`, the routes of edges from them to other nodes the arrangement drops. Without `at` it keeps the top left corner of the named nodes placed now (hub: round the hub's position; decisions: right of, or with `left` left of, the issues they govern: parent, else `related`, else what it blocks). Writes nothing unless `place: true`: then stores positions and routes as a place does (also dropping other routes at the nodes), pushes, and adds `placed` and `pushed`, with `checks` of the layout after it. Same input, same answer |
| `layout_route` | `routes`: `"<from> <to>"` (an edge as `layout_read` lists it) to a list of `{x, y}`, at most 32; `[]` clears the route | stores them (section 2); `routed` and `cleared` (counts) and `checks` for the edges' end nodes. A key that is no edge in the graph is a tool error, with a hint when the edge runs the other way |
| `layout_lock` | `scope` (`idea:<id>`, `repo:<owner>/<name>`, `everything`, or `nodes` with `ids`); or `release: true` | takes a lock on that scope for the caller (section 2, job `manual`; a caller whose lock ran out gets its name and job back when it takes the same scope again), replacing the caller's own: `lock` (as `GET /api/locks` lists it, without `box`), `covers` (the scope in words) and a `note` on the lease; refused as a tool error with who holds what since when when it shares nodes with another holder's lock. With `release`: drops the caller's lock, `released` (its ID, or `null` with a `note` when it held none). The way for agents that aren't placers (agents on nodes, an orchestrator) to write the layout (aim-fal.73) |

| `layout_metrics` | the nodes, named as for `layout_read`, at most 5000 | text only, a few lines: how many nodes and which are unplaced, their bounds, `overlaps` and `crossings` (each listed, at most 12, then a count of the rest), the tightest gaps between outlines to the nearest placed node (8, each pair once), the number and mean length of the parent and `blocks` edges at them and the 5 longest |
| `layout_render` | the nodes, named as for `layout_read`, and `margin` (default 60) and `size` (long edge in pixels, 200 to 1200, default 560) | a PNG (image content) and a line of text with the counts and the key. Crops to `region`, else to the bounds of the named nodes' outlines grown by `margin`, at least 200 units on the long edge. Schematic: white ground, node outlines at their size (below): boxes for tasks and other types, with a heavier border for features and the heaviest for epics, diamonds for decisions, fill by status (blue in progress, grey done, light grey deferred, white otherwise), edges as lines through their waypoints, straight without (arrow at the blocker for `blocks`, grey for parent links, dashed for the rest); the named nodes in full with their IDs inside (a prefix they all share left out and named in the footer), other placed nodes in the region lighter and without IDs, nodes in an overlap framed red, the region's coordinates in the footer. No glow, no session marks. Text is DejaVu Sans, embedded (assets/) |

Attention (aim-fal.34): after every successful call of `layout_read`, `layout_metrics`, `layout_render`,
`layout_place`, `layout_move`, `layout_arrange` and `layout_route` the core sends `event: attention` to every `/api/events` client, so the view can show
where a placer is looking. Its data line, on one line:

```json
{"agent": "<agent ID>", "tool": "layout_move", "box": {"x0": 0.0, "y0": 0.0, "x1": 0.0, "y1": 0.0}, "ids": ["<id>", …], "more": 12, "moving": true}
```

- `agent`: the calling agent, from `?agent=<ID>` in the URL the agent posts to (`POST /mcp?agent=…`; the host bridge
  puts it there, in Paseo the agent ID), else `placer`.
- `box`, in layout units: for a read, metrics or render the `region` named (a render's crop), joined with the bounds of
  the outlines of the named nodes that are placed; for a place the bounds of the outlines at the new positions; for a
  move the bounds of the outlines where the nodes were and where they went; for a route the bounds of the waypoints
  and the outlines of the edges' end nodes; for an arrange the bounds of the result joined with the outlines of the
  nodes where they are now, or with `place: true` the outlines at the new positions. A call with no box (none of its nodes placed) sends nothing; so does
  `layout_unplaced`, which names nothing, and a call that failed.
- `ids`: the nodes the call named (placed or moved, for those; the edges' end nodes for a route), at most 400; `more`
  counts the rest and is left out when there are none. `moving`: the call placed, moved or routed (an arrange with
  `place: true`); left out otherwise.

Nothing is stored and nothing is sent at rest. The view rings the `ids` of a `moving` call briefly. Missed attention
events (a client that fell behind) are not made up for. It no longer draws a frame per call (aim-fal.34, aim-fal.41):
the frames of locks show where agents work (below).

Lock frames (aim-fal.73, Anders, 2026-11-30: "this would actually play right in to the highlighter showing where work
is being done"): the view draws each lock of `GET /api/locks` and `event: locks` (section 2) as a viewfinder frame round
its `box`, like a highlight's, with the tag `<who> is <doing> · <age>`: `<who>` the lock's `name` (a placer's title,
e.g. `Placer (aim-fal)`), else `agent on <node>` for a session on a node, else `an agent`; `<doing>` `rearranging`,
`placing new nodes`, `drawing icons`, or `arranging` (a lock taken with `layout_lock`); `<age>` as for highlights, from
the lock's `age`. The frame glides when the box changes (the core sends the locks again when the layout or the graph
moves a lock's nodes) and fades out once the lock is gone (released or run out). A lock without a box has no frame. The
edge band points at a frame out of view and a click on it frames the box. A frame redraws only with the scene, and
for its age now and then. These frames, and their log entries (below), replace the attention frames and the placer
notes of aim-fal.45; `graph_highlight` stays for pointing at things.

Highlights (aim-fal.45): `graph_highlight` lets an agent (the orchestrator first) point Anders to part of the graph.
The core sends `event: highlight` to every `/api/events` client, its data line on one line:

```json
{"id": "h7", "agent": "<agent ID>", "box": {"x0": 0.0, "y0": 0.0, "x1": 0.0, "y1": 0.0}, "ids": ["<id>", …], "label": "…", "from": "…", "seconds": 30}
```

- `id`: `h` and a number the core counts up from 1 at its start; it names the highlight in a `clear` and in
  `DELETE /api/highlights/{id}`.
- `agent` as for attention (`?agent=`, else `placer`). An agent may have several highlights at once; a new one stays beside the
  others (Anders, aim-fal.47).
- `box`, in layout units: the `region`, joined with the bounds of the outlines of the named nodes that are placed. `ids`: the nodes
  named, without repeats. `label` (at most 20 characters, Anders, aim-fal.47) and `from`: on one line, trimmed, left
  out when empty. `seconds`: how long it shows once its countdown starts. The core holds it, as the view does,
  until a view reports the user active (`POST /api/highlights/countdown` with `run: true`), pauses it while a view reports
  the pointer on the log (`run: false`), and drops it from `GET /api/highlights` once its seconds have run out
  (Anders, aim-fal.47: "It should. Mousing over the log should pause the countdown").
- `{"clear": ["<id>", …]}`: these highlights were dropped, by their agent (`clear: true`, or `clear` with their IDs) or in a view (an `×` or
  `Clear all` in the log, through `DELETE /api/highlights[/{id}]`).

The view draws a highlight as a viewfinder frame like the attention frame, opening from a little larger, with the tag
`<from> is highlighting: <label>`, or `<from> is highlighting` without a label (Anders, aim-fal.47) (`from` defaults to `agent on <node>` for a session on a node, else
`an agent`), followed by `· <age>`, how long ago it came (`just now` in the first minute, then `4m`, `2h`, `3d`;
the list's `age` for a highlight that came before the view opened; Anders, aim-fal.71: "The age is relevant in the
highlight. It should always be visible"), and rings its `ids` briefly. It holds the frame until Anders is active on the graph: the mouse moving over
it, a press on it, the wheel over it, or `+`, `-` or `0`. Only then the countdown of `seconds` starts, and after it the
frame fades (aim-fal.47, Anders: "no fade out until you move the mouse"). A highlight that comes while he is away is
still there when they are back, in the view that was open, and after a reload. While the pointer is on the log, the
countdowns pause, the clear of ended entries too, and go on from where they were when it leaves; the view tells the
core both. The edge band points at a frame out of view; a click on it frames the box and opens nothing (Anders, on
aim-fal.50). A held highlight
redraws only with the scene. A `clear` fades the frames it names from where they are.

The log in the upper right (aim-fal.47; left of the side panel while that is open), aligned to the right edge: every
lock gets an entry while it holds, in view or not, reading `<who> is <doing>` as on its frame (aim-fal.73, e.g.
`Placer (aim-fal) is rearranging`), marked `ended` once the lock is gone, and cleared like an ended highlight; its `×`
drops the entry only (the lock holds until its job ends; the entry doesn't come back while it does), and `Clear all`
drops lock entries too without touching the locks. A
highlight whose box is wholly out of view when it comes gets an entry, the newest last, reading `<from> is
highlighting` or `<from> is highlighting: <label>`; one that comes in view gets none, also when Anders pans away from
it while it shows (aim-fal.47). The entry stays when the box comes into view,
and when the highlight runs out or is dropped; it is then marked `ended`. The entries ended by the time Anders is next
active on the graph (as above) clear 10 s later; until then further activity changes nothing. A click on an entry,
ended or not, pans and zooms to its box and cancels a pending clear: the ended entries then clear 10 s after the next
activity. An entry's `×` drops the entry and ends its highlight in every view (`DELETE /api/highlights/{id}`); `Clear
all` empties the log and ends every highlight in every view, also those in view without an entry (`DELETE
/api/highlights`). `Clear all` shows whenever the log does. Beside it, `›` folds the log to the right into one button
with the number of entries, which opens it again; the log stays folded, new entries counted, until that button is
pressed. The log scrolls past 40 % of the window height, never sideways, and shows no scrollbar (aim-fal.71). Each
entry ends in `· <age>` as on the frame, and `· ended` once ended; the entries are right-aligned and at most 480 px
wide, and a longer one cuts `<from>` first, then the label, each with an ellipsis, never the age or `ended`; its
tooltip has the whole text.

Placer notes (aim-fal.45) are gone: the log's lock entries (aim-fal.73) say where placers work.

An image costs the agent about one token per 28 × 28 pixels (Anders, D, 2026-11-29), so `layout_metrics` is the first
check and the render the second.

| `layout_section_set` (on hold, not offered) | `id`, `label`, `scheme` (each some text), `ids` (issue IDs, at least one) | creates the section, or replaces the one with that `id` whole; duplicate IDs count once; `set` (the `id`) and `sections`: every stored section with `id`, `label`, `scheme` and `nodes` (a count) |
| `layout_section_clear` (on hold, not offered) | `ids` (section IDs) | drops those sections, the nodes stay where they are; `cleared`, `missing` (named but not stored) and `sections` as for a set |
| `graph_icon_set` | `id` (an issue at the top of a tree), `svg` (one `<svg>` element; empty or left out drops the icon and its colours), `color` (the base colour, `#rrggbb`; left out: none), `accent` (the accent colour, `#rrggbb`; left out: none) | stores the project icon and its colours (section 2) and sends `event: icons`; `set` or `cleared` (the ID). An ID with a parent, an SVG or a colour the core refuses, is a tool error saying why |
| `graph_archive` | `id` (an issue in the graph), `dryRun` (optional) | archives the issue with its whole subtree as `POST /api/archive` does (section 2), as the configured actor, not the user; `ids` (the subtree), `open` (those of it not closed), `archived` (false for a dry run). Needs no lock: it writes no layout. An ID not in the graph (archived already included) is a tool error |
| `layout_unplaced` | — | `unplaced`: the unplaced nodes with `id`, `title`, `type`, `parent`, and `x`, `y` where the core put them |
| `graph_highlight` | `ids` (issue IDs, at most 400) and/or `region` (`{x0, y0, x1, y1}`), `label` (optional, at most 20 characters, Anders, aim-fal.47), `from` (who highlights, at most 40), `seconds` (5 to 3600, default 30, Anders, aim-fal.47); or `clear`: `true`, or a list of highlight IDs | sends `event: highlight` (below) and keeps it for `seconds` once Anders is active, beside the agent's other highlights; `id`, `highlighted` (a count), `box`, `seconds`, and `unplaced` (named nodes without a position), left out when none; `clear: true` drops every highlight of the agent, `clear` with IDs those of the agent with these IDs (Anders, aim-fal.47); it answers `cleared`, their IDs, and with IDs `missing`, those named that showed no highlight of the agent, left out when none. Neither IDs nor a region, an ID not in the graph, or nothing placed to frame is a tool error. Changes nothing in the graph or the layout |

`checks`: `overlaps`, pairs of nodes (`a`, `b`, `gap`, `needed`) whose outlines are less than 20 units apart (8 between
a decision and a node it shares an edge with): `gap` is the space between the outlines, along the axis they are apart
on or corner to corner when apart on both, negative when they overlap, and `needed` the 20 or 8; `crossings`, pairs of edges (`a`, `b`, each `[from, to]`, the pair's
ends in sorted order) whose lines cross, taken as the view draws them: between centres, through the route's waypoints
where there is one, ending on box sides as section 2 has it (two straight edges from one node never cross; routed ones can), of the edges the view always draws: `parent-child` and
`blocks` (aim-fal.22; `related` and every other type show only for a selected or hovered node); `unplaced`, named nodes without a position; `bases`, named
nodes on or less than 10 units from the base of another project (`id`, `base` the root, `gap`, `needed`), left out when none. A check covers
the named nodes against every placed node and their edges against every edge with both ends placed. Project roots
(section 2) are left out of the overlaps, and edges at them out of the crossings and edge lengths: the view draws
neither their box nor those lines. `layout_render` draws bases as light grey shapes under the edges, labelled
`base <root>`, and no box or edges for their roots.

The outline of a node is the one the view draws (aim-fal.25; src/boxes.rs and web/src/boxes.ts, which share
web/src/box-metrics.json), centred on its position. A task, feature or epic (any type but decision) is a box: 60
units wide for a task and other types, 70 for a feature, 82 for an epic, 10 more at the top of a tree (no parent, and
some node names it as its parent); `2 × 3.5 + 8.5 × lines` tall, where `lines` is the title wrapped to the width less
2 × 4 units at a 7-unit font, greedy by words with the character widths of box-metrics.json (bold at the top of a
tree), a word wider than a line broken, at most three lines, the last cut with an ellipsis; a tenth smaller on both
axes when closed. A decision is a diamond, taken as the square round it: 11.25 across without children; with children
2.5 times 8 (5 more at the top of a tree, three quarters of that when closed).

Answers come as `structuredContent` and as the same JSON in a text block. The agent's mistakes (an ID not in the
graph, missing or malformed arguments, too many nodes for one read: more than 400) are tool results with
`isError: true` and change nothing; unknown tools and methods are JSON-RPC errors. Every place, move and route is a
`PATCH` of the layout, with its `event: layout`; every set or clear that changes the sections sends `event: sections`.
Edge lengths in `layout_metrics` are measured along the route.
