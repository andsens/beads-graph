# Paseo bridge

The Paseo side of the view ↔ host protocol (`docs/contracts.md`, sections 4 and 5), as a Paseo
plugin. Kept apart from the core and the view; no shared bridge abstraction until a second bridge
exists.

| Path | What |
|---|---|
| `shared/contracts.ts` | Session schema, the plugin RPCs and subscription, settings, the node label |
| `server/sessions.ts` | Agent snapshot → session object (node ID from its label, state mapping) |
| `server/bridge.ts` | Watching the daemon's agents through the SDK, starting an agent on a node, sending a message |
| `server/placer.ts` | Placer agents: following the core's unplaced nodes, one placer per batch or rearrange scope, their prompts |
| `server/locks.ts` | The core's scope locks (aim-fal.73): taking, handing on, renewing, releasing; automatic placement waiting for a free scope |
| `client/protocol.ts` | The postMessage messages: parsing, envelopes |
| `client/bridge.ts` | The host side of the protocol, without the DOM |
| `client/web.ts` | The iframe and `window` messaging (web only) |
| `client/use-host-bridge.ts` | The bridge wired to the plugin's RPCs, for any surface that embeds the view |
| `client/settings-screen.tsx` | Settings: new sessions and placers (standing rules), and how the view is served |
| `shared/view.ts` | The view RPCs (base URL, repository of a directory), screen and panel IDs |
| `server/view-server.ts` | Starting `beads-graph serve` once, reading its `listening` line, stopping it with the plugin |
| `server/repo.ts` | `owner/name` from a git remote |
| `server/titles.ts` | Issue titles from the core (`api/graph`), for agent titles `<issue title> (<id>)` |
| `server/skill.ts`, `shared/filing-skill.ts` | The skill for filing issues (`skills/filing-issues/SKILL.md`, generated from `memos/agent-text.memo` by `npm run agent-text`) as system prompt instructions |
| `shared/node-session-prompt.ts` | The first prompt of a session started on a node, generated from `memos/agent-text.memo` by `npm run agent-text` |
| `scripts/build-agent-text.mjs` | Renders `memos/agent-text.memo` into the files above and `skills/filing-issues/SKILL.md`; `--check` fails when they differ |
| `client/view-url.ts` | The iframe URL from the base URL, the view parameters and the theme; screen titles |
| `client/graph-view.tsx` | The view in a frame with the host bridge, for the screen and the panel |
| `client/graph-screen.tsx` | The screen `graph`: its params are the view's URL parameters (the deep link) |
| `client/graph-panel.tsx` | The workspace panel `graph`: scope=repo from the workspace's git remote |
| `client/node-badge.tsx` | Workspace row badges: the nodes the workspace's open agents work on |
| `client/session-pills.ts` | A "Show on graph" composer pill on each session with a node label, following the agent list |
| `client/header-buttons.ts` | One header button per workspace, following the workspace list |
| `client/chat-links.ts` | Links to the view in the app (an agent's message) open the screen |

Surfaces (`index.client.tsx`): a sidebar header row opens the screen with no params (everything);
Command Center items open the screen, the workspace panel, and, for an agent with a node label,
its node; a header button on every workspace opens its panel. A session with a node label (label
`beads-graph.nodeId`) has a "Show on graph" pill above its composer (aim-fal.64). The pill and the
Command Center item show the node the way a chat link does: they fly the graph already open in that
window, revealing a graph panel that is off screen, else open the screen with `focus=<node>`; the
node's side panel opens on arrival. Sessions without the label have no pill.

Deep link: `openScreen({ screenId: "graph", params: { scope, repo, id, focus } })`, which Paseo keeps
in its route (`/h/<server>/plugin/<plugin id>/surface/graph?param.scope=…`). Paseo 0.18.0 routes
only agent links from outside (`paseo://h/<server>/agent/<id>`), so the screen link works inside the
app and in Paseo on the web, not from a `paseo://` URL.

Chat links (aim-fal.5): an agent links to a node with the view's own URL,
`[aim-fal.5](http://127.0.0.1:8730/?focus=aim-fal.5)` (any of scope, repo, id, focus; the core's MCP
server instructions give each agent the address it reached the core on). A click on such a link
anywhere in the app that points at the view this plugin shows flies a graph already open in that
window to the link's `focus` through host focus (select and side panel on arrival, as in
aim-fal.50): of the graphs on screen the most recently used one (the panel beside the chat), else
the most recently used workspace panel, which `openPanel` reveals first (its workspace on that tab;
the focus waits for the view's `ready`, and goes to the panel that mounts in its place if it
remounts). Only when no graph is open, or the link has no `focus`, does it open the screen with the
link's params. A link to another view goes to the browser; without the plugin, Paseo opens it in
the browser. "On screen" is the frame being laid out (`getClientRects`): a background tab or a
workspace not shown is `display: none`. "Used" is a click into the frame, or a link flying it. Paseo
0.18.0 has no contribution for chat links (an agent message sends every http link to
`openExternalUrl`, `packages/app/src/assistant-file-links/use-file-link.ts`), so the plugin listens
for clicks on the window in the capture phase, ahead of the app: desktop and web only, and tied to
Paseo rendering chat links as `<a href>` (`components/markdown/renderers.web.tsx`).

Placement (aim-fal.21, contract sections 2, 4 and 6): the setting Automatic placement (off by
default) decides. Off, the plugin sets the core's mode so new nodes wait in its to-be-placed area,
and starts no agent; a Rearrange places them. On, once the plugin knows the core's address (the
first view URL it serves), it follows the core's unplaced nodes (`GET api/placement`, then
`event: placement`) and starts one placer agent per batch, labelled `beads-graph.placer`, in the
br workspace's directory, with `autoArchive`; a batch that comes while the last placer still runs
is skipped, and the core announces what is still unplaced again later. The view's Rearrange (called Reorder
until aim-fal.72; the message, the RPC `layout.reorder`, the job kind and the label `reorder:<scope>` keep that
name) sends `reorder` with a scope, a level (All nodes, or Only areas: projects move whole and nothing inside them is
rearranged), optional steering text and Allow restructure; the plugin starts a placer for it where the view would
start a session. With Allow restructure (aim-fal.72) the placer may first change the structure of the scope in br,
through the br CLI as actor `claude`: add and remove `blocks` and `related` dependencies, create epics as bases and
re-parent issues under them, never closing, deleting or rewording an issue. Its prompt names the store: the
setting Database when set (`--db`), else the core's br workspace directory. Its report starts with every change in
br and the command that undoes it. Without the box ticked, the prompt is the one before aim-fal.72: the placer
changes nothing in br.
Every launch of an agent with a node label or the placer label gets the core's MCP server as
`beads-graph` (`agent.open.before`), at the core's current address, never stored with the agent.
Every interactive agent also gets the skill for filing issues appended to its system prompt, unless the setting Skill for filing issues is off (`skills/README.md` says which providers pass it on). Placers and sessions open in the workspace of the graph screen they came from, else in the one
Paseo has for the directory (`workspaces.open`, found or made once), never a new one per agent.
Placers use the provider and mode of the settings (mode `auto` by default); without a provider nothing is placed (the
plugin logs it).

Locks (aim-fal.73): every placer job takes a lock on its scope in the core before its agent starts
(`server/locks.ts`, contract sections 2 and 4), under a placeholder holder that `agent.open.before` turns into the
agent's ID before its first call. The plugin renews it every 10 s while the agent works and releases it once the
agent stops. A refused lock starts nothing: a rearrangement or a redraw fails with the core's message (who holds what
since when); new nodes in a locked scope wait and are placed when a lock is released, if still unplaced.

Standing rules (aim-fal.59): the setting Standing rules holds the path of a text file (`~/` for the home
directory) with arranging preferences in free text, such as groupings, neighbours, schemes per project or
spacing. A file so the rules can sync, through a repo for instance. The plugin reads it anew whenever it starts
a placer, for new nodes and rearrangements alike, and puts its text in the placer's prompt, after the job and before
the steering of a rearrangement; edits apply to the next placer without a reload. The rules and the steering rank above
the scheme catalogue and the re-layout threshold of the MCP server's guidance, within the job's scope and
level, and a placer names in its report each rule it couldn't apply. An empty, missing or unreadable file:
placers run without rules, the plugin logs why, and the settings screen shows it under the field.

State mapping, in Paseo's own precedence: archived or closed → `done`; a pending permission →
`waiting`; an error (lifecycle or unread) → `failed`; running, initializing or background work →
`running`; anything else, a finished turn included → `idle`.
The bridge lists archived agents too (`filter: { includeArchived: true }`), so done sessions stay on
their nodes and a double click on a node whose sessions are all done opens the latest.

```sh
npm install
npm run typecheck
npm test
```
