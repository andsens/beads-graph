//! The layout's MCP server (docs/contracts.md, section 6): agents read the layout around a node and place or move
//! nodes, following the guidance in the server instructions and tool descriptions. Streamable HTTP at `POST /mcp`,
//! stateless: every request is answered with one JSON body, and the server never opens a stream of its own.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use axum::Json;
use axum::extract::{Query as UrlQuery, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::arrange;
use crate::placement::{self, Query, Region, Shape};
use crate::serve::{AppState, LayoutChange, Position, Waypoint, read_graph, route_key};
use crate::tracker::Tracker;

/// Space around the asked nodes in a render, in layout units, unless the agent gives a margin or a region
const RENDER_MARGIN: f64 = 60.0;

/// Whether the section tools (layout_section_set, layout_section_clear) are offered and layout_read answers name
/// sections. Off while section frames are on hold (aim-fal.44); the code stays so they can be switched back on.
const SECTIONS: bool = false;

/// The tools a section belongs to (see [`SECTIONS`])
const SECTION_TOOLS: &[&str] = &["layout_section_set", "layout_section_clear"];

/// The protocol versions this server speaks, newest first. It answers `initialize` with the client's version when it
/// is one of these, else the newest.
const VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// The server instructions: what the server is, the core rules, and which tool description holds the rest of the
/// guidance (projects, sections and the rearrange steps in layout_read, rules 1 to 7 and the checks in layout_place,
/// rule 8 in layout_route, the scheme catalogue in layout_metrics). Claude Code cuts the instructions and each tool
/// description at 4,096 characters (aim-fal.61), so the instructions stay short and no description grows past it;
/// tests/serve.rs checks both. The answer to `initialize` adds [`link_instructions`].
pub const INSTRUCTIONS: &str = "\
beads-graph lays out the issue graph by hand: every node sits where an agent or the user put it, and the view draws \
exactly that. Read the layout around the nodes you're about to place, place them, then read the checks in the answer \
and fix what they report.\n\
\n\
The rest of the guidance sits in the tool descriptions, each beside the step it serves; read those of the tools you \
use, and if your client defers tool definitions, load these before you start. layout_read: projects and their bases, \
sections, and how to rearrange a tree. layout_place: the rules for every scheme (1 to 7) and the checks. layout_route: \
rule 8, on routing edges. layout_metrics: the catalogue of schemes. layout_arrange: an optional shortcut that works \
out positions after a scheme. graph_icon_set: how to draw a project icon.\n\
\n\
Writes go through a lock on the part of the graph you work on (layout_lock): a placer holds one from its start, any \
other agent takes one first. A write outside it is refused, with the reason.\n\
\n\
Coordinates are layout units: x grows to the right, y grows downwards. A task, feature or epic is drawn as a box \
centred on its position, with its title inside: 60 units wide for a task, 70 for a feature, 82 for an epic (10 more \
at the top of a tree), and as tall as the title needs, about 16 for one line, 24 for two, 33 for three. A decision \
is a small diamond, about 11 across. Done nodes are a tenth smaller. layout_read gives each node's width and height.\n\
\n\
Edges point from the issue that waits to the one it waits on: a `blocks` edge goes from the blocked issue (`from`) \
to its blocker (`to`), a parent-child edge from the child to its parent. Work happens from `to` to `from`.\n\
\n\
Keep the layout a project has and place new nodes into its scheme. Re-lay out the project only when a new node can't \
go in without overlaps or long edges, or when the scheme no longer matches how the work is grouped. Where \
possible, re-lay out only the smallest section that makes it work.\n\
\n\
Filing issues: follow the filing-issues skill.\n\
\n\
Standing rules and steering. A placer's prompt may carry standing rules (the user's arranging preferences in free \
text: groupings, neighbours, edges, schemes per project, spacing) and, for a rearrangement, steering. Both win over the \
scheme catalogue (layout_metrics) and over the threshold for re-laying out above, within the scope and level of the \
job; apply what you can with these tools, and name in your report each rule you couldn't apply.\n\
\n\
Fit the layout to the subject: a scheme from the catalogue (layout_metrics) per section; one idea may use several. \
Radial is one scheme among many, not the default.\n\
\n\
Compact comes first: short edges, tight sections, compact bases, each node near its neighbours. Crossings cost \
little (blocks edges arch over the plane): never spread a layout out to remove them.";

/// The tools `tools/list` offers: all of [`tools`], without the section tools while [`SECTIONS`] is off
fn offered_tools() -> Value {
    let mut all = tools();
    if !SECTIONS && let Some(list) = all.as_array_mut() {
        list.retain(|t| {
            !t["name"]
                .as_str()
                .is_some_and(|n| SECTION_TOOLS.contains(&n))
        });
    }
    all
}

fn tools() -> Value {
    json!([
        {
            "name": "layout_read",
            "title": "Read the layout",
            "description": "\
    The layout around some nodes: their positions, sizes (`width` and `height` of the box the view draws) and \
    parents, the edges at them, where those edges lead (`outside`), the other placed nodes nearby (`nearby`, what a \
    placement could collide with), and the checks (overlaps, crossings, nodes without a position). Name the nodes by \
    `ids`, by `around` (a node and everything within `depth` edges of it, parent links included), by `subtree` (a \
    node and its descendants), by `repo` (the nodes that belong to a repository, `owner/name`), by `region` (every \
    placed node inside a rectangle), or a mix. Before placing a new node, read around its parent; before rearranging a \
    group, read its subtree.\n\
    \n\
    Pages. An answer holds at most 150 nodes (`limit`, default 150). When the nodes named are more, it holds a \
    `page`: `total`, `remaining` and `next`; call again with the same arguments and `offset: next` until no `next` \
    is left, and read the whole scope that way, even the whole graph (`all`). Each edge and each item of the checks \
    comes once, on the page of its first node; `bounds` are those of the whole scope, `nearby` is on the first page.\n\
    \n\
    Projects. An issue at the top of a tree with children (an idea) is not drawn as a box: it is the base of its \
    project, a smooth shape under all its descendants, 30 units out from their outlines, following their dents. \
    layout_read marks it `base: true`. Its parent links to its children are not drawn and don't count in the checks, \
    so its children need not fan out round it: lay the project out freely, by its sections. Don't place the root \
    itself; it moves along with its project, and new children start beside it. Keep a project's nodes together so \
    its base stays one compact shape, and keep nodes off other projects' bases (the checks list them under `bases`). \
    When a place or move makes a base grow into a neighbour, the core pushes the neighbour (and what that one then \
    runs into) away, whole and just far enough; the answer lists them under `pushed`. So grow a project where its \
    scheme puts the new nodes, and leave making room between projects to the core. An idea whose issues are all \
    closed, its root too, is collapsed: the view draws it as one node, and layout_read marks its root `collapsed: \
    true` and its nodes `folded_into` the root. Its nodes keep their positions and its base keeps its room in the \
    checks and the push, so it opens again where it was; leave them be.\n\
    \n\
    Sections. A section is a part of a tree that reads as one subject: a parent with its children, a blocks chain \
    and what hangs off it, the issues of one repo, a cluster of loose ideas. A small tree is one section; a big one \
    has several, usually one per child epic or feature, plus one for the loose leaves of the root. Give each section \
    its own area, with a little clear space between it and the next.\n\
    \n\
    How to rearrange a tree:\n\
    a. Read it (layout_read with its subtree, layout_metrics for the numbers before).\n\
    b. Work out the sections and pick a scheme for each from its signals (the catalogue is in layout_metrics).\n\
    c. Place section by section: work out the positions for the scheme (yourself, or with layout_arrange as a \
    start), place them with layout_place, and fix what the checks report. Then arrange the sections relative to each \
    other, and route the edges that still cut through a group (rule 8, in layout_route).\n\
    d. Measure again, and report per section: its nodes (or its top node), the scheme and the reason for it, then \
    the bounds, overlaps and crossings before and after.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ids": {"type": "array", "items": {"type": "string"}, "description": "Issue IDs"},
                    "around": {"type": "string", "description": "An issue ID: it and its neighbours"},
                    "subtree": {"type": "string", "description": "An issue ID: it and its descendants (an idea's scope)"},
                    "repo": {"type": "string", "description": "owner/name: the nodes that belong to that repository"},
                    "all": {"type": "boolean", "description": "Every node in the graph (page through it with `offset`)"},
                    "depth": {"type": "integer", "minimum": 0, "maximum": 6, "description": "How many edges out from `around` (default 1)"},
                    "region": {
                        "type": "object",
                        "properties": {
                            "x0": {"type": "number"}, "y0": {"type": "number"},
                            "x1": {"type": "number"}, "y1": {"type": "number"}
                        },
                        "required": ["x0", "y0", "x1", "y1"],
                        "description": "A rectangle in layout units"
                    },
                    "margin": {"type": "number", "minimum": 0, "description": "How far beyond the nodes' bounds to report `nearby` nodes (default 150)"},
                    "offset": {"type": "integer", "minimum": 0, "description": "Where the page starts among the nodes named: the `next` of the page before (default 0)"},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 150, "description": "How many nodes per page (default and at most 150)"}
                }
            },
            "annotations": {"readOnlyHint": true, "openWorldHint": false}
        },
        {
            "name": "layout_place",
            "title": "Place nodes",
            "description": "\
    Puts nodes at the positions given, in layout units, and marks them placed. The view moves them there at once. \
    Follow the scheme of the node's section (the catalogue is in layout_metrics) and the rules below: `blocks` \
    chains in one direction, decisions beside what they govern, 20 units between outlines, compact sections with \
    short edges. The answer holds the checks for the placed nodes: fix any overlap it reports.\n\
    \n\
    Rules for every scheme:\n\
    1. A parent and its children form one group; keep the group close enough to read as one, with clear space \
    between it and the next group.\n\
    2. A chain of `blocks` edges reads in one direction: put the blocked issue after its blocker (to the right, or \
    below), in the order the work happens.\n\
    3. A decision sits beside what it governs (its parent, else the node it is related to, else the node it blocks), \
    about 15 units from its box, or in the decision column of its section (scheme 7).\n\
    4. Keep the outlines of two nodes at least 20 units apart. Boxes are wider than tall: a row of them needs about \
    80 to 110 units between centres, a column about 40 to 55. A decision and the node it governs may sit closer (8).\n\
    5. Keep it compact: short edges, tight groups, each node near what it has edges to. Order siblings so their edges \
    to other groups leave on the side those groups are on. Put groups with many edges between them next to each \
    other. Crossings cost little (blocks edges arch over the plane): never spread a section out to remove one. An \
    edge that would cut through a group goes round it: route it (rule 8, in layout_route).\n\
    6. When you place new nodes (not when you rearrange), leave what is already placed where it is. A new node goes \
    into the free space of its section where the section's scheme puts it: the next step of a timeline, a new row of \
    a tree, its lane. The core already put each new node beside its parent by a simple rule; layout_unplaced lists \
    them, and they stay unplaced until you place or move them. If there's no room, move the section's nodes apart a \
    little rather than piling up; leave other sections alone. A rearrangement may move every node of the scope it was \
    given.\n\
    7. Projects sit on their bases; roots without children are single boxes. Keep a root without children at least \
    the width of a small group (about 150 units) from other trees, and off every base.\n\
    \n\
    The checks: `overlaps` lists node pairs closer than rule 4 allows, `crossings` the edge pairs whose lines cross, \
    straight or along their waypoints. Only parent and `blocks` edges count: the view draws `related` and other \
    edges only for a selected or hovered node, so the check is about parent and `blocks` edges. Every place, move and \
    route answers with the checks for the nodes it touched. Aim for no overlaps; a few crossings in a compact layout \
    are fine. To check a section as a whole, layout_metrics gives the numbers as text; layout_render \
    draws a small picture, for when the numbers don't tell you enough.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "positions": {
                        "type": "object",
                        "additionalProperties": {
                            "type": "object",
                            "properties": {"x": {"type": "number"}, "y": {"type": "number"}},
                            "required": ["x", "y"]
                        },
                        "description": "Issue ID to position, e.g. {\"aim-fal.21\": {\"x\": 120, \"y\": -40}}"
                    }
                },
                "required": ["positions"]
            },
            "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}
        },
        {
            "name": "layout_move",
            "title": "Move nodes",
            "description": "\
    Shifts nodes by dx, dy in layout units, keeping their shape; with `subtree`, each node's descendants move along. \
    Use it to make room for a new node or to move a whole group next to the group it has edges to. Nodes without a \
    position are skipped and listed in the answer. The answer holds the checks for the moved nodes.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ids": {"type": "array", "items": {"type": "string"}, "description": "Issue IDs"},
                    "dx": {"type": "number"},
                    "dy": {"type": "number"},
                    "subtree": {"type": "boolean", "description": "Move each node's descendants too (default false)"}
                },
                "required": ["ids", "dx", "dy"]
            },
            "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false}
        },
        {
            "name": "layout_arrange",
            "title": "Arrange nodes by a scheme",
            "description": "\
    An optional shortcut: works out positions for a set of nodes after one scheme of the catalogue (in \
    layout_metrics), from their sizes and the edges among them, so you don't compute rows, layers or rings by hand. \
    Use it, change what it gives, or place by hand; it is a tool, not a rule. `pattern`: `timeline` (columns by \
    blocks depth, blocker first, parallel steps stacked), `layered` (the same, ordered within each column to cross \
    as few edges as possible, counting edges to placed nodes outside; an edge that skips a column gets a waypoint in \
    each column it passes, in `routes`), `spine` (the longest blocks chain, or `spine`, on a line; every other node \
    beside the step it hangs off; nodes with no edge to them in `left_out`), `lanes` (one lane per list in `groups`, \
    else per `repo:` label; columns by blocks depth across all lanes), `tree` (parents centred over their children, \
    by parent links; tops `roots`, else those whose parent isn't among the nodes; `roots` alone takes their \
    subtrees), `matrix` (`rows`, one list per row, null for an empty cell; columns aligned), `cluster` (each list in \
    `groups` packed into a compact block, blocks side by side), `decisions` (a column beside the issues the \
    decisions govern, each at the height of its issue where there is room), `hub` (a ring round `hub`, or an arc \
    with `arc` in degrees clockwise from the right, as tight as the gaps allow; ordered towards their other \
    neighbours). Name the nodes by `ids` and/or `children` (the children of an issue); `rows`, `groups`, `spine` and \
    `roots` count too. `direction` is where the work flows (right, down, left, up; `tree` defaults to down, the rest \
    to right; `decisions`: right or left of the work). `at` is the top left corner of the result's outlines (for \
    `hub` its centre; for `decisions` the column's top left); without it the result keeps the top left corner of the \
    nodes as placed now (`hub`: round the hub where it is). The answer gives `positions` (ready for layout_place), \
    `routes` (ready for layout_route), the `bounds` of the outlines, and the checks the layout would have with them \
    (overlaps with nodes outside, crossings, bases). It writes nothing unless `place: true`; then it places them \
    (and their routes) like layout_place, and the answer adds `placed` and `pushed`. Either way other routes at \
    these nodes are dropped (`unrouted`).\n\
    \n\
    A shortcut, if you want it: layout_arrange works out positions for a set of nodes after a scheme (timeline, \
    layered, spine, lanes, tree, matrix, cluster, decisions, hub) from their sizes and the edges among them, and \
    answers them with the checks they would get; it writes only with `place: true`. It saves the arithmetic of rows, \
    layers, rings and crossing orders, nothing more: it is never a required step and sets no rule. Use it where it \
    saves you work, change what it gives, combine it with positions of your own, or place everything by hand.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pattern": {"type": "string", "enum": ["timeline", "layered", "spine", "lanes", "tree", "matrix", "cluster", "decisions", "hub"]},
                    "ids": {"type": "array", "items": {"type": "string"}, "description": "Issue IDs, in the order to keep where the scheme leaves one open"},
                    "children": {"type": "string", "description": "An issue ID: arrange its children"},
                    "rows": {"type": "array", "items": {"type": "array", "items": {"type": ["string", "null"]}}, "description": "matrix: one list per row (target), one entry per column (step)"},
                    "groups": {"type": "array", "items": {"type": "array", "items": {"type": "string"}}, "description": "cluster: the groups; lanes: the lanes"},
                    "roots": {"type": "array", "items": {"type": "string"}, "description": "tree: the top nodes"},
                    "spine": {"type": "array", "items": {"type": "string"}, "description": "spine: the main thread, in the order of the work"},
                    "hub": {"type": "string", "description": "hub: the node in the middle; it stays where it is"},
                    "arc": {
                        "type": "object",
                        "properties": {"from": {"type": "number"}, "to": {"type": "number"}},
                        "required": ["from", "to"],
                        "description": "hub: an arc instead of the full ring, degrees clockwise from the right (90 is below)"
                    },
                    "direction": {"type": "string", "enum": ["right", "down", "left", "up"]},
                    "order": {"type": "string", "enum": ["crossings", "given"], "description": "layered, timeline, hub: order to cross few edges, or keep the order given (default: crossings for layered and hub, given for timeline)"},
                    "gap": {"type": "number", "minimum": 0, "description": "Space between the outlines of neighbours in a column, row or ring (default 25)"},
                    "layer_gap": {"type": "number", "minimum": 0, "description": "Space between columns, levels, lanes and groups, and from the hub (default 60)"},
                    "at": {
                        "type": "object",
                        "properties": {"x": {"type": "number"}, "y": {"type": "number"}},
                        "required": ["x", "y"],
                        "description": "Top left corner of the result (hub: its centre)"
                    },
                    "place": {"type": "boolean", "description": "Write the positions and routes too (default false: only answer them)"}
                },
                "required": ["pattern"]
            },
            "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}
        },
        {
            "name": "layout_route",
            "title": "Route edges",
            "description": "\
    Sets the bend points (waypoints) of edges, in layout units: the view draws an edge from its `from` node through \
    the waypoints in order to its `to` node, with rounded corners, and straight when it has none. Key each edge \
    \"<from> <to>\" as layout_read lists it (parent links run from the child); an empty list clears the route. Use \
    it for an edge that would cut through a group or a node: route it round. The crossings checks count routed edges \
    along their waypoints. A routed edge ends on a box side: the left or right side at the height of the waypoint \
    next to that end when the waypoint is level with the box, the top or bottom at its x when it is straight above \
    or below. A route moves along when both its nodes move by the same offset (a group move); when one end is placed \
    or moved on its own the route is dropped, and that place or move names it in `unrouted`; so is a route the place or \
    move leaves running through a node or another project's base it didn't run through before. The answer holds the \
    checks for the edges' nodes.\n\
    \n\
    Rule 8 of the rules for every scheme (rules 1 to 7 are in layout_place):\n\
    8. Edges are drawn straight from centre to centre unless you route them. Route an edge with layout_route when \
    its straight line would cross a group it doesn't belong to, or run through or close past a node. A plain \
    crossing with another edge needs no route. Give it waypoints that take it round, keeping 20 units from \
    the outlines it passes. A routed edge ends on a side of its boxes: where the waypoint next to an end lies level \
    with the box (beside it, within its height), the edge comes in square to the left or right side at the \
    waypoint's height; where it lies straight above or below the box (within its width), square to the top or bottom \
    at the waypoint's x. So put the first and last waypoint level with or straight above or below their node; \
    several routes into one box then come in side by side. Prefer horizontal and vertical segments where the nodes \
    allow them (leave a node sideways, run along, turn into the target), and keep a route to two or three bends; \
    there is no grid, so a diagonal is fine where a right-angled route would need more bends. Leave edges inside a \
    group straight: a fan reads best with straight spokes. Routes between the same two groups run side by side about \
    10 units apart, not on top of each other. A route moves along when both its nodes move together (layout_move of \
    a subtree, or of both ids); placing or moving one end on its own drops it, and so does placing a node or a base \
    onto its path; the answer lists it in `unrouted`: route those again, or leave them straight where the new spot no longer needs a detour.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "routes": {
                        "type": "object",
                        "additionalProperties": {
                            "type": "array",
                            "maxItems": 32,
                            "items": {
                                "type": "object",
                                "properties": {"x": {"type": "number"}, "y": {"type": "number"}},
                                "required": ["x", "y"]
                            }
                        },
                        "description": "\"<from> <to>\" to its waypoints, e.g. {\"aim-fal.23 aim-fal\": [{\"x\": 40, \"y\": -80}, {\"x\": 120, \"y\": -80}]}"
                    }
                },
                "required": ["routes"]
            },
            "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}
        },
        {
            "name": "layout_metrics",
            "title": "Measure the layout",
            "description": "\
    The layout's numbers for some nodes, as a few lines of text: how many are placed, their bounds, the overlaps and \
    crossings of parent and blocks edges at them, the tightest gaps between outlines, and the longest of those \
    edges. The cheapest check of your work: use it after placing or moving, and render only when numbers don't settle \
    it. Name the nodes as for layout_read.\n\
    \n\
    The catalogue. Each entry gives the signals that call for it and its geometry. Signals to read: the type mix \
    (epics, features, tasks, decisions), how many `blocks` edges there are and whether they form one chain or a \
    tangle, the depth of the tree, `repo:` labels, and what the titles and descriptions are about.\n\
    1. Spine with side branches. Signals: an epic or feature with one main thread of work (a long blocks chain) and \
    extras that hang off it. Geometry: the main thread on a straight line, in the order of the work; side issues at \
    right angles to it, beside the step they belong to; a side edge that needs a bend leaves the spine at right \
    angles, then runs along.\n\
    2. Timeline or pipeline. Signals: a plan of ordered steps, a blocks chain that covers most of the section. \
    Geometry: steps left to right in the order they happen, done steps towards the left; parallel steps of the same \
    stage stacked in one column.\n\
    3. Swimlanes. Signals: work spread over several repos or components (`repo:` labels, component names in titles). \
    Geometry: one horizontal lane per repo or component; work inside a lane left to right; edges between lanes run \
    vertically, and one that skips a lane goes along the gap between lanes, not through the lane in between.\n\
    4. Top-down tree. Signals: a deep breakdown (three levels or more), few blocks edges across branches. Geometry: \
    parent above its children, children in a row below it, each level one row lower; subtrees side by side, never \
    interleaved. Parent links stay straight; route only the edges across branches.\n\
    5. Layered dependency graph. Signals: many blocks edges with no main thread. Geometry: layers by dependency \
    depth (issues with no blocker in the first layer, then what waits only on those, and so on), layers as columns \
    left to right; order the nodes within each layer to cross few edges. An edge that spans more than \
    one layer gets one waypoint per layer it skips, in a free slot of that layer, so it doesn't cut through nodes.\n\
    6. Matrix. Signals: the same steps repeated on N targets (titles like \"X for A\", \"X for B\"). Geometry: a \
    grid, one row per target and one column per step, so that a row reads as one target and a column as one step.\n\
    7. Decision column. Signals: a section with several decisions. Geometry: its decisions in a column beside its \
    work, oldest at the top, each at the height of the issue it governs where that works; this replaces decisions \
    orbiting their parent.\n\
    8. Decision tree. Signals: research or a question with options (titles that ask, decisions that choose). \
    Geometry: the question on top, the options branching below it, the chosen one continuing downwards with its \
    follow-up work, rejected ones ending as short stubs.\n\
    9. Theme clusters. Signals: a backlog of loose ideas or tasks with few edges between them. Geometry: pack the \
    issues into tight clusters by topic (what the titles are about), clusters a little apart from each other.\n\
    10. Hub and spokes. Signals: only a real hub, one node with many independent leaves that have no edges among \
    themselves. Geometry: leaves close round the hub, on a ring or arc of modest radius; many leaves go in a \
    tight grid or cluster beside it, never a wide ring.\n\
    11. Sections of mixed schemes. Signals: a big tree whose parts are about different kinds of work. Geometry: each \
    section laid out with its own scheme, sections in their own areas, placed so the edges between sections stay \
    short.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ids": {"type": "array", "items": {"type": "string"}, "description": "Issue IDs"},
                    "around": {"type": "string", "description": "An issue ID: it and its neighbours"},
                    "subtree": {"type": "string", "description": "An issue ID: it and its descendants (an idea's scope)"},
                    "repo": {"type": "string", "description": "owner/name: the nodes that belong to that repository"},
                    "all": {"type": "boolean", "description": "Every node in the graph"},
                    "depth": {"type": "integer", "minimum": 0, "maximum": 6, "description": "How many edges out from `around` (default 1)"},
                    "region": {
                        "type": "object",
                        "properties": {
                            "x0": {"type": "number"}, "y0": {"type": "number"},
                            "x1": {"type": "number"}, "y1": {"type": "number"}
                        },
                        "required": ["x0", "y0", "x1", "y1"],
                        "description": "A rectangle in layout units"
                    }
                }
            },
            "annotations": {"readOnlyHint": true, "openWorldHint": false}
        },
        {
            "name": "layout_render",
            "title": "Render a region",
            "description": "\
    A small schematic picture of a region, as PNG: node IDs, shapes and edges, nothing else. The nodes you name are \
    drawn in full, other placed nodes in the region lighter, overlapping nodes ringed red; the region's coordinates are \
    in the bottom corner. Without `region` it crops to the named nodes plus `margin` (default 60). An image costs about \
    one token per 28 x 28 pixels, so keep `size` small (default 560 px on the long edge) and prefer layout_metrics \
    when numbers will do.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ids": {"type": "array", "items": {"type": "string"}, "description": "Issue IDs"},
                    "around": {"type": "string", "description": "An issue ID: it and its neighbours"},
                    "subtree": {"type": "string", "description": "An issue ID: it and its descendants (an idea's scope)"},
                    "repo": {"type": "string", "description": "owner/name: the nodes that belong to that repository"},
                    "all": {"type": "boolean", "description": "Every node in the graph (too many here; for layout_metrics)"},
                    "depth": {"type": "integer", "minimum": 0, "maximum": 6, "description": "How many edges out from `around` (default 1)"},
                    "region": {
                        "type": "object",
                        "properties": {
                            "x0": {"type": "number"}, "y0": {"type": "number"},
                            "x1": {"type": "number"}, "y1": {"type": "number"}
                        },
                        "required": ["x0", "y0", "x1", "y1"],
                        "description": "A rectangle in layout units"
                    },
                    "margin": {"type": "number", "minimum": 0, "description": "Space around the named nodes, in layout units (default 60)"},
                    "size": {"type": "integer", "minimum": 200, "maximum": 1200, "description": "Long edge in pixels (default 560)"}
                }
            },
            "annotations": {"readOnlyHint": true, "openWorldHint": false}
        },
        {
            "name": "layout_section_set",
            "title": "Set a section",
            "description": "\
    Creates or replaces a section: a set of nodes you laid out together by one placement scheme. The view draws a \
    light frame around them with the label at its top edge, under the edges and nodes, following them as they move. \
    `id` names the section, unique in the graph: start it with the root issue of the tree it is in, e.g. \
    `aim-fal/core`. Setting an `id` again replaces that section whole. `scheme` names the scheme the section \
    follows; `ids` are its nodes. Keep sections apart, so their frames don't overlap. layout_read answers name the \
    sections its nodes are in.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": {"type": "string", "description": "The section's name, e.g. aim-fal/core"},
                    "label": {"type": "string", "description": "Shown at the top of the frame: a few words"},
                    "scheme": {"type": "string", "description": "The placement scheme the section follows"},
                    "ids": {"type": "array", "items": {"type": "string"}, "minItems": 1, "description": "Issue IDs of its nodes"}
                },
                "required": ["id", "label", "scheme", "ids"]
            },
            "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}
        },
        {
            "name": "layout_section_clear",
            "title": "Clear sections",
            "description": "\
    Drops sections by their `id`; their nodes stay where they are. Sections not stored are listed as `missing`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ids": {"type": "array", "items": {"type": "string"}, "minItems": 1, "description": "Section IDs"}
                },
                "required": ["ids"]
            },
            "annotations": {"readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false}
        },
        {
            "name": "graph_icon_set",
            "title": "Set a project icon",
            "description": "\
    Sets the icon of an idea (an issue at the top of a tree, `id`): an SVG the view shows large and translucent on \
    the idea's base, under its nodes, so the project can be told apart from its neighbours at a glance. Make it \
    from the subject matter, what the idea and its children are about (layout_read with `subtree` gives their \
    titles), never the name in letters. Draw one simple pictogram: `viewBox=\"0 0 64 64\"`, a few bold filled \
    shapes (paths, circles, rects) that still read when small, in one or two strong colours that suit the subject; \
    no text, gradients, filters, images or links; at most 12 kB. With it, two colours that go together, chosen with \
    the icon to suit the subject: `color`, the colour of the base, `#rrggbb` (usually the icon's main colour); the \
    view fills the base with it faintly in both themes, so pick a clear, saturated colour, distinct from the \
    neighbouring projects; and `accent`, `#rrggbb`, a second colour that sets it off (a contrasting or complementary \
    hue, as teal with amber), which the view uses for details of the base. The icon may use both. Setting it again \
    replaces all three; `svg` empty drops them.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": {"type": "string", "description": "The idea's issue ID"},
                    "svg": {"type": "string", "description": "The icon: one <svg> element with a viewBox"},
                    "color": {"type": "string", "description": "The base colour, #rrggbb"},
                    "accent": {"type": "string", "description": "The accent colour that goes with the base colour, #rrggbb"}
                },
                "required": ["id"]
            },
            "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}
        },
        {
            "name": "graph_archive",
            "title": "Archive a finished subtree",
            "description": "\
    Archives the issue `id` with its whole subtree (every issue below it by parent): each gets the label `archived`, \
    and the graph leaves them out from then on (aim-fal.83.1). Archive finished work as a whole, a project or an \
    epic, not single leaves. The answer lists the subtree (`ids`) and those of it that aren't closed (`open`). \
    `dryRun: true` answers the same and archives nothing: use it to check a subtree first. Nothing is lost: the user \
    brings a subtree back from the view's archive. Changes no issue but its labels, and no layout.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": {"type": "string", "description": "The issue at the top of the subtree"},
                    "dryRun": {"type": "boolean", "description": "Only answer what it would archive"}
                },
                "required": ["id"]
            },
            "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}
        },
        {
            "name": "layout_unplaced",
            "title": "List unplaced nodes",
            "description": "\
    The nodes nobody has placed yet: new issues the core put beside their parent by a simple rule (`auto`), until an \
    agent places them. Each comes with its parent and where the core put it. Place every one of them with \
    layout_place (read around its parent first), or move it with layout_move; either makes it placed, also where you \
    keep the core's spot.",
            "inputSchema": {"type": "object", "properties": {}},
            "annotations": {"readOnlyHint": true, "openWorldHint": false}
        },
        {
            "name": "layout_lock",
            "title": "Lock part of the layout",
            "description": "\
    Takes a lock on the part of the graph you are about to arrange, or releases yours. Every write to the layout \
    (layout_place, layout_move, layout_arrange with place, layout_route, graph_icon_set) goes through only inside the \
    lock of the agent that writes, so two agents never arrange the same nodes at once; the view draws each lock as a \
    frame with its holder and age. A placer gets its lock when it starts and needn't call this, unless a write says \
    its lock ran out. Any other agent takes one before it writes: `scope` is `idea:<id>` (the issue and its \
    descendants), `repo:<owner>/<name>`, `everything`, or `nodes` with `ids`. A lock that shares nodes with someone \
    else's is refused, with who holds what since when: wait, or lock less. You hold one lock; a new one replaces \
    yours. Each of your calls keeps it for two more minutes; without calls it runs out. `release: true` drops it when \
    you're done.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "scope": {"type": "string", "description": "idea:<id>, repo:<owner>/<name>, everything, or nodes"},
                    "ids": {"type": "array", "items": {"type": "string"}, "description": "The nodes, for the scope nodes"},
                    "release": {"type": "boolean", "description": "Drop your lock instead"}
                }
            },
            "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}
        },
        {
            "name": "graph_highlight",
            "title": "Highlight part of the graph",
            "description": "\
    Points the user to part of the graph: the view draws a frame round the nodes `ids` and the rectangle `region` \
    (either or both), with `label` on it, e.g. the nodes you are asking about or a plan you just filed. When the \
    frame is out of their view, an entry in the log at the upper right says who highlights what; a click on it takes \
    them there. `from` names you in the log (a few words, e.g. `Orchestrator (aim-fal)`). The highlight stays for `seconds` (default \
    30) once the user is at the view, beside any others of yours; they may drop it sooner. The answer gives its `id`. \
    `clear: true` drops all of yours, `clear: [<id>, …]` those of yours with these IDs. \
    Changes nothing in the graph or the layout.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ids": {"type": "array", "items": {"type": "string"}, "description": "Issue IDs to frame"},
                    "region": {
                        "type": "object",
                        "properties": {
                            "x0": {"type": "number"}, "y0": {"type": "number"},
                            "x1": {"type": "number"}, "y1": {"type": "number"}
                        },
                        "required": ["x0", "y0", "x1", "y1"],
                        "description": "A rectangle in layout units"
                    },
                    "label": {"type": "string", "description": "Optional: what to look at, a word or two (at most 20 characters)"},
                    "from": {"type": "string", "description": "Who highlights, a few words (at most 40 characters)"},
                    "seconds": {"type": "integer", "minimum": 5, "maximum": 3600, "description": "How long it stays (default 30)"},
                    "clear": {
                        "anyOf": [{"type": "boolean"}, {"type": "array", "items": {"type": "string"}}],
                        "description": "Drop highlights instead: true for all yours, or the IDs of some of yours"
                    }
                }
            },
            "annotations": {"readOnlyHint": true, "openWorldHint": false}
        }
    ])
}

/// `GET /mcp`: this server opens no stream of its own (allowed by the transport)
pub(crate) async fn get() -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, "POST")],
        "POST JSON-RPC messages here\n",
    )
        .into_response()
}

/// `POST /mcp`: one JSON-RPC message, or a batch. Requests get a JSON body; notifications and responses 202.
///
/// `?agent=<id>` in the URL names the calling agent for `event: attention` (the host bridge puts it there); without
/// it the event says `placer`.
pub(crate) async fn post<T>(
    State(s): State<Arc<AppState<T>>>,
    UrlQuery(query): UrlQuery<HashMap<String, String>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    // DNS rebinding: a page elsewhere must not reach this through the user's browser
    if let Some(origin) = headers.get(header::ORIGIN)
        && !local_origin(origin.to_str().unwrap_or(""))
    {
        return (StatusCode::FORBIDDEN, "origin not allowed\n").into_response();
    }
    let agent: String = match query.get("agent").map(|a| a.trim()) {
        Some(a) if !a.is_empty() => a.chars().take(120).collect(),
        _ => "placer".into(),
    };
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok());
    let msg: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => {
            return Json(error(Value::Null, -32700, &format!("parse error: {e}"))).into_response();
        }
    };
    let answers: Vec<Value> = match msg {
        Value::Array(msgs) => {
            let mut out = Vec::new();
            for m in msgs {
                out.extend(handle(&s, m, &agent, host).await);
            }
            if out.is_empty() {
                return StatusCode::ACCEPTED.into_response();
            }
            return Json(Value::Array(out)).into_response();
        }
        m => handle(&s, m, &agent, host).await.into_iter().collect(),
    };
    match answers.into_iter().next() {
        Some(a) => Json(a).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

/// How to link to a node in a chat (aim-fal.5): a link to the view at the address the agent reached this server on,
/// from the `Host` header when it is a loopback address with a port, else a placeholder.
fn link_instructions(host: Option<&str>) -> String {
    let address = host
        .filter(|h| local_origin(&format!("http://{h}")))
        .unwrap_or("<this server's host:port>");
    format!(
        "To point the user at an issue in a chat, write a markdown link to the view with its ID as `focus`: \
[aim-fal.5](http://{address}/?focus=aim-fal.5). In Paseo with the beads-graph plugin a click opens the graph \
screen on that node; elsewhere it opens the view in the browser."
    )
}

fn local_origin(origin: &str) -> bool {
    let Some(rest) = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
    else {
        return false;
    };
    let host = match rest.rsplit_once(':') {
        Some((h, port)) if port.chars().all(|c| c.is_ascii_digit()) => h,
        _ => rest,
    };
    matches!(host, "127.0.0.1" | "localhost" | "[::1]")
}

fn error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

fn ok(id: Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

/// The answer to one message; none for notifications and responses
async fn handle<T>(s: &AppState<T>, msg: Value, agent: &str, host: Option<&str>) -> Option<Value>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let id = msg.get("id").cloned();
    let Some(method) = msg.get("method").and_then(Value::as_str) else {
        // a response to something we never asked, or garbage without an ID: nothing to answer
        return id.map(|id| error(id, -32600, "invalid request"));
    };
    let id = id?; // a notification (initialized, cancelled): nothing to answer
    let params = msg.get("params").cloned().unwrap_or(json!({}));
    Some(match method {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str);
            let version = asked
                .filter(|v| VERSIONS.contains(v))
                .unwrap_or(VERSIONS[0]);
            ok(
                id,
                json!({
                    "protocolVersion": version,
                    "capabilities": {"tools": {"listChanged": false}},
                    "serverInfo": {"name": "beads-graph", "title": "beads-graph layout", "version": env!("CARGO_PKG_VERSION")},
                    "instructions": format!("{INSTRUCTIONS}\n\n{}", link_instructions(host)),
                }),
            )
        }
        "ping" => ok(id, json!({})),
        "tools/list" => ok(id, json!({"tools": offered_tools()})),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            match name {
                _ if !SECTIONS && SECTION_TOOLS.contains(&name) => {
                    error(id, -32602, &format!("unknown tool {name:?}"))
                }
                "layout_lock"
                | "layout_read"
                | "layout_place"
                | "layout_move"
                | "layout_arrange"
                | "layout_metrics"
                | "layout_render"
                | "layout_unplaced"
                | "layout_section_set"
                | "layout_section_clear"
                | "layout_route"
                | "graph_highlight"
                | "graph_archive"
                | "graph_icon_set" => match call(s, name, args, agent).await {
                    Ok(Answer::Json(v)) => ok(id, text_result(&v, false)),
                    Ok(Answer::Text(t)) => ok(
                        id,
                        json!({"content": [{"type": "text", "text": t}], "isError": false}),
                    ),
                    Ok(Answer::Image(png, caption)) => ok(
                        id,
                        json!({"content": [
                            {"type": "image", "data": crate::render::base64(&png), "mimeType": "image/png"},
                            {"type": "text", "text": caption}
                        ], "isError": false}),
                    ),
                    Err(Failure::Tool(m)) => ok(id, text_result(&json!({"error": m}), true)),
                    Err(Failure::Internal(e)) => {
                        eprintln!("beads-graph: mcp {name}: {e:#}");
                        error(id, -32603, &format!("{e:#}"))
                    }
                },
                _ => error(id, -32602, &format!("unknown tool {name:?}")),
            }
        }
        _ => error(id, -32601, &format!("method not found: {method}")),
    })
}

fn text_result(v: &Value, is_error: bool) -> Value {
    // Compact: indentation would cost a third of the answer in tokens (aim-fal.69)
    let text = serde_json::to_string(v).expect("JSON serialises");
    json!({"content": [{"type": "text", "text": text}], "structuredContent": v, "isError": is_error})
}

/// How many IDs `event: attention` lists; `more` counts the rest
const ATTENTION_IDS: usize = 400;
/// The longest label of a highlight, in characters (aim-fal.47: "Max chars: 20 (?)")
const LABEL_CHARS: usize = 20;

/// `event: attention`: where a layout call looked (`region`, joined with the bounds of the outlines of `ids` where they
/// are placed in `layout`) and what it touched, for the view's viewfinder frame. `moving`: the call placed or moved
/// `ids`. Nothing is sent when there is no box (none of the nodes is placed).
#[allow(clippy::too_many_arguments)]
fn look<T>(
    s: &AppState<T>,
    shape: &Shape,
    agent: &str,
    tool: &str,
    region: Option<Region>,
    ids: &[String],
    layout: &crate::serve::Layout,
    moving: bool,
) {
    let b = match (region, placement::outline_bounds(shape, layout, ids)) {
        (Some(r), Some(b)) => Region {
            x0: r.x0.min(b.x0),
            y0: r.y0.min(b.y0),
            x1: r.x1.max(b.x1),
            y1: r.y1.max(b.y1),
        },
        (r, b) => match r.or(b) {
            Some(b) => b,
            None => return,
        },
    };
    let mut v = json!({
        "agent": agent,
        "tool": tool,
        "box": b,
        "ids": &ids[..ids.len().min(ATTENTION_IDS)],
    });
    if ids.len() > ATTENTION_IDS {
        v["more"] = json!(ids.len() - ATTENTION_IDS);
    }
    if moving {
        v["moving"] = json!(true);
    }
    s.attention(&v);
}

enum Answer {
    Json(Value),
    /// Plain text, no structured copy: the cheapest to read
    Text(String),
    /// A PNG and a line about it
    Image(Vec<u8>, String),
}

enum Failure {
    /// The agent's mistake (unknown ID, bad arguments): told to the agent as a tool error
    Tool(String),
    Internal(anyhow::Error),
}

impl From<anyhow::Error> for Failure {
    fn from(e: anyhow::Error) -> Self {
        Self::Internal(e)
    }
}

fn args<A: for<'de> Deserialize<'de>>(v: Value) -> Result<A, Failure> {
    serde_json::from_value(v).map_err(|e| Failure::Tool(format!("arguments: {e}")))
}

/// How many nodes one `layout_read` answer holds unless asked otherwise, and at most (aim-fal.69). On the whole store
/// (1412 nodes, 2026-11-30) a node cost 250 characters of compact JSON with its edges on average and the fullest page
/// 46 kB, some 15k tokens: under the 25k tokens Claude Code takes from a tool by default (MAX_MCP_OUTPUT_TOKENS).
/// The whole store was 352 kB, too much for one answer however compact, hence pages.
const READ_PAGE: usize = 150;

/// Takes `offset` and `limit` out of `layout_read`'s arguments, checked, so the rest parse as [`ReadArgs`]
fn page_args(raw: &mut Value) -> Result<(usize, usize), Failure> {
    let mut take = |key: &str, min: u64, max: u64, default: u64| -> Result<usize, Failure> {
        match raw.as_object_mut().and_then(|o| o.remove(key)) {
            None | Some(Value::Null) => Ok(default as usize),
            Some(v) => v
                .as_u64()
                .filter(|n| (min..=max).contains(n))
                .map(|n| n as usize)
                .ok_or_else(|| {
                    Failure::Tool(format!(
                        "{key}: a whole number from {min} to {max} (is {v})"
                    ))
                }),
        }
    };
    let offset = take("offset", 0, u32::MAX as u64, 0)?;
    let limit = take("limit", 1, READ_PAGE as u64, READ_PAGE as u64)?;
    Ok((offset, limit))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadArgs {
    #[serde(default)]
    ids: Vec<String>,
    around: Option<String>,
    depth: Option<usize>,
    subtree: Option<String>,
    repo: Option<String>,
    #[serde(default)]
    all: bool,
    region: Option<RegionArg>,
    margin: Option<f64>,
}

#[derive(Deserialize)]
struct RegionArg {
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
}

#[derive(Deserialize)]
struct XY {
    x: f64,
    y: f64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlaceArgs {
    positions: BTreeMap<String, XY>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MoveArgs {
    ids: Vec<String>,
    dx: f64,
    dy: f64,
    #[serde(default)]
    subtree: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ArrangeArgs {
    pattern: String,
    #[serde(default)]
    ids: Vec<String>,
    children: Option<String>,
    #[serde(default)]
    rows: Vec<Vec<Option<String>>>,
    #[serde(default)]
    groups: Vec<Vec<String>>,
    #[serde(default)]
    roots: Vec<String>,
    #[serde(default)]
    spine: Vec<String>,
    hub: Option<String>,
    arc: Option<ArcArg>,
    direction: Option<String>,
    order: Option<String>,
    gap: Option<f64>,
    layer_gap: Option<f64>,
    at: Option<XY>,
    #[serde(default)]
    place: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ArcArg {
    from: f64,
    to: f64,
}

/// The request of a `layout_arrange` call, checked: every node known, none a project root, at most
/// [`placement::MAX_NODES`]
fn arrange_request(shape: &Shape, a: ArrangeArgs) -> Result<arrange::Request, Failure> {
    let pattern = arrange::Pattern::parse(&a.pattern).ok_or_else(|| {
        Failure::Tool(format!(
            "pattern: one of timeline, layered, spine, lanes, tree, matrix, cluster, decisions, hub (is {:?})",
            a.pattern
        ))
    })?;
    let direction = match a.direction.as_deref() {
        None => None,
        Some(d) => Some(arrange::Direction::parse(d).ok_or_else(|| {
            Failure::Tool(format!("direction: right, down, left or up (is {d:?})"))
        })?),
    };
    let crossings = match a.order.as_deref() {
        None => None,
        Some("crossings") => Some(true),
        Some("given") => Some(false),
        Some(o) => {
            return Err(Failure::Tool(format!(
                "order: crossings or given (is {o:?})"
            )));
        }
    };
    let finite = |v: Option<f64>, name: &str, default: f64| -> Result<f64, Failure> {
        match v {
            None => Ok(default),
            Some(v) if v.is_finite() && v >= 0.0 => Ok(v),
            Some(_) => Err(Failure::Tool(format!("{name}: a number of 0 or more"))),
        }
    };
    let gap = finite(a.gap, "gap", arrange::GAP)?;
    let layer_gap = finite(a.layer_gap, "layer_gap", arrange::LAYER_GAP)?;
    if a.at
        .as_ref()
        .is_some_and(|p| !p.x.is_finite() || !p.y.is_finite())
        || a.arc
            .as_ref()
            .is_some_and(|r| !r.from.is_finite() || !r.to.is_finite())
    {
        return Err(Failure::Tool("at and arc: finite numbers".into()));
    }
    // every node named anywhere, first mention first
    let mut named: Vec<String> = Vec::new();
    let add = |id: &String, named: &mut Vec<String>| {
        if !named.contains(id) {
            named.push(id.clone());
        }
    };
    for id in &a.ids {
        add(id, &mut named);
    }
    let mut check: Vec<String> = Vec::new();
    check.extend(a.children.iter().cloned());
    check.extend(a.roots.iter().cloned());
    check.extend(a.hub.iter().cloned());
    check.extend(a.ids.iter().cloned());
    check.extend(a.spine.iter().cloned());
    check.extend(a.groups.iter().flatten().cloned());
    check.extend(a.rows.iter().flatten().flatten().cloned());
    let missing: Vec<String> = check.into_iter().filter(|id| !shape.contains(id)).collect();
    if !missing.is_empty() {
        return Err(unknown(&missing));
    }
    if let Some(p) = &a.children {
        let kids: Vec<String> = shape
            .ids()
            .filter(|id| shape.parent(id) == Some(p.as_str()))
            .map(String::from)
            .collect();
        if kids.is_empty() {
            return Err(Failure::Tool(format!("{p} has no children")));
        }
        for k in &kids {
            add(k, &mut named);
        }
    }
    if pattern == arrange::Pattern::Tree && a.ids.is_empty() && a.children.is_none() {
        for r in &a.roots {
            for id in shape.subtree(r) {
                add(&id, &mut named);
            }
        }
    }
    for id in a
        .spine
        .iter()
        .chain(a.groups.iter().flatten())
        .chain(a.rows.iter().flatten().flatten())
        .chain(a.roots.iter())
    {
        add(id, &mut named);
    }
    // a project root isn't drawn: it moves with its project (aim-fal.46)
    let roots: Vec<String> = a
        .roots
        .iter()
        .filter(|r| !shape.is_base(r))
        .cloned()
        .collect();
    let bases: Vec<&String> = named.iter().filter(|id| shape.is_base(id)).collect();
    if !bases.is_empty()
        && !(pattern == arrange::Pattern::Tree && bases.iter().all(|b| a.roots.contains(b)))
    {
        return Err(Failure::Tool(format!(
            "{} is the root of a project: it is drawn as its base and moves with its project; leave it out",
            bases
                .iter()
                .map(|b| b.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )));
    }
    named.retain(|id| !shape.is_base(id) && Some(id) != a.hub.as_ref());
    if named.is_empty() {
        return Err(Failure::Tool(
            "name the nodes: ids, children, rows, groups, spine or roots".into(),
        ));
    }
    if named.len() > placement::MAX_NODES {
        return Err(Failure::Tool(format!(
            "{} nodes; at most {} at once",
            named.len(),
            placement::MAX_NODES
        )));
    }
    let keep = |list: &[String]| -> Vec<String> {
        list.iter()
            .filter(|id| named.contains(id))
            .cloned()
            .collect()
    };
    Ok(arrange::Request {
        pattern,
        ids: named.clone(),
        rows: a.rows,
        groups: a.groups.iter().map(|g| keep(g)).collect(),
        roots: keep(&roots),
        spine: keep(&a.spine),
        hub: a.hub,
        arc: a.arc.map(|r| (r.from, r.to)),
        direction,
        gap,
        layer_gap,
        crossings,
        at: a.at.map(|p| (p.x, p.y)),
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SectionArgs {
    id: String,
    label: String,
    scheme: String,
    ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HighlightArgs {
    #[serde(default)]
    ids: Vec<String>,
    region: Option<RegionArg>,
    label: Option<String>,
    from: Option<String>,
    seconds: Option<u64>,
    clear: Option<ClearHighlights>,
}

/// `clear` of `graph_highlight`: all of the agent (`true`; `false` clears nothing), or those with these IDs
#[derive(Deserialize)]
#[serde(untagged)]
enum ClearHighlights {
    All(bool),
    Ids(Vec<String>),
}

/// `text` trimmed, on one line, cut to `max` characters
fn short(text: &str, max: usize) -> String {
    let one: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match one.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", one[..i].trim_end()),
        None => one,
    }
}

/// graph_archive (aim-fal.83.1)
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArchiveArgs {
    id: String,
    #[serde(default)]
    dry_run: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IconArgs {
    id: String,
    #[serde(default)]
    svg: Option<String>,
    #[serde(default)]
    color: Option<String>,
    #[serde(default)]
    accent: Option<String>,
}

/// A base colour as the core stores it: `#rrggbb`, lower case
fn check_color(field: &str, c: &str) -> Result<String, String> {
    let hex = c.strip_prefix('#').unwrap_or("");
    if hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(format!("#{}", hex.to_ascii_lowercase()))
    } else {
        Err(format!("{field}: #rrggbb, e.g. #2a9d8f (is {c:?})"))
    }
}

/// The most an icon may weigh, in bytes
const MAX_ICON: usize = 12_000;

/// An icon as the core stores it, or why not: one `<svg>` element with a viewBox, small, and nothing that runs,
/// loads or links (the view shows it as an image, which runs and loads nothing anyway; this keeps the file clean)
fn check_svg(svg: &str) -> Result<String, String> {
    if svg.len() > MAX_ICON {
        return Err(format!(
            "svg: {} bytes; at most {MAX_ICON}: simpler shapes, fewer points",
            svg.len()
        ));
    }
    let body = svg
        .strip_prefix("<?xml")
        .and_then(|r| r.split_once("?>"))
        .map_or(svg, |(_, rest)| rest)
        .trim();
    if !body.starts_with("<svg") || !body.ends_with("</svg>") {
        return Err("svg: one <svg> element, from <svg to </svg>".into());
    }
    let lower = body.to_ascii_lowercase();
    if !lower.contains("viewbox") {
        return Err("svg: give it a viewBox, e.g. viewBox=\"0 0 64 64\"".into());
    }
    for bad in [
        "<script",
        "<foreignobject",
        "<!entity",
        "<!doctype",
        "javascript:",
        "<image",
        "<iframe",
        "@import",
    ] {
        if lower.contains(bad) {
            return Err(format!("svg: no {bad}: shapes and colours only"));
        }
    }
    // event handlers (onclick=…)
    let bytes = lower.as_bytes();
    for (k, _) in lower.match_indices("on") {
        let before = if k == 0 { b' ' } else { bytes[k - 1] };
        let rest = &lower[k + 2..];
        let name_len = rest.bytes().take_while(|c| c.is_ascii_alphabetic()).count();
        if before.is_ascii_whitespace()
            && name_len > 0
            && rest[name_len..].trim_start().starts_with('=')
        {
            return Err("svg: no event handlers (on…= attributes)".into());
        }
    }
    // links only within the file: href="#id", url(#id)
    for (k, _) in lower.match_indices("href") {
        let Some(rest) = lower[k + 4..].trim_start().strip_prefix('=') else {
            continue;
        };
        if !rest
            .trim_start()
            .trim_start_matches(['"', '\''])
            .starts_with('#')
        {
            return Err("svg: links only within the file (href=\"#id\")".into());
        }
    }
    for (k, _) in lower.match_indices("url(") {
        if !lower[k + 4..]
            .trim_start()
            .trim_start_matches(['"', '\''])
            .starts_with('#')
        {
            return Err("svg: url() only within the file (url(#id))".into());
        }
    }
    Ok(body.to_string())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ClearArgs {
    ids: Vec<String>,
}

/// The sections, each with how many nodes it has instead of their IDs: what a set or clear answers
fn section_summary(sections: &crate::serve::Sections) -> Value {
    sections
        .sections
        .iter()
        .map(|c| json!({"id": c.id, "label": c.label, "scheme": c.scheme, "nodes": c.ids.len()}))
        .collect()
}

/// `layout_lock`: a scope to take, or `release`
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LockArgs {
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    ids: Option<Vec<String>>,
    #[serde(default)]
    release: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RouteArgs {
    routes: BTreeMap<String, Vec<Waypoint>>,
}

/// How many waypoints one edge may have
const MAX_WAYPOINTS: usize = 32;

/// Names the routes a place or move dropped because one end moved on its own (`unrouted`), when there are any
fn unrouted(answer: &mut Value, change: &LayoutChange, asked: &LayoutChange) {
    let dropped = change.unrouted(asked);
    if !dropped.is_empty() {
        answer["unrouted"] = json!(dropped);
    }
}

fn unknown(ids: &[String]) -> Failure {
    Failure::Tool(format!("not in the graph: {}", ids.join(", ")))
}

/// The nodes a read, metrics or render names, checked, with the layout they were picked from
async fn selection<T>(
    s: &AppState<T>,
    shape: &Shape<'_>,
    a: ReadArgs,
    max: usize,
) -> Result<
    (
        Vec<String>,
        Option<Region>,
        Option<f64>,
        crate::serve::Layout,
    ),
    Failure,
> {
    let region = a.region.map(|r| Region {
        x0: r.x0.min(r.x1),
        y0: r.y0.min(r.y1),
        x1: r.x0.max(r.x1),
        y1: r.y0.max(r.y1),
    });
    if a.ids.is_empty()
        && a.around.is_none()
        && a.subtree.is_none()
        && a.repo.is_none()
        && !a.all
        && region.is_none()
    {
        return Err(Failure::Tool(
            "name the nodes: ids, around, subtree, repo, all or region".into(),
        ));
    }
    if a.depth.is_some_and(|d| d > 6) {
        return Err(Failure::Tool("depth: at most 6".into()));
    }
    let margin = a.margin.filter(|m| m.is_finite() && *m >= 0.0);
    let q = Query {
        ids: a.ids,
        around: a.around.map(|id| (id, a.depth.unwrap_or(1))),
        subtree: a.subtree,
        all: a.all,
        repo: a.repo.filter(|r| !r.is_empty()),
        region,
        margin,
    };
    let layout = s.layout.load().await?;
    let ids = placement::select(shape, &layout, &q).map_err(|u| unknown(&u))?;
    if ids.len() > max {
        return Err(Failure::Tool(format!(
            "{} nodes; at most {max} at once: a smaller depth, subtree or region",
            ids.len(),
        )));
    }
    Ok((ids, region, margin, layout))
}

async fn call<T>(s: &AppState<T>, name: &str, raw: Value, agent: &str) -> Result<Answer, Failure>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    // every call of the holder renews its lock (aim-fal.73)
    s.locks_touch(agent);
    let graph = read_graph(&s.tracker).await?;
    let shape = Shape::new(&graph);
    // a write goes through only inside the caller's own lock
    let may = |ids: &[&str], edges: &[(&str, &str)]| -> Result<(), Failure> {
        s.may_write(agent, &shape, ids, edges)
            .map_err(Failure::Tool)
    };
    match name {
        "layout_lock" => {
            let a: LockArgs = args(raw)?;
            if a.release {
                let gone = s.locks.lock().expect("locks lock").release_holder(agent);
                s.locks_changed();
                return Ok(Answer::Json(match gone {
                    Some(id) => json!({"released": id}),
                    None => json!({"released": null, "note": "you held no lock"}),
                }));
            }
            let scope = a.scope.unwrap_or_default();
            let req = crate::locks::Request {
                holder: agent.to_string(),
                name: None,
                job: crate::locks::Job::Manual,
                scope: if scope.trim().is_empty() && a.ids.is_some() {
                    "nodes".into()
                } else {
                    scope
                },
                ids: a.ids,
            };
            match s.take_lock(req, &shape) {
                Ok(l) => {
                    let now = std::time::Instant::now();
                    let lease = s.locks.lock().expect("locks lock").lease().as_secs();
                    Ok(Answer::Json(json!({
                        "lock": l.json(now),
                        "covers": l.scope.describe(l.job),
                        "note": format!("Each of your calls keeps it for {lease} s more; release it with release: true when you're done."),
                    })))
                }
                Err(crate::locks::Refused::Bad(m)) => Err(Failure::Tool(m)),
                Err(crate::locks::Refused::Overlap { message, .. }) => Err(Failure::Tool(message)),
            }
        }
        "layout_read" => {
            let mut raw = raw;
            let (offset, limit) = page_args(&mut raw)?;
            let (ids, region, margin, layout) =
                selection(s, &shape, args(raw)?, usize::MAX).await?;
            let report = placement::read_page(&shape, &layout, &ids, margin, offset, limit);
            let page = &ids[offset.min(ids.len())..(offset.saturating_add(limit)).min(ids.len())];
            look(s, &shape, agent, name, region, page, &layout, false);
            let mut v = serde_json::to_value(report).expect("report serialises");
            if offset > 0 || page.len() < ids.len() {
                let next = offset + page.len();
                v["page"] = json!({"offset": offset, "total": ids.len(), "remaining": ids.len().saturating_sub(next)});
                if next < ids.len() {
                    v["page"]["next"] = json!(next);
                }
            }
            if !SECTIONS {
                return Ok(Answer::Json(v));
            }
            let named: std::collections::HashSet<&str> = page.iter().map(String::as_str).collect();
            let sections: Vec<crate::serve::Section> = s
                .layout
                .sections()
                .await?
                .sections
                .into_iter()
                .filter(|c| c.ids.iter().any(|id| named.contains(id.as_str())))
                .collect();
            v["sections"] = serde_json::to_value(sections).expect("sections serialise");
            Ok(Answer::Json(v))
        }
        "layout_unplaced" => {
            let layout = s.layout.load().await?;
            let nodes: Vec<Value> = graph
                .nodes
                .iter()
                .filter(|n| placement::is_unplaced(&layout, &n.id))
                .map(|n| {
                    let p = layout.positions.get(&n.id).filter(|p| p.is_valid());
                    json!({
                        "id": n.id,
                        "title": n.title,
                        "type": n.kind,
                        "parent": n.parent,
                        "x": p.map(|p| p.x),
                        "y": p.map(|p| p.y),
                    })
                })
                .collect();
            Ok(Answer::Json(json!({"unplaced": nodes})))
        }
        "graph_archive" => {
            let a: ArchiveArgs = args(raw)?;
            if !shape.contains(&a.id) {
                return Err(unknown(&[a.id]));
            }
            match s.archive(&a.id, true, a.dry_run, false).await? {
                crate::serve::Archive::Done(answer) => Ok(Answer::Json(json!({
                    "ids": answer.ids,
                    "open": answer.open,
                    "archived": !a.dry_run,
                }))),
                crate::serve::Archive::Unknown => Err(unknown(&[a.id])),
                crate::serve::Archive::Refused(e) => Err(Failure::Tool(format!("{e:#}"))),
            }
        }
        "graph_highlight" => {
            let a: HighlightArgs = args(raw)?;
            match &a.clear {
                Some(ClearHighlights::All(true)) => {
                    let gone = s.clear_highlights(crate::serve::Clear::Agent(agent));
                    return Ok(Answer::Json(json!({"cleared": gone})));
                }
                Some(ClearHighlights::Ids(ids)) => {
                    let gone = s.clear_highlights(crate::serve::Clear::AgentIds(agent, ids));
                    let missing: Vec<&String> =
                        ids.iter().filter(|id| !gone.contains(id)).collect();
                    let mut answer = json!({"cleared": gone});
                    if !missing.is_empty() {
                        answer["missing"] = json!(missing);
                    }
                    return Ok(Answer::Json(answer));
                }
                Some(ClearHighlights::All(false)) | None => {}
            }
            let known: HashSet<&str> = graph.nodes.iter().map(|n| n.id.as_str()).collect();
            let mut ids: Vec<String> = Vec::new();
            for id in a.ids {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
            let missing: Vec<String> = ids
                .iter()
                .filter(|id| !known.contains(id.as_str()))
                .cloned()
                .collect();
            if !missing.is_empty() {
                return Err(unknown(&missing));
            }
            if ids.len() > ATTENTION_IDS {
                return Err(Failure::Tool(format!(
                    "{} nodes; at most {ATTENTION_IDS}: a region instead",
                    ids.len()
                )));
            }
            let region = match a.region {
                Some(r) if [r.x0, r.y0, r.x1, r.y1].iter().all(|v| v.is_finite()) => Some(Region {
                    x0: r.x0.min(r.x1),
                    y0: r.y0.min(r.y1),
                    x1: r.x0.max(r.x1),
                    y1: r.y0.max(r.y1),
                }),
                Some(_) => {
                    return Err(Failure::Tool(
                        "region: x0, y0, x1 and y1 must be finite".into(),
                    ));
                }
                None => None,
            };
            if ids.is_empty() && region.is_none() {
                return Err(Failure::Tool(
                    "name what to highlight: ids, region or both; or clear".into(),
                ));
            }
            let layout = s.layout.load().await?;
            let unplaced: Vec<&String> = ids
                .iter()
                .filter(|id| !layout.positions.get(*id).is_some_and(|p| p.is_valid()))
                .collect();
            let b = match (region, placement::outline_bounds(&shape, &layout, &ids)) {
                (Some(r), Some(b)) => Region {
                    x0: r.x0.min(b.x0),
                    y0: r.y0.min(b.y0),
                    x1: r.x1.max(b.x1),
                    y1: r.y1.max(b.y1),
                },
                (r, b) => r.or(b).ok_or_else(|| {
                    Failure::Tool("none of these nodes is placed: name a region".into())
                })?,
            };
            let mut v = json!({"box": b, "ids": ids});
            if let Some(l) = a
                .label
                .map(|l| short(&l, LABEL_CHARS))
                .filter(|l| !l.is_empty())
            {
                v["label"] = json!(l);
            }
            if let Some(f) = a.from.map(|f| short(&f, 40)).filter(|f| !f.is_empty()) {
                v["from"] = json!(f);
            }
            let seconds = a.seconds.unwrap_or(30).clamp(5, 3600);
            let id = s.highlight(agent, v, seconds);
            let mut answer =
                json!({"id": id, "highlighted": ids.len(), "box": b, "seconds": seconds});
            if !unplaced.is_empty() {
                answer["unplaced"] = json!(unplaced);
            }
            Ok(Answer::Json(answer))
        }
        "layout_metrics" => {
            let (ids, region, _, layout) =
                selection(s, &shape, args(raw)?, placement::MAX_METRICS_NODES).await?;
            look(s, &shape, agent, name, region, &ids, &layout, false);
            Ok(Answer::Text(placement::metrics(&shape, &layout, &ids)))
        }
        "layout_render" => {
            let mut raw = raw;
            let size = match raw.as_object_mut().and_then(|o| o.remove("size")) {
                None => crate::render::DEFAULT_SIZE,
                Some(v) => v
                    .as_u64()
                    .filter(|n| {
                        (crate::render::MIN_SIZE as u64..=crate::render::MAX_SIZE as u64)
                            .contains(n)
                    })
                    .ok_or_else(|| {
                        Failure::Tool(format!(
                            "size: a whole number from {} to {}",
                            crate::render::MIN_SIZE,
                            crate::render::MAX_SIZE
                        ))
                    })? as u32,
            };
            let (ids, region, margin, layout) =
                selection(s, &shape, args(raw)?, placement::MAX_NODES).await?;
            let region = match region {
                Some(r) => r,
                None => {
                    let Some(b) = placement::outline_bounds(&shape, &layout, &ids) else {
                        return Err(Failure::Tool(
                            "none of these nodes is placed: nothing to render".into(),
                        ));
                    };
                    b.grow(margin.unwrap_or(RENDER_MARGIN))
                }
            };
            let c = placement::checks(&shape, &layout, &ids);
            let overlaps: Vec<(String, String)> = c
                .overlaps
                .iter()
                .map(|o| (o.a.clone(), o.b.clone()))
                .collect();
            let r = crate::render::Render {
                region,
                asked: &ids,
                size,
                overlaps: &overlaps,
            };
            let png = crate::render::png(&shape, &layout, &r)?;
            look(s, &shape, agent, name, Some(region), &ids, &layout, false);
            let caption = format!(
                "{} nodes asked, {} overlaps (ringed red), {} crossings. Lighter: placed nodes nearby that weren't asked. \
                 Boxes for tasks, features (heavier border) and epics (heaviest), diamonds for decisions; filled blue in progress, grey done. \
                 Solid arrow blocks (points at the blocker), grey line parent, dashed related.",
                ids.len(),
                c.overlaps.len(),
                c.crossings.len()
            );
            Ok(Answer::Image(png, caption))
        }
        "layout_place" => {
            let a: PlaceArgs = args(raw)?;
            if a.positions.is_empty() {
                return Err(Failure::Tool("positions: none given".into()));
            }
            let missing: Vec<String> = a
                .positions
                .keys()
                .filter(|id| !shape.contains(id))
                .cloned()
                .collect();
            if !missing.is_empty() {
                return Err(unknown(&missing));
            }
            if a.positions
                .values()
                .any(|p| !p.x.is_finite() || !p.y.is_finite())
            {
                return Err(Failure::Tool("x and y must be finite".into()));
            }
            may(
                &a.positions.keys().map(String::as_str).collect::<Vec<_>>(),
                &[],
            )?;
            let asked = LayoutChange::positions(
                a.positions
                    .iter()
                    .map(|(id, p)| {
                        (
                            id.clone(),
                            Some(Position {
                                x: p.x,
                                y: p.y,
                                pinned: true,
                                auto: false,
                            }),
                        )
                    })
                    .collect(),
            );
            let (layout, change, pushed) = s.patch_layout_pushing(&shape, &asked).await?;
            let ids: Vec<String> = a.positions.into_keys().collect();
            look(s, &shape, agent, name, None, &ids, &layout, true);
            let mut answer =
                json!({"placed": ids.len(), "checks": placement::checks(&shape, &layout, &ids)});
            unrouted(&mut answer, &change, &asked);
            if !pushed.is_empty() {
                answer["pushed"] = json!(pushed);
            }
            Ok(Answer::Json(answer))
        }
        "layout_move" => {
            let a: MoveArgs = args(raw)?;
            if !a.dx.is_finite() || !a.dy.is_finite() {
                return Err(Failure::Tool("dx and dy must be finite".into()));
            }
            let missing: Vec<String> = a
                .ids
                .iter()
                .filter(|id| !shape.contains(id))
                .cloned()
                .collect();
            if !missing.is_empty() {
                return Err(unknown(&missing));
            }
            let mut ids: Vec<String> = Vec::new();
            for id in &a.ids {
                let more = if a.subtree {
                    shape.subtree(id)
                } else {
                    vec![id.clone()]
                };
                for m in more {
                    if !ids.contains(&m) {
                        ids.push(m);
                    }
                }
            }
            may(&ids.iter().map(String::as_str).collect::<Vec<_>>(), &[])?;
            let before = s.layout.load().await?;
            let mut changes = BTreeMap::new();
            let mut skipped = Vec::new();
            for id in &ids {
                match before.positions.get(id).filter(|p| p.is_valid()) {
                    Some(p) => {
                        changes.insert(
                            id.clone(),
                            Some(Position {
                                x: p.x + a.dx,
                                y: p.y + a.dy,
                                pinned: true,
                                auto: false,
                            }),
                        );
                    }
                    None => skipped.push(id.clone()),
                }
            }
            // Read and write aren't one step: a place in between on the same nodes loses to this move, which is
            // what the agent that moved last asked for
            let asked = LayoutChange::positions(changes);
            let (layout, change, pushed) = s.patch_layout_pushing(&shape, &asked).await?;
            let moved: Vec<String> = asked.positions.keys().cloned().collect();
            // the frame covers where the nodes were and where they went
            look(
                s,
                &shape,
                agent,
                name,
                placement::outline_bounds(&shape, &before, &moved),
                &moved,
                &layout,
                true,
            );
            let mut answer = json!({"moved": moved.len(), "skipped": skipped, "checks": placement::checks(&shape, &layout, &moved)});
            unrouted(&mut answer, &change, &asked);
            if !pushed.is_empty() {
                answer["pushed"] = json!(pushed);
            }
            Ok(Answer::Json(answer))
        }
        "layout_arrange" => {
            let a: ArrangeArgs = args(raw)?;
            let place = a.place;
            let r = arrange_request(&shape, a)?;
            let layout = s.layout.load().await?;
            let arranged = arrange::arrange(&shape, &layout, &r).map_err(Failure::Tool)?;
            let ids: Vec<String> = arranged.positions.keys().cloned().collect();
            let asked = arrange::change(&layout, &arranged);
            // routes of edges to nodes outside the arrangement that it drops
            let outward = |c: &LayoutChange| -> Vec<String> {
                c.routes
                    .iter()
                    .filter(|(k, v)| {
                        v.is_none()
                            && k.split_once(' ').is_some_and(|(f, t)| {
                                shape.drawn_as_line(f, t)
                                    && (!arranged.positions.contains_key(f)
                                        || !arranged.positions.contains_key(t))
                            })
                    })
                    .map(|(k, _)| k.clone())
                    .collect()
            };
            let mut answer = serde_json::to_value(&arranged).expect("arrangement serialises");
            if place {
                may(&ids.iter().map(String::as_str).collect::<Vec<_>>(), &[])?;
                let (after, change, pushed) = s.patch_layout_pushing(&shape, &asked).await?;
                look(s, &shape, agent, name, None, &ids, &after, true);
                answer["placed"] = json!(ids.len());
                answer["checks"] = json!(placement::checks(&shape, &after, &ids));
                let mut gone = outward(&asked);
                gone.extend(change.unrouted(&asked));
                if !gone.is_empty() {
                    answer["unrouted"] = json!(gone);
                }
                if !pushed.is_empty() {
                    answer["pushed"] = json!(pushed);
                }
            } else {
                let preview = arrange::preview(&layout, &arranged);
                look(
                    s,
                    &shape,
                    agent,
                    name,
                    arranged.bounds,
                    &ids,
                    &layout,
                    false,
                );
                answer["checks"] = json!(placement::checks(&shape, &preview, &ids));
                let gone = outward(&asked);
                if !gone.is_empty() {
                    answer["unrouted"] = json!(gone);
                }
            }
            Ok(Answer::Json(answer))
        }
        "layout_route" => {
            let a: RouteArgs = args(raw)?;
            if a.routes.is_empty() {
                return Err(Failure::Tool("routes: none given".into()));
            }
            let edges: HashSet<String> = graph
                .edges
                .iter()
                .map(|e| route_key(&e.from, &e.to))
                .collect();
            let mut bad = Vec::new();
            for k in a.routes.keys() {
                if edges.contains(k) {
                    continue;
                }
                let hint = match k.split_once(' ') {
                    Some((f, t)) if edges.contains(&route_key(t, f)) => {
                        format!("{k} (the edge runs \"{t} {f}\": from the issue that waits)")
                    }
                    _ => k.clone(),
                };
                bad.push(hint);
            }
            if !bad.is_empty() {
                return Err(Failure::Tool(format!(
                    "no such edge: {}. Keys are \"<from> <to>\" as layout_read lists the edges",
                    bad.join(", ")
                )));
            }
            if a.routes.values().flatten().any(|w| !w.is_valid()) {
                return Err(Failure::Tool("x and y must be finite".into()));
            }
            if a.routes.values().any(|r| r.len() > MAX_WAYPOINTS) {
                return Err(Failure::Tool(format!(
                    "at most {MAX_WAYPOINTS} waypoints per edge"
                )));
            }
            let ends: Vec<(&str, &str)> =
                a.routes.keys().filter_map(|k| k.split_once(' ')).collect();
            may(&[], &ends)?;
            let asked = LayoutChange {
                routes: a
                    .routes
                    .iter()
                    .map(|(k, r)| (k.clone(), (!r.is_empty()).then(|| r.clone())))
                    .collect(),
                ..LayoutChange::default()
            };
            let (layout, _) = s.patch_layout(&asked).await?;
            let mut ends: Vec<String> = Vec::new();
            for k in a.routes.keys() {
                for id in k.split(' ') {
                    if !ends.iter().any(|e| e == id) {
                        ends.push(id.to_string());
                    }
                }
            }
            let waypoints: Vec<Position> = a
                .routes
                .values()
                .flatten()
                .map(|w| Position {
                    x: w.x,
                    y: w.y,
                    pinned: false,
                    auto: false,
                })
                .collect();
            look(
                s,
                &shape,
                agent,
                name,
                placement::bounds(&waypoints),
                &ends,
                &layout,
                true,
            );
            let routed = a.routes.values().filter(|r| !r.is_empty()).count();
            Ok(Answer::Json(json!({
                "routed": routed,
                "cleared": a.routes.len() - routed,
                "checks": placement::checks(&shape, &layout, &ends),
            })))
        }
        "graph_icon_set" => {
            let a: IconArgs = args(raw)?;
            if !shape.contains(&a.id) {
                return Err(unknown(&[a.id]));
            }
            if !shape.is_top(&a.id) {
                return Err(Failure::Tool(format!(
                    "{} has a parent: icons are for ideas, the issues at the top of a tree ({})",
                    a.id,
                    shape.top_of(&a.id)
                )));
            }
            may(&[a.id.as_str()], &[])?;
            let svg = match a.svg.as_deref().map(str::trim) {
                None | Some("") => None,
                Some(svg) => Some(check_svg(svg).map_err(Failure::Tool)?),
            };
            let color = match a.color.as_deref().map(str::trim) {
                None | Some("") => None,
                Some(c) => Some(check_color("color", c).map_err(Failure::Tool)?),
            };
            let accent = match a.accent.as_deref().map(str::trim) {
                None | Some("") => None,
                Some(c) => Some(check_color("accent", c).map_err(Failure::Tool)?),
            };
            let set = svg.is_some();
            if s.layout.store_icon(&a.id, svg, color, accent).await? {
                s.icons_changed(&a.id);
            }
            Ok(Answer::Json(if set {
                json!({"set": a.id})
            } else {
                json!({"cleared": a.id})
            }))
        }
        "layout_section_set" => {
            let a: SectionArgs = args(raw)?;
            let id = a.id.trim().to_string();
            let label = a.label.trim().to_string();
            let scheme = a.scheme.trim().to_string();
            if id.is_empty() || label.is_empty() || scheme.is_empty() {
                return Err(Failure::Tool(
                    "id, label and scheme: each needs some text".into(),
                ));
            }
            if a.ids.is_empty() {
                return Err(Failure::Tool("ids: none given".into()));
            }
            let missing: Vec<String> = a
                .ids
                .iter()
                .filter(|id| !shape.contains(id))
                .cloned()
                .collect();
            if !missing.is_empty() {
                return Err(unknown(&missing));
            }
            let mut ids: Vec<String> = Vec::new();
            for n in a.ids {
                if !ids.contains(&n) {
                    ids.push(n);
                }
            }
            may(&ids.iter().map(String::as_str).collect::<Vec<_>>(), &[])?;
            let section = crate::serve::Section {
                id: id.clone(),
                label,
                scheme,
                ids,
            };
            let mut changed = false;
            let sections = s
                .layout
                .update_sections(|all| {
                    match all.sections.iter_mut().find(|c| c.id == id) {
                        Some(c) if *c == section => return false,
                        Some(c) => *c = section,
                        None => all.sections.push(section),
                    }
                    changed = true;
                    true
                })
                .await?;
            if changed {
                s.sections_changed(&sections);
            }
            Ok(Answer::Json(
                json!({"set": id, "sections": section_summary(&sections)}),
            ))
        }
        "layout_section_clear" => {
            let a: ClearArgs = args(raw)?;
            if a.ids.is_empty() {
                return Err(Failure::Tool("ids: none given".into()));
            }
            let mut cleared = Vec::new();
            let sections = s
                .layout
                .update_sections(|all| {
                    all.sections.retain(|c| {
                        let drop = a.ids.contains(&c.id);
                        if drop {
                            cleared.push(c.id.clone());
                        }
                        !drop
                    });
                    !cleared.is_empty()
                })
                .await?;
            let missing: Vec<&String> = a.ids.iter().filter(|id| !cleared.contains(id)).collect();
            if !cleared.is_empty() {
                s.sections_changed(&sections);
            }
            Ok(Answer::Json(
                json!({"cleared": cleared, "missing": missing, "sections": section_summary(&sections)}),
            ))
        }
        _ => unreachable!("tool names are matched by the caller"),
    }
}
