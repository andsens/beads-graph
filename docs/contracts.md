# Contracts

The interfaces between the parts of beads-graph. Each part is built and tested against these, not against another
part's implementation. A change here is a change for every part: say so in the commit message.

The parts:

- **core** (Rust): reads and writes the issue graph through beads_rust, serves the web view and its API.
- **view** (web/): the graph in the browser, on canvas. Knows nothing about any harness.
- **host bridge** (paseo/ for Paseo): embeds the view and carries harness actions (sessions) between the view and
  the harness. One bridge exists; a shared bridge abstraction waits for the second one.

```
issue tracker (br) ── core ──HTTP──▶ view ◀──postMessage──▶ host bridge ── harness (Paseo)
```

## 1. Graph JSON

What the core serves at `GET /api/graph` and what `beads-graph dump` prints. Schema:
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
  `notes`, `parent` are left out when empty.
- `type`: the tracker's issue type (`task`, `bug`, `feature`, `epic`, `decision`, `chore`, `docs`, `question`, …).
  Unknown values are allowed; show them like `task`.
- `status`: `open`, `in_progress`, `blocked`, `deferred`, `closed`, or a project-defined one. `closed` is done.
- `ready`: the tracker's own answer to "open, unblocked, not deferred". The view never computes readiness itself.
- An edge points from the issue that depends to the one it depends on. `type`: `blocks` (only these define
  dependency depth), `parent-child` (from child to parent; mirrors `parent`), `related`, `supersedes`,
  `duplicates`, `waits-for`, `caused-by`, or others. Unknown types are drawn like `related`.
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
| `GET /api/graph` | Graph JSON, the whole graph |
| `GET /api/graph?repo=<owner>/<name>` | Graph JSON, the part that belongs to that repository: nodes labelled `repo:<owner>--<name>`, their descendants without a `repo:` label of their own, and the ancestors of all of them |
| `GET /api/events` | server-sent events; `event: graph` with an empty data line after every change to the graph, and in dev mode `event: reload` after every rebuild of the view |
| `GET /api/layout` | `{"positions": {"<id>": {"x": 0.0, "y": 0.0, "pinned": false}}}` |
| `PUT /api/layout` | the same shape; replaces the stored positions |
| `GET /api/camera?view=<view>` | `{"x": 0.0, "y": 0.0, "zoom": 1.0}`, where that view was left; 404 when none is stored |
| `PUT /api/camera?view=<view>` | the same shape; stores it for that view, leaving the other views' cameras as they are |

Positions are the view's state, not the tracker's: the core keeps them in its own file under
`$XDG_STATE_HOME/beads-graph/` (default `~/.local/state/beads-graph/`), one file per graph, keyed by issue ID.
Coordinates are in layout units, the idea at the origin.

The camera is the view's state too, one per view and graph, beside the layout: `x` and `y` are the layout point at the
centre of the canvas, `zoom` is CSS pixels per layout unit. `<view>` names the view by its scope: `everything`,
`repo:<owner>/<name>` or `idea:<id>`. The view reads its camera on load (a view never opened starts zoomed to fit;
`focus` in the URL wins over the stored camera) and writes it after the camera comes to rest, so a view reopens where it
was left across restarts of the core and of the host.

Writes to the graph (create, status, close, edges) are not part of the first version of the API.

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
| `scope` | `everything`, `repo`, `idea` | `everything` |
| `repo` | `<owner>/<name>`, with `scope=repo` | — |
| `id` | an issue ID, with `scope=idea`: that issue's system alone (it as the sun, its descendants, and the nodes they share edges with, drawn faded) | — |
| `focus` | an issue ID to centre on | — |
| `theme` | `light`, `dark` | the browser's `prefers-color-scheme` |
| `me` | the name "waits on me" matches against `assignee` | `anders` |

The view's URL is its deep link: the view keeps `scope`, `repo`, `id` and `focus` in its own address
(`history.replaceState`) as you navigate, so a copied URL opens the same view on the same node. A host turns that into
its own deep link (Paseo: a plugin screen opened with the same parameters).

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
| `hello` | `host` (e.g. `"paseo"`), `capabilities`: subset of `open-session`, `start-session`, `send-message`, `sessions` | The host is there and what it can do. The view shows only the controls the host supports. |
| `sessions` | `sessions`: list of session objects (below) | The full current list; replaces the previous one. Sent after `hello` and on every change. |
| `focus` | `nodeId` | Centre on this node (e.g. from the workspace badge). |
| `theme` | `mode`: `light` or `dark` | The host's theme changed. |

A session object:

```json
{
  "id": "7e197f63-…",
  "nodeId": "aim-fal.7",
  "title": "aim-fal.7: Rust port …",
  "state": "running",
  "harness": "paseo",
  "where": "desktop",
  "updatedAt": "2026-11-28T18:35:12.345Z"
}
```

`state`: `running`, `waiting` (needs input or a permission), `idle`, `failed`, `done` (finished; in Paseo an archived
or closed agent). The host reports done sessions too, so a node keeps the sessions that worked it. `where` is a human-readable
place (a machine name); the view only displays it. `updatedAt` is the session's last update in the harness, as RFC
3339; the view uses it to pick the most recently updated of several sessions on a node.

### View → host

| Type | Fields | Meaning |
|---|---|---|
| `ready` | — | The view has loaded; the host answers with `hello` and `sessions`. Sent on load. |
| `open-session` | `sessionId` | Show this session in the host. |
| `start-session` | `nodeId` | Start a session working on this node. The host decides how (which agent, which workspace). |
| `send-message` | `sessionId`, `text` | Send this text to the session (steering, without leaving the view). |

The view sends only types the host listed in `capabilities`.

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
