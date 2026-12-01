//! The geometry behind the layout's MCP server (docs/contracts.md, section 6): what is around a node, and the checks
//! a placing agent reads back (nodes too close together, edges that cross). Pure functions over a graph and a layout.
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

use serde::Serialize;

use crate::serve::{Layout, Position, Waypoint, route_key};
use crate::tracker::Graph;

/// Space to keep between the outlines of two nodes, in layout units
pub const CLEARANCE: f64 = 20.0;
/// The same for a decision and the node it governs, which it sits right next to
pub const SATELLITE_CLEARANCE: f64 = 8.0;
/// How far around the asked nodes `read` reports other placed nodes, unless asked otherwise
pub const NEARBY_MARGIN: f64 = 150.0;
/// The most nodes one `layout_arrange` or `layout_render` call takes; past that the agent narrows the question
pub const MAX_NODES: usize = 400;
/// The same for `metrics`, whose answer stays a few lines however many nodes it covers
pub const MAX_METRICS_NODES: usize = 5000;

/// What the reader knows about the graph's shape: who is whose parent, who has children
pub struct Shape<'a> {
    graph: &'a Graph,
    index: HashMap<&'a str, usize>,
    has_children: HashSet<&'a str>,
    /// Every edge's other end, per node, both directions
    adjacent: HashMap<&'a str, Vec<&'a str>>,
    /// The project roots whose idea is collapsed (aim-fal.55): the root and every node below it closed
    collapsed: HashSet<&'a str>,
}

impl<'a> Shape<'a> {
    pub fn new(graph: &'a Graph) -> Self {
        let index = graph
            .nodes
            .iter()
            .enumerate()
            .map(|(i, n)| (n.id.as_str(), i))
            .collect::<HashMap<_, _>>();
        let has_children = graph
            .nodes
            .iter()
            .filter_map(|n| n.parent.as_deref())
            .collect();
        let mut adjacent: HashMap<&str, Vec<&str>> = HashMap::new();
        for e in &graph.edges {
            if index.contains_key(e.from.as_str()) && index.contains_key(e.to.as_str()) {
                adjacent.entry(&e.from).or_default().push(&e.to);
                adjacent.entry(&e.to).or_default().push(&e.from);
            }
        }
        // parent without an edge of its own (the graph JSON mirrors it, but don't rely on that)
        for n in &graph.nodes {
            if let Some(p) = n.parent.as_deref().filter(|p| index.contains_key(p)) {
                let l = adjacent.entry(&n.id).or_default();
                if !l.contains(&p) {
                    l.push(p);
                    adjacent.entry(p).or_default().push(&n.id);
                }
            }
        }
        let mut shape = Self {
            graph,
            index,
            has_children,
            adjacent,
            collapsed: HashSet::new(),
        };
        let collapsed = graph
            .nodes
            .iter()
            .map(|n| n.id.as_str())
            .filter(|id| shape.is_base(id))
            .filter(|id| {
                shape
                    .subtree(id)
                    .iter()
                    .all(|m| shape.node(m).is_some_and(|n| n.status == "closed"))
            })
            .collect();
        shape.collapsed = collapsed;
        shape
    }

    /// Whether a project root's idea is collapsed into one node (aim-fal.55, Anders, 2026-11-29): it collapses on its
    /// own once everything in it is closed, the root included, and a new open issue in it expands it again. The view
    /// draws it as one node in its base colour with its icon, at [`crate::bases::collapsed_node`]; the nodes on it keep
    /// their stored positions, so it expands to exactly where they were.
    pub fn is_collapsed(&self, id: &str) -> bool {
        self.collapsed.contains(id)
    }

    /// The collapsed idea a node is drawn folded into: the top of its tree when that is collapsed and isn't the node
    pub fn folded_into(&self, id: &str) -> Option<&'a str> {
        let top = self.top_of(id);
        (top != id && self.collapsed.contains(top)).then_some(top)
    }

    pub fn contains(&self, id: &str) -> bool {
        self.index.contains_key(id)
    }

    /// Every node's ID, in graph order
    pub fn ids(&self) -> impl Iterator<Item = &'a str> + '_ {
        self.graph.nodes.iter().map(|n| n.id.as_str())
    }

    pub fn edges(&self) -> &'a [crate::tracker::Edge] {
        &self.graph.edges
    }

    /// A node's type and status; empty for an unknown ID
    pub fn kind_status(&self, id: &str) -> (&'a str, &'a str) {
        self.node(id)
            .map(|n| (n.kind.as_str(), n.status.as_str()))
            .unwrap_or(("", ""))
    }

    fn node(&self, id: &str) -> Option<&'a crate::tracker::Node> {
        self.index.get(id).map(|&i| &self.graph.nodes[i])
    }

    /// A node's title; empty for an unknown ID
    pub fn title(&self, id: &str) -> &'a str {
        self.node(id).map(|n| n.title.as_str()).unwrap_or("")
    }

    /// A node's parent, when it has one in the graph
    pub fn parent(&self, id: &str) -> Option<&'a str> {
        self.node(id)
            .and_then(|n| n.parent.as_deref())
            .filter(|p| self.contains(p))
    }

    /// A node's labels; empty for an unknown ID
    pub fn labels(&self, id: &str) -> &'a [String] {
        self.node(id).map(|n| n.labels.as_slice()).unwrap_or(&[])
    }

    /// Whether a node is at the top of its tree: no parent, or one that isn't in the graph
    pub fn is_top(&self, id: &str) -> bool {
        self.node(id)
            .is_some_and(|n| n.parent.as_deref().is_none_or(|p| !self.contains(p)))
    }

    /// Whether a node is the root of a project (aim-fal.46): at the top of a tree that has children. The view draws
    /// it as the base under its descendants, not as a box; its parent links aren't drawn.
    pub fn is_base(&self, id: &str) -> bool {
        self.has_children.contains(id) && self.is_top(id)
    }

    /// The top of a node's tree, following `parent` while it is in the graph
    pub fn top_of(&self, id: &str) -> &'a str {
        let mut cur = match self.node(id) {
            Some(n) => n.id.as_str(),
            None => return "",
        };
        let mut seen = HashSet::new();
        while let Some(p) = self.node(cur).and_then(|n| n.parent.as_deref()) {
            let Some(pn) = self.node(p) else { break };
            if !seen.insert(cur) {
                break;
            }
            cur = pn.id.as_str();
        }
        cur
    }

    /// Whether the view draws this edge as a line: not a parent link to a project root, and no edge whose end is a
    /// project root's box that isn't drawn (aim-fal.46)
    pub fn drawn_as_line(&self, from: &str, to: &str) -> bool {
        !self.is_base(from) && !self.is_base(to)
    }

    /// The full width and height of a node's outline as the view draws it, in layout units (aim-fal.25). A task,
    /// feature or epic is a box: its width by type, 10 more at the top of a tree with children, its height what the
    /// title needs on up to three lines (crate::boxes, web/src/boxes.ts), a tenth smaller when done. A decision is
    /// a diamond, taken as the square round it: 11.25 without children of its own; with children, 2.5 times the
    /// radius the view gives it (8, 5 more at the top of a tree, three quarters of that when closed).
    pub fn size(&self, id: &str) -> (f64, f64) {
        let Some(n) = self.node(id) else {
            return (
                crate::boxes::WIDTH_TASK,
                2.0 * crate::boxes::PAD_Y + crate::boxes::LINE,
            );
        };
        if self.collapsed.contains(id) {
            return crate::boxes::collapsed_size(&n.title);
        }
        let sun = n.parent.is_none() && self.has_children.contains(id);
        let done = n.status == "closed";
        if n.kind == "decision" {
            if !self.has_children.contains(id) {
                return (11.25, 11.25);
            }
            let r = (8.0 + if sun { 5.0 } else { 0.0 }) * if done { 0.75 } else { 1.0 };
            return (2.5 * r, 2.5 * r);
        }
        crate::boxes::size(&n.kind, &n.title, sun, done)
    }

    /// Half the width and half the height of a node's outline
    pub fn half(&self, id: &str) -> (f64, f64) {
        let (w, h) = self.size(id);
        (w / 2.0, h / 2.0)
    }

    fn is_satellite(&self, id: &str) -> bool {
        self.node(id)
            .is_some_and(|n| n.kind == "decision" && !self.has_children.contains(id))
    }

    /// Whether two nodes share an edge or a parent link
    fn linked(&self, a: &str, b: &str) -> bool {
        self.adjacent.get(a).is_some_and(|l| l.contains(&b))
    }

    /// `id` and its descendants through `parent`
    pub fn subtree(&self, id: &str) -> Vec<String> {
        let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
        for n in &self.graph.nodes {
            if let Some(p) = n.parent.as_deref() {
                children.entry(p).or_default().push(&n.id);
            }
        }
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut stack = vec![id];
        while let Some(n) = stack.pop() {
            if !seen.insert(n) {
                continue;
            }
            out.push(n.to_string());
            stack.extend(children.get(n).into_iter().flatten().copied());
        }
        out
    }

    /// The nodes within `depth` edges of `id` (any edge type, parent links included)
    pub fn around(&self, id: &str, depth: usize) -> Vec<String> {
        let mut seen = HashSet::from([id]);
        let mut out = vec![id.to_string()];
        let mut queue = VecDeque::from([(id, 0)]);
        while let Some((n, d)) = queue.pop_front() {
            if d == depth {
                continue;
            }
            for &m in self.adjacent.get(n).into_iter().flatten() {
                if seen.insert(m) {
                    out.push(m.to_string());
                    queue.push_back((m, d + 1));
                }
            }
        }
        out
    }
}

/// A rectangle in layout units
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Region {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
}

impl Region {
    fn contains(&self, p: &Position) -> bool {
        p.x >= self.x0 && p.x <= self.x1 && p.y >= self.y0 && p.y <= self.y1
    }

    pub fn grow(self, by: f64) -> Self {
        Self {
            x0: self.x0 - by,
            y0: self.y0 - by,
            x1: self.x1 + by,
            y1: self.y1 + by,
        }
    }

    fn bounds<'p>(points: impl IntoIterator<Item = &'p Position>) -> Option<Self> {
        points.into_iter().fold(None, |r, p| {
            Some(match r {
                None => Self {
                    x0: p.x,
                    y0: p.y,
                    x1: p.x,
                    y1: p.y,
                },
                Some(r) => Self {
                    x0: r.x0.min(p.x),
                    y0: r.y0.min(p.y),
                    x1: r.x1.max(p.x),
                    y1: r.y1.max(p.y),
                },
            })
        })
    }
}

/// The bounds of some positions
pub fn bounds(points: &[Position]) -> Option<Region> {
    Region::bounds(points)
}

/// The bounds of the outlines of those of `ids` that are placed: what a frame round them has to hold (aim-fal.25)
pub fn outline_bounds(shape: &Shape, layout: &Layout, ids: &[String]) -> Option<Region> {
    ids.iter()
        .filter_map(|id| {
            let p = layout.positions.get(id).filter(|p| p.is_valid())?;
            let (hw, hh) = shape.half(id);
            Some(Region {
                x0: p.x - hw,
                y0: p.y - hh,
                x1: p.x + hw,
                y1: p.y + hh,
            })
        })
        .reduce(|a, b| Region {
            x0: a.x0.min(b.x0),
            y0: a.y0.min(b.y0),
            x1: a.x1.max(b.x1),
            y1: a.y1.max(b.y1),
        })
}

/// One node as `read` reports it
#[derive(Debug, Serialize)]
pub struct NodeReport {
    pub id: String,
    pub title: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    /// Absent: the node has no stored position
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y: Option<f64>,
    /// Someone placed it (dragged in the view, or placed through MCP), as opposed to a position nobody chose
    pub pinned: bool,
    /// The outline the view draws, centred on `x`, `y` ([`Shape::size`])
    pub width: f64,
    pub height: f64,
    /// The root of a project (aim-fal.46): drawn as the base under its descendants, not as a box
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub base: bool,
    /// A project root whose idea is collapsed (aim-fal.55): everything in it is closed, the view draws it as one node
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub collapsed: bool,
    /// The collapsed idea this node is folded into (aim-fal.55): the view doesn't draw it until the idea is opened;
    /// its position stays as stored
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folded_into: Option<String>,
}

/// A placed node near the asked ones: what a placement could collide with
#[derive(Debug, Serialize)]
pub struct NearbyReport {
    pub id: String,
    pub title: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Serialize)]
pub struct EdgeReport {
    pub from: String,
    pub to: String,
    #[serde(rename = "type")]
    pub kind: String,
    /// The route's bend points, from `from` (aim-fal.23); absent when the edge is drawn straight
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waypoints: Option<Vec<Waypoint>>,
}

/// The line an edge is drawn along: from `from` through its route's waypoints to `to`. A straight edge runs between
/// the centres. A routed one ends on the side of a box its end segment comes in square to (aim-fal.25): where the
/// waypoint next to an end lies level with the box (beside it, within its height), the edge meets the left or right
/// side at the waypoint's height; where it lies above or below the box within its width, the top or bottom side at
/// the waypoint's x; otherwise it runs to the centre, and the view cuts it at the outline. Mirrors `attach` in
/// web/src/route.ts. None when an end has no position.
pub fn edge_path(shape: &Shape, layout: &Layout, from: &str, to: &str) -> Option<Vec<Position>> {
    let pos = |id: &str| layout.positions.get(id).filter(|p| p.is_valid()).copied();
    let (a, b) = (pos(from)?, pos(to)?);
    let mut out = vec![a];
    if let Some(via) = layout.routes.get(&route_key(from, to)) {
        out.extend(via.iter().filter(|w| w.is_valid()).map(|w| Position {
            x: w.x,
            y: w.y,
            pinned: false,
            auto: false,
        }));
    }
    out.push(b);
    let n = out.len();
    if n > 2 {
        out[0] = attach(out[0], shape.half(from), out[1]);
        out[n - 1] = attach(out[n - 1], shape.half(to), out[n - 2]);
    }
    Some(out)
}

/// Where an edge from waypoint `w` meets the box of half extents `h` round `c` (see [`edge_path`])
pub fn attach(c: Position, h: (f64, f64), w: Position) -> Position {
    let (dx, dy) = (w.x - c.x, w.y - c.y);
    let at = |x: f64, y: f64| Position { x, y, ..c };
    if dy.abs() <= h.1 && dx.abs() > h.0 {
        at(c.x + h.0.copysign(dx), w.y)
    } else if dx.abs() <= h.0 && dy.abs() > h.1 {
        at(w.x, c.y + h.1.copysign(dy))
    } else {
        c
    }
}

/// The length of a path
pub fn path_length(path: &[Position]) -> f64 {
    path.windows(2)
        .map(|w| (w[1].x - w[0].x).hypot(w[1].y - w[0].y))
        .sum()
}

/// Whether two paths cross: any of their segments cross properly
fn paths_cross(a: &[Position], b: &[Position]) -> bool {
    a.windows(2)
        .any(|s| b.windows(2).any(|t| cross(s[0], s[1], t[0], t[1])))
}

/// The answer of `read`
#[derive(Debug, Serialize)]
pub struct Report {
    /// The asked nodes, in full
    pub nodes: Vec<NodeReport>,
    /// The edges with an end among the asked nodes
    pub edges: Vec<EdgeReport>,
    /// The far ends of those edges that aren't among the asked nodes, where they are placed
    pub outside: Vec<NearbyReport>,
    /// Other placed nodes in the asked nodes' bounds, grown by the margin
    pub nearby: Vec<NearbyReport>,
    /// The bounds of the asked nodes that are placed
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Region>,
    pub checks: Checks,
}

/// Problems a placement leaves, for the agent to read back
#[derive(Debug, Default, Serialize)]
pub struct Checks {
    /// Pairs of nodes whose outlines are less than the clearance apart
    pub overlaps: Vec<Overlap>,
    /// Pairs of edges whose straight lines cross
    pub crossings: Vec<Crossing>,
    /// Asked nodes without a stored position
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unplaced: Vec<String>,
    /// Asked nodes on or too close to the base of another project (aim-fal.46)
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub bases: Vec<OnBase>,
}

/// A node too close to a base it isn't on
#[derive(Debug, Serialize)]
pub struct OnBase {
    pub id: String,
    /// The root of the project whose base it is
    pub base: String,
    /// The space between the node's outline and the base's edge; 0 where it is on the base
    pub gap: f64,
    pub needed: f64,
}

#[derive(Debug, Serialize)]
pub struct Overlap {
    pub a: String,
    pub b: String,
    /// The space between their outlines ([`gap`]); negative where they overlap
    pub gap: f64,
    /// The least space the pair needs
    pub needed: f64,
}

/// The space between two outlines, boxes of half extents `ha` and `hb` centred on `pa` and `pb`: along the axis they
/// are apart on, or corner to corner when apart on both; negative (the deeper overlap of the two axes) when the boxes
/// overlap
pub fn gap(pa: Position, ha: (f64, f64), pb: Position, hb: (f64, f64)) -> f64 {
    let gx = (pa.x - pb.x).abs() - ha.0 - hb.0;
    let gy = (pa.y - pb.y).abs() - ha.1 - hb.1;
    if gx > 0.0 && gy > 0.0 {
        gx.hypot(gy)
    } else {
        gx.max(gy)
    }
}

#[derive(Debug, Serialize)]
pub struct Crossing {
    pub a: [String; 2],
    pub b: [String; 2],
}

/// What `read` reports on: the union of the parts given
#[derive(Debug, Default)]
pub struct Query {
    pub ids: Vec<String>,
    pub around: Option<(String, usize)>,
    /// A node and its descendants (through `parent`): the idea scope
    pub subtree: Option<String>,
    /// Every node: the everything scope
    pub all: bool,
    /// The part of the graph that belongs to a repository (`owner/name`), as `GET /api/graph?repo=` has it
    pub repo: Option<String>,
    pub region: Option<Region>,
    pub margin: Option<f64>,
}

/// The nodes a query names, in a stable order, or the IDs it names that aren't in the graph
pub fn select(shape: &Shape, layout: &Layout, q: &Query) -> Result<Vec<String>, Vec<String>> {
    let mut unknown: Vec<String> = q
        .ids
        .iter()
        .chain(q.around.as_ref().map(|(id, _)| id))
        .chain(q.subtree.as_ref())
        .filter(|id| !shape.contains(id))
        .cloned()
        .collect();
    unknown.dedup();
    if !unknown.is_empty() {
        return Err(unknown);
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |id: String, out: &mut Vec<String>| {
        if seen.insert(id.clone()) {
            out.push(id);
        }
    };
    for id in &q.ids {
        add(id.clone(), &mut out);
    }
    if let Some((id, depth)) = &q.around {
        for id in shape.around(id, *depth) {
            add(id, &mut out);
        }
    }
    if q.all {
        for id in shape.ids() {
            add(id.to_string(), &mut out);
        }
    }
    if let Some(id) = &q.subtree {
        for id in shape.subtree(id) {
            add(id, &mut out);
        }
    }
    if let Some(repo) = &q.repo {
        for n in shape.graph.for_repo(repo).nodes {
            add(n.id, &mut out);
        }
    }
    if let Some(r) = &q.region {
        for n in &shape.graph.nodes {
            if layout.positions.get(&n.id).is_some_and(|p| r.contains(p)) {
                add(n.id.clone(), &mut out);
            }
        }
    }
    Ok(out)
}

/// The report on `ids` (from [`select`])
pub fn read(shape: &Shape, layout: &Layout, ids: &[String], margin: Option<f64>) -> Report {
    read_page(shape, layout, ids, margin, 0, usize::MAX)
}

/// One page of the report on `ids` (aim-fal.69): the nodes `ids[offset..offset + limit]` in full, and every edge
/// and check item of the whole report whose first node in `ids` is on the page, so the pages together hold each of
/// them once. `outside` lists the far ends (outside `ids`) of the page's edges; `bounds` are those of all of `ids`;
/// `nearby` comes on the first page only.
pub fn read_page(
    shape: &Shape,
    layout: &Layout,
    ids: &[String],
    margin: Option<f64>,
    offset: usize,
    limit: usize,
) -> Report {
    let index: HashMap<&str, usize> = ids
        .iter()
        .enumerate()
        .rev()
        .map(|(i, id)| (id.as_str(), i))
        .collect();
    let start = offset.min(ids.len());
    let end = start.saturating_add(limit).min(ids.len());
    let mine = |of: &[&str]| {
        of.iter()
            .filter_map(|id| index.get(id))
            .min()
            .is_some_and(|i| (start..end).contains(i))
    };
    let pos = |id: &str| layout.positions.get(id).filter(|p| p.is_valid());
    let nodes: Vec<NodeReport> = ids[start..end]
        .iter()
        .filter_map(|id| shape.node(id))
        .map(|n| {
            let p = pos(&n.id);
            NodeReport {
                id: n.id.clone(),
                title: n.title.clone(),
                kind: n.kind.clone(),
                status: n.status.clone(),
                parent: n.parent.clone(),
                x: p.map(|p| p.x),
                y: p.map(|p| p.y),
                pinned: p.is_some_and(|p| p.pinned),
                width: shape.size(&n.id).0,
                height: shape.size(&n.id).1,
                base: shape.is_base(&n.id),
                collapsed: shape.is_collapsed(&n.id),
                folded_into: shape.folded_into(&n.id).map(str::to_string),
            }
        })
        .collect();
    let mut edges = Vec::new();
    let mut far = BTreeSet::new();
    let mut far_all = HashSet::new();
    for e in &shape.graph.edges {
        let (f, t) = (
            index.contains_key(e.from.as_str()),
            index.contains_key(e.to.as_str()),
        );
        if !(f || t) || !shape.contains(&e.from) || !shape.contains(&e.to) {
            continue;
        }
        // Far ends of the whole selection's edges: `outside` on their edge's page, never under `nearby`
        if !f {
            far_all.insert(e.from.as_str());
        }
        if !t {
            far_all.insert(e.to.as_str());
        }
        if !mine(&[&e.from, &e.to]) {
            continue;
        }
        edges.push(EdgeReport {
            from: e.from.clone(),
            to: e.to.clone(),
            kind: e.kind.clone(),
            waypoints: layout.routes.get(&route_key(&e.from, &e.to)).cloned(),
        });
        if !f {
            far.insert(e.from.as_str());
        }
        if !t {
            far.insert(e.to.as_str());
        }
    }
    let brief = |id: &str| {
        pos(id).map(|p| {
            let (width, height) = shape.size(id);
            NearbyReport {
                id: id.to_string(),
                title: shape.node(id).map(|n| n.title.clone()).unwrap_or_default(),
                x: p.x,
                y: p.y,
                width,
                height,
            }
        })
    };
    let outside: Vec<NearbyReport> = far.iter().filter_map(|id| brief(id)).collect();
    let bounds = Region::bounds(ids.iter().filter_map(|id| pos(id)));
    let nearby = match bounds {
        Some(b) if start == 0 => {
            let area = b.grow(margin.unwrap_or(NEARBY_MARGIN));
            shape
                .graph
                .nodes
                .iter()
                .filter(|n| !index.contains_key(n.id.as_str()))
                .filter(|n| pos(&n.id).is_some_and(|p| area.contains(p)))
                .filter(|n| !far_all.contains(n.id.as_str()))
                .filter_map(|n| brief(&n.id))
                .collect()
        }
        _ => Vec::new(),
    };
    let mut checks = checks(shape, layout, ids);
    if start > 0 || end < ids.len() {
        checks.overlaps.retain(|o| mine(&[&o.a, &o.b]));
        checks
            .crossings
            .retain(|c| mine(&[&c.a[0], &c.a[1], &c.b[0], &c.b[1]]));
        checks.unplaced.retain(|id| mine(&[id]));
        checks.bases.retain(|b| mine(&[&b.id]));
    }
    Report {
        nodes,
        edges,
        outside,
        nearby,
        bounds,
        checks,
    }
}

/// The overlaps and crossings that involve `ids`: each of them against every placed node, each edge at one of them
/// against every edge whose ends are placed. Edges are taken as the view draws them: straight lines between centres,
/// or through their route's waypoints (aim-fal.23). Only the edges the view always draws count: parent-child and blocks. The rest (related and
/// the like) show only for a selected or hovered node (aim-fal.22).
pub fn checks(shape: &Shape, layout: &Layout, ids: &[String]) -> Checks {
    let pos = |id: &str| layout.positions.get(id).filter(|p| p.is_valid()).copied();
    let focus: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
    let mut out = Checks {
        unplaced: ids.iter().filter(|id| pos(id).is_none()).cloned().collect(),
        ..Checks::default()
    };

    // Overlaps: on a grid, so each asked node looks at its neighbourhood only. A cell is wider than two of the widest
    // boxes and the clearance, so the neighbouring cells hold every node that can come too close.
    const CELL: f64 = 150.0;
    let cell = |p: &Position| ((p.x / CELL).floor() as i64, (p.y / CELL).floor() as i64);
    let mut grid: HashMap<(i64, i64), Vec<(&str, Position)>> = HashMap::new();
    for n in &shape.graph.nodes {
        if let Some(p) = pos(&n.id) {
            grid.entry(cell(&p)).or_default().push((&n.id, p));
        }
    }
    let mut seen_pairs = HashSet::new();
    for &a in &focus {
        if shape.is_base(a) {
            continue;
        }
        let Some(pa) = pos(a) else { continue };
        let ha = shape.half(a);
        let (cx, cy) = cell(&pa);
        for dx in -1..=1 {
            for dy in -1..=1 {
                for &(b, pb) in grid.get(&(cx + dx, cy + dy)).into_iter().flatten() {
                    if a == b || shape.is_base(b) {
                        continue;
                    }
                    let pair = if a < b { (a, b) } else { (b, a) };
                    if !seen_pairs.insert(pair) {
                        continue;
                    }
                    let gap =
                        if (shape.is_satellite(a) || shape.is_satellite(b)) && shape.linked(a, b) {
                            SATELLITE_CLEARANCE
                        } else {
                            CLEARANCE
                        };
                    let apart = self::gap(pa, ha, pb, shape.half(b));
                    if apart < gap {
                        out.overlaps.push(Overlap {
                            a: pair.0.to_string(),
                            b: pair.1.to_string(),
                            gap: round(apart),
                            needed: gap,
                        });
                    }
                }
            }
        }
    }

    // Nodes on other projects' bases: each project near an asked node, by the bounds of its nodes first
    let projects = crate::bases::projects(shape);
    for (root, members) in &projects {
        let rects = crate::bases::member_rects(shape, layout, root, members);
        let Some(reach) = rects
            .iter()
            .map(|r| Region {
                x0: r.cx - r.hw,
                y0: r.cy - r.hh,
                x1: r.cx + r.hw,
                y1: r.cy + r.hh,
            })
            .reduce(|a, b| Region {
                x0: a.x0.min(b.x0),
                y0: a.y0.min(b.y0),
                x1: a.x1.max(b.x1),
                y1: a.y1.max(b.y1),
            })
            .map(|r| r.grow(crate::bases::MARGIN + crate::bases::GAP + 4.0))
        else {
            continue;
        };
        let mut ring = None;
        for &a in &focus {
            if shape.is_base(a) || shape.top_of(a) == root.as_str() {
                continue;
            }
            let Some(pa) = pos(a) else { continue };
            let (hw, hh) = shape.half(a);
            if pa.x + hw < reach.x0
                || pa.x - hw > reach.x1
                || pa.y + hh < reach.y0
                || pa.y - hh > reach.y1
            {
                continue;
            }
            let ring = ring.get_or_insert_with(|| crate::bases::outline(&rects));
            use crate::bases::Pt;
            let me = [
                Pt {
                    x: pa.x - hw,
                    y: pa.y - hh,
                },
                Pt {
                    x: pa.x + hw,
                    y: pa.y - hh,
                },
                Pt {
                    x: pa.x + hw,
                    y: pa.y + hh,
                },
                Pt {
                    x: pa.x - hw,
                    y: pa.y + hh,
                },
            ];
            let d = crate::bases::distance(&me, &ring.coarse);
            if d < crate::bases::GAP {
                out.bases.push(OnBase {
                    id: a.to_string(),
                    base: root.clone(),
                    gap: round(d),
                    needed: crate::bases::GAP,
                });
            }
        }
    }

    out.crossings = crossing_list(shape, layout, &focus);
    out
}

/// The crossings of the edges at `focus` with every placed edge: each placed edge once, undirected, parent links
/// included once. Edges that share a node are compared too: two straight lines from one node never cross properly,
/// routed ones can.
pub fn crossing_list(shape: &Shape, layout: &Layout, focus: &BTreeSet<&str>) -> Vec<Crossing> {
    let mut out = Vec::new();
    let mut segments: BTreeMap<(&str, &str), Vec<Position>> = BTreeMap::new();
    for e in shape
        .graph
        .edges
        .iter()
        .filter(|e| drawn_always(&e.kind) && shape.drawn_as_line(&e.from, &e.to))
    {
        let Some(path) = edge_path(shape, layout, &e.from, &e.to) else {
            continue;
        };
        let key = if e.from < e.to {
            (e.from.as_str(), e.to.as_str())
        } else {
            (e.to.as_str(), e.from.as_str())
        };
        // a route stored on either of two edges between the same pair stands for the pair
        match segments.get(&key) {
            Some(p) if p.len() > path.len() => {}
            _ => {
                segments.insert(key, path);
            }
        }
    }
    let mine: Vec<_> = segments
        .iter()
        .filter(|(k, _)| focus.contains(k.0) || focus.contains(k.1))
        .collect();
    let mut seen_crossings = HashSet::new();
    for (ka, sa) in &mine {
        for (kb, sb) in &segments {
            if *ka == kb {
                continue;
            }
            let pair = if *ka < kb { (**ka, *kb) } else { (*kb, **ka) };
            if seen_crossings.contains(&pair) || !paths_cross(sa, sb) {
                continue;
            }
            seen_crossings.insert(pair);
            out.push(Crossing {
                a: [pair.0.0.to_string(), pair.0.1.to_string()],
                b: [pair.1.0.to_string(), pair.1.1.to_string()],
            });
        }
    }
    out
}

/// The stored routes a layout write leaves running through something they didn't run through before it (aim-fal.84):
/// in `after` the route's path crosses the box of a node other than its ends, or enters the base of a project neither
/// end is on (for a collapsed idea, its node), and in `before` it did neither. Routes `skip` names (the write sets
/// them) and routes not stored in `before` aren't asked about. A route that already ran through something keeps
/// running there: the write didn't make it stale.
pub fn stale_routes(
    shape: &Shape,
    before: &Layout,
    after: &Layout,
    skip: &BTreeMap<String, Option<Vec<Waypoint>>>,
) -> Vec<String> {
    let projects = crate::bases::projects(shape);
    let mut was = Obstacles::new(shape, before, &projects);
    let mut now = Obstacles::new(shape, after, &projects);
    after
        .routes
        .keys()
        .filter(|k| !skip.contains_key(*k) && before.routes.contains_key(*k))
        .filter(|k| {
            k.split_once(' ')
                .is_some_and(|(f, t)| now.blocks(f, t) && !was.blocks(f, t))
        })
        .cloned()
        .collect()
}

/// What an edge's route may not run through in one layout (see [`stale_routes`]): the placed node boxes the view
/// draws, and the bases, worked out as they are asked for
struct Obstacles<'s, 'g, 'l> {
    shape: &'s Shape<'g>,
    layout: &'l Layout,
    boxes: Vec<(&'g str, Region)>,
    projects: &'s [(String, Vec<String>)],
    bases: Vec<Option<Option<BaseShape>>>,
}

enum BaseShape {
    Node(Region),
    Outline(Region, std::sync::Arc<crate::bases::Outline>),
}

impl<'s, 'g, 'l> Obstacles<'s, 'g, 'l> {
    fn new(
        shape: &'s Shape<'g>,
        layout: &'l Layout,
        projects: &'s [(String, Vec<String>)],
    ) -> Self {
        let boxes = shape
            .ids()
            .filter(|id| !shape.is_base(id) && shape.folded_into(id).is_none())
            .filter_map(|id| {
                let p = layout.positions.get(id).filter(|p| p.is_valid())?;
                let (hw, hh) = shape.half(id);
                Some((
                    id,
                    Region {
                        x0: p.x - hw,
                        y0: p.y - hh,
                        x1: p.x + hw,
                        y1: p.y + hh,
                    },
                ))
            })
            .collect();
        Self {
            shape,
            layout,
            boxes,
            projects,
            bases: (0..projects.len()).map(|_| None).collect(),
        }
    }

    /// Whether the route of `from`-`to` runs through an obstacle. False for an edge the view doesn't draw or draws
    /// without its route, and for one without a route or an end without a position.
    fn blocks(&mut self, from: &str, to: &str) -> bool {
        let shape = self.shape;
        if !shape.contains(from)
            || !shape.contains(to)
            || !shape.drawn_as_line(from, to)
            || shape.folded_into(from).is_some()
            || shape.folded_into(to).is_some()
            || !self.layout.routes.contains_key(&route_key(from, to))
        {
            return false;
        }
        let Some(path) = edge_path(shape, self.layout, from, to) else {
            return false;
        };
        let Some(reach) = Region::bounds(&path) else {
            return false;
        };
        let hits = |r: &Region| {
            overlap(&reach, r)
                && path
                    .windows(2)
                    .any(|s| segment_hits(s[0], s[1], &r.grow(-1.0)))
        };
        if self
            .boxes
            .iter()
            .any(|(id, r)| *id != from && *id != to && hits(r))
        {
            return true;
        }
        let ends = [shape.top_of(from), shape.top_of(to)];
        let mut pts: Option<Vec<crate::bases::Pt>> = None;
        for i in 0..self.projects.len() {
            if ends.contains(&self.projects[i].0.as_str()) {
                continue;
            }
            let hit = match self.base(i) {
                None => false,
                Some(BaseShape::Node(r)) => hits(r),
                Some(BaseShape::Outline(b, o)) => {
                    overlap(&reach, b)
                        && crate::bases::path_enters(
                            pts.get_or_insert_with(|| {
                                path.iter()
                                    .map(|p| crate::bases::Pt { x: p.x, y: p.y })
                                    .collect()
                            }),
                            &o.coarse,
                        )
                }
            };
            if hit {
                return true;
            }
        }
        false
    }

    /// Project `i`'s base: its outline and the outline's bounds, or for a collapsed idea its node; None while
    /// nothing of it is placed
    fn base(&mut self, i: usize) -> Option<&BaseShape> {
        if self.bases[i].is_none() {
            let (root, members) = &self.projects[i];
            let rects = crate::bases::member_rects(self.shape, self.layout, root, members);
            let made = if rects.is_empty() {
                None
            } else if let Some(c) = crate::bases::collapsed_node(self.shape, root, &rects) {
                Some(BaseShape::Node(Region {
                    x0: c.x - c.width / 2.0,
                    y0: c.y - c.height / 2.0,
                    x1: c.x + c.width / 2.0,
                    y1: c.y + c.height / 2.0,
                }))
            } else {
                let o = crate::bases::outline(&rects);
                let b = o.coarse.iter().fold(None::<Region>, |r, p| {
                    Some(match r {
                        None => Region {
                            x0: p.x,
                            y0: p.y,
                            x1: p.x,
                            y1: p.y,
                        },
                        Some(r) => Region {
                            x0: r.x0.min(p.x),
                            y0: r.y0.min(p.y),
                            x1: r.x1.max(p.x),
                            y1: r.y1.max(p.y),
                        },
                    })
                });
                b.map(|b| BaseShape::Outline(b, o))
            };
            self.bases[i] = Some(made);
        }
        self.bases[i].as_ref().and_then(Option::as_ref)
    }
}

fn overlap(a: &Region, b: &Region) -> bool {
    a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1
}

/// Whether the segment `a`-`b` touches the rectangle `r` (Liang-Barsky)
fn segment_hits(a: Position, b: Position, r: &Region) -> bool {
    let (dx, dy) = (b.x - a.x, b.y - a.y);
    let (mut t0, mut t1) = (0.0_f64, 1.0_f64);
    for (p, q) in [
        (-dx, a.x - r.x0),
        (dx, r.x1 - a.x),
        (-dy, a.y - r.y0),
        (dy, r.y1 - a.y),
    ] {
        if p == 0.0 {
            if q < 0.0 {
                return false;
            }
            continue;
        }
        let t = q / p;
        if p < 0.0 {
            if t > t1 {
                return false;
            }
            t0 = t0.max(t);
        } else {
            if t < t0 {
                return false;
            }
            t1 = t1.min(t);
        }
    }
    true
}

/// Whether the view draws edges of this kind without a selection: parent-child and blocks (aim-fal.22)
pub fn drawn_always(kind: &str) -> bool {
    kind == "parent-child" || kind == "blocks"
}

/// The checks and distances for `ids` as a few lines of text: cheaper for an agent to read than JSON or an image
pub fn metrics(shape: &Shape, layout: &Layout, ids: &[String]) -> String {
    use std::fmt::Write as _;
    let pos = |id: &str| layout.positions.get(id).filter(|p| p.is_valid()).copied();
    let c = checks(shape, layout, ids);
    let mut s = String::new();
    let placed: Vec<(&str, Position)> = ids
        .iter()
        .filter(|id| !shape.is_base(id))
        .filter_map(|id| pos(id).map(|p| (id.as_str(), p)))
        .collect();
    let _ = write!(s, "nodes {}", ids.len());
    if !c.unplaced.is_empty() {
        let _ = write!(
            s,
            ", unplaced {}: {}",
            c.unplaced.len(),
            c.unplaced.join(" ")
        );
    }
    if let Some(b) = Region::bounds(placed.iter().map(|(_, p)| p)) {
        let _ = write!(
            s,
            "\nbounds x {:.0}..{:.0} y {:.0}..{:.0}",
            b.x0, b.x1, b.y0, b.y1
        );
    }
    const LIST: usize = 12;
    let more = |s: &mut String, n: usize| {
        if n > LIST {
            let _ = write!(s, "\n  ... {} more", n - LIST);
        }
    };
    let _ = write!(s, "\noverlaps {}", c.overlaps.len());
    for o in c.overlaps.iter().take(LIST) {
        let _ = write!(
            s,
            "\n  {} {}: {} apart, needs {}",
            o.a, o.b, o.gap, o.needed
        );
    }
    more(&mut s, c.overlaps.len());
    let _ = write!(s, "\ncrossings {}", c.crossings.len());
    for x in c.crossings.iter().take(LIST) {
        let _ = write!(s, "\n  {}-{} x {}-{}", x.a[0], x.a[1], x.b[0], x.b[1]);
    }
    more(&mut s, c.crossings.len());
    if !c.bases.is_empty() {
        let _ = write!(s, "\non other bases {}", c.bases.len());
        for b in c.bases.iter().take(LIST) {
            let _ = write!(
                s,
                "\n  {} on {}: {} apart, needs {}",
                b.id, b.base, b.gap, b.needed
            );
        }
        more(&mut s, c.bases.len());
    }
    // Space around each node: the nearest placed node and the gap between their outlines
    let others: Vec<(&str, Position)> = shape
        .ids()
        .filter(|id| !shape.is_base(id))
        .filter_map(|id| pos(id).map(|p| (id, p)))
        .collect();
    let mut gaps: Vec<(f64, &str, &str)> = placed
        .iter()
        .filter_map(|&(a, pa)| {
            others
                .iter()
                .filter(|(b, _)| *b != a)
                .map(|&(b, pb)| (gap(pa, shape.half(a), pb, shape.half(b)), a, b))
                .min_by(|x, y| x.0.total_cmp(&y.0))
        })
        .collect();
    gaps.sort_by(|x, y| x.0.total_cmp(&y.0));
    // a pair that are each other's nearest shows once
    let mut seen = HashSet::new();
    gaps.retain(|(_, a, b)| seen.insert(if a < b { (*a, *b) } else { (*b, *a) }));
    if !gaps.is_empty() {
        let _ = write!(s, "\ntightest gaps (outline to outline, nearest node)");
        for (g, a, b) in gaps.iter().take(8) {
            let _ = write!(s, "\n  {a} {b}: {g:.0}");
        }
    }
    // Long edges pull the eye across the graph: the longest at the asked nodes, of those drawn by default
    let asked: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let mut lens: Vec<(f64, &str, &str, &str)> = shape
        .edges()
        .iter()
        .filter(|e| drawn_always(&e.kind) && shape.drawn_as_line(&e.from, &e.to))
        .filter(|e| asked.contains(e.from.as_str()) || asked.contains(e.to.as_str()))
        .filter_map(|e| {
            Some((
                path_length(&edge_path(shape, layout, &e.from, &e.to)?),
                e.from.as_str(),
                e.to.as_str(),
                e.kind.as_str(),
            ))
        })
        .collect();
    lens.sort_by(|x, y| y.0.total_cmp(&x.0));
    if !lens.is_empty() {
        let mean = lens.iter().map(|l| l.0).sum::<f64>() / lens.len() as f64;
        let _ = write!(s, "\nedges {}, mean length {mean:.0}; longest", lens.len());
        for (l, a, b, k) in lens.iter().take(5) {
            let _ = write!(s, "\n  {a} -> {b} ({k}): {l:.0}");
        }
    }
    s.push('\n');
    s
}

/// Room the core leaves between an island (a new root without placed neighbours) and the nearest placed node
pub const ISLAND_CLEARANCE: f64 = 150.0;

/// Whether a node is unplaced (Anders, A, 2026-11-29): no stored position, or one the core chose (`auto`) that no
/// agent or drag has confirmed
pub fn is_unplaced(layout: &Layout, id: &str) -> bool {
    layout
        .positions
        .get(id)
        .is_none_or(|p| p.auto || !p.is_valid())
}

/// Spots for the nodes that have no stored position, by the core's simple rule (Anders, A, 2026-11-29): beside the
/// parent, else beside a placed neighbour (any edge), else an island of its own in free space near the origin. Each
/// spot keeps the clearance of the layout rules from everything placed, and comes back with `auto: true`, so the
/// node stays unplaced until someone places it. Parents go before their children, so a new subtree fans out from
/// its new top.
pub fn beside_parents(shape: &Shape, layout: &Layout) -> BTreeMap<String, Position> {
    let mut placed: HashMap<String, Position> = layout
        .positions
        .iter()
        .filter(|(id, p)| p.is_valid() && shape.contains(id))
        .map(|(id, p)| (id.clone(), *p))
        .collect();
    let missing: Vec<&str> = shape.ids().filter(|id| !placed.contains_key(*id)).collect();
    let mut out = BTreeMap::new();
    if missing.is_empty() {
        return out;
    }
    let mut grid = Grid::default();
    for (id, p) in &placed {
        grid.add(*p, shape.half(id));
    }
    let missing_set: HashSet<&str> = missing.iter().copied().collect();
    for &id in &missing {
        // the chain of unplaced ancestors, top first
        let mut chain = vec![id];
        let mut seen = HashSet::from([id]);
        while let Some(p) = shape
            .node(chain[chain.len() - 1])
            .and_then(|n| n.parent.as_deref())
        {
            if !missing_set.contains(p) || placed.contains_key(p) || !seen.insert(p) {
                break;
            }
            chain.push(p);
        }
        for &n in chain.iter().rev() {
            if placed.contains_key(n) {
                continue;
            }
            let r = shape.half(n);
            let anchor = shape
                .node(n)
                .and_then(|m| m.parent.as_deref())
                .and_then(|p| placed.get(p).map(|pp| (p, *pp)))
                .or_else(|| {
                    shape
                        .adjacent
                        .get(n)
                        .into_iter()
                        .flatten()
                        .find_map(|m| placed.get(*m).map(|pp| (*m, *pp)))
                });
            let p = match anchor {
                Some((a, ap)) => around(&grid, ap, shape.half(a), r, n, CLEARANCE),
                None => island(&grid, r),
            };
            let p = Position {
                x: round(p.x),
                y: round(p.y),
                pinned: false,
                auto: true,
            };
            grid.add(p, r);
            placed.insert(n.to_string(), p);
            out.insert(n.to_string(), p);
        }
    }
    out
}

/// How far right of the rightmost placed node the to-be-placed area starts, in layout units
pub const WAITING_GAP: f64 = 300.0;
/// Columns of the to-be-placed area, and the distance between its slots: room for the widest box and the clearance
pub const WAITING_COLUMNS: usize = 6;
pub const WAITING_DX: f64 = 160.0;
pub const WAITING_DY: f64 = 70.0;

/// Spots for the nodes that have no stored position when nobody places them automatically (Anders, 2026-11-29): a
/// to-be-placed area of slots, `WAITING_COLUMNS` wide, starting `WAITING_GAP` right of the rightmost node someone
/// placed (not `auto`), level with the topmost one; each node takes the first free slot. They come back with `auto:
/// true`, unplaced until a Reorder or a placer places them.
pub fn to_be_placed(shape: &Shape, layout: &Layout) -> BTreeMap<String, Position> {
    let missing: Vec<&str> = shape
        .ids()
        .filter(|id| !layout.positions.get(*id).is_some_and(|p| p.is_valid()))
        .collect();
    let mut out = BTreeMap::new();
    if missing.is_empty() {
        return out;
    }
    let settled = layout
        .positions
        .iter()
        .filter(|(id, p)| p.is_valid() && !p.auto && shape.contains(id))
        .map(|(_, p)| p);
    let (x0, y0) = settled
        .fold(None, |acc: Option<(f64, f64)>, p| {
            Some(acc.map_or((p.x, p.y), |(x, y)| (x.max(p.x), y.min(p.y))))
        })
        .map_or((0.0, 0.0), |(x, y)| (x + WAITING_GAP, y));
    let mut grid = Grid::default();
    for (id, p) in &layout.positions {
        if p.is_valid() && shape.contains(id) {
            grid.add(*p, shape.half(id));
        }
    }
    let mut slot = 0usize;
    for id in missing {
        let r = shape.half(id);
        let p = loop {
            let p = Position {
                x: round(x0 + (slot % WAITING_COLUMNS) as f64 * WAITING_DX),
                y: round(y0 + (slot / WAITING_COLUMNS) as f64 * WAITING_DY),
                pinned: false,
                auto: true,
            };
            slot += 1;
            if grid.free(p, r, CLEARANCE) || slot > 100_000 {
                break p;
            }
        };
        grid.add(p, r);
        out.insert(id.to_string(), p);
    }
    out
}

/// A free spot near `anchor` (half extents `anchor_h`) for a node of half extents `h`: rings out from it, each tried at
/// angles starting from a hash of the ID
fn around(
    grid: &Grid,
    anchor: Position,
    anchor_h: (f64, f64),
    h: (f64, f64),
    id: &str,
    gap: f64,
) -> Position {
    const GOLDEN: f64 = 2.399_963_229_728_653;
    let start = (fnv(id) % 3600) as f64 / 3600.0 * std::f64::consts::TAU;
    // ring sizes by the larger half extent: rings far enough apart for the node whichever way it lies
    let r = h.0.max(h.1);
    let mut dist = anchor_h.0.max(anchor_h.1) + r + gap + 20.0;
    for _ring in 0..40 {
        let steps = ((std::f64::consts::TAU * dist) / (2.0 * r + gap))
            .floor()
            .max(6.0) as usize;
        for k in 0..steps {
            let a = start + k as f64 * GOLDEN;
            let p = Position {
                x: anchor.x + a.cos() * dist,
                y: anchor.y + a.sin() * dist,
                pinned: false,
                auto: true,
            };
            if grid.free(p, h, gap) {
                return p;
            }
        }
        dist += 2.0 * r + gap;
    }
    Position {
        x: anchor.x + start.cos() * dist,
        y: anchor.y + start.sin() * dist,
        pinned: false,
        auto: true,
    }
}

/// A free spot with island clearance for a node of half extents `h`, on a spiral out from the origin
fn island(grid: &Grid, h: (f64, f64)) -> Position {
    let mut theta: f64 = 0.0;
    loop {
        let d = theta / std::f64::consts::TAU * 80.0;
        let p = Position {
            x: theta.cos() * d,
            y: theta.sin() * d,
            pinned: false,
            auto: true,
        };
        if grid.free(p, h, ISLAND_CLEARANCE) || d > 1e6 {
            return p;
        }
        theta += (40.0 / d.max(40.0)).min(0.5);
    }
}

/// Half the width and half the height of an outline
type Half = (f64, f64);

/// Placed nodes on a grid, for the free-spot tests: each with its half extents
#[derive(Default)]
struct Grid {
    cells: HashMap<(i64, i64), Vec<(Position, Half)>>,
    max_h: (f64, f64),
}

impl Grid {
    const CELL: f64 = 100.0;

    fn cell(x: f64, y: f64) -> (i64, i64) {
        (
            (x / Self::CELL).floor() as i64,
            (y / Self::CELL).floor() as i64,
        )
    }

    fn add(&mut self, p: Position, h: (f64, f64)) {
        self.max_h = (self.max_h.0.max(h.0), self.max_h.1.max(h.1));
        self.cells
            .entry(Self::cell(p.x, p.y))
            .or_default()
            .push((p, h));
    }

    /// Whether a node of half extents `h` at `p` keeps `gap` from every outline
    fn free(&self, p: Position, h: (f64, f64), gap: f64) -> bool {
        let (rx, ry) = (h.0 + gap + self.max_h.0, h.1 + gap + self.max_h.1);
        let (x0, y0) = Self::cell(p.x - rx, p.y - ry);
        let (x1, y1) = Self::cell(p.x + rx, p.y + ry);
        for cx in x0..=x1 {
            for cy in y0..=y1 {
                for (q, qh) in self.cells.get(&(cx, cy)).into_iter().flatten() {
                    if self::gap(p, h, *q, *qh) < gap {
                        return false;
                    }
                }
            }
        }
        true
    }
}

/// FNV-1a: a hash of an ID that stays the same across runs and versions
fn fnv(s: &str) -> u64 {
    s.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ b as u64).wrapping_mul(0x100_0000_01b3)
    })
}

/// Whether segments ab and cd cross properly (touching at an end doesn't count)
fn cross(a: Position, b: Position, c: Position, d: Position) -> bool {
    let orient = |p: Position, q: Position, r: Position| {
        (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x)
    };
    let (d1, d2) = (orient(c, d, a), orient(c, d, b));
    let (d3, d4) = (orient(a, b, c), orient(a, b, d));
    ((d1 > 0.0 && d2 < 0.0) || (d1 < 0.0 && d2 > 0.0))
        && ((d3 > 0.0 && d4 < 0.0) || (d3 < 0.0 && d4 > 0.0))
}

fn round(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracker::{Edge, Node};

    fn node(id: &str, kind: &str, parent: Option<&str>) -> Node {
        Node {
            id: id.into(),
            title: id.into(),
            kind: kind.into(),
            status: "open".into(),
            priority: 2,
            assignee: None,
            labels: vec![],
            description: None,
            notes: None,
            acceptance: None,
            parent: parent.map(Into::into),
            ready: false,
            blocked: false,
            suggest: None,
        }
    }

    fn edge(from: &str, to: &str, kind: &str) -> Edge {
        Edge {
            from: from.into(),
            to: to.into(),
            kind: kind.into(),
        }
    }

    fn at(x: f64, y: f64) -> Position {
        Position {
            x,
            y,
            pinned: true,
            auto: false,
        }
    }

    #[test]
    fn without_automatic_placement_new_nodes_wait_right_of_everything() {
        let g = Graph {
            nodes: vec![
                node("e", "epic", None),
                node("a", "task", Some("e")),
                node("n", "task", Some("e")),
                node("m", "task", None),
            ],
            edges: vec![],
        };
        let s = Shape::new(&g);
        let mut l = layout(&[("e", 0.0, 100.0), ("a", 400.0, -50.0)]);
        let got = to_be_placed(&s, &l);
        assert_eq!(got.keys().collect::<Vec<_>>(), ["m", "n"]);
        // graph order: n first, in the first slot; m in the next
        assert_eq!((got["n"].x, got["n"].y), (400.0 + WAITING_GAP, -50.0));
        assert_eq!(
            (got["m"].x, got["m"].y),
            (400.0 + WAITING_GAP + WAITING_DX, -50.0)
        );
        assert!(got.values().all(|p| p.auto));
        // the next one takes the next free slot; auto nodes don't move the area
        l.positions.extend(got.iter().map(|(k, v)| (k.clone(), *v)));
        let g2 = Graph {
            nodes: [g.nodes.clone(), vec![node("o", "task", None)]].concat(),
            edges: vec![],
        };
        let s2 = Shape::new(&g2);
        let got = to_be_placed(&s2, &l);
        assert_eq!(
            (got["o"].x, got["o"].y),
            (400.0 + WAITING_GAP + 2.0 * WAITING_DX, -50.0)
        );
    }

    #[test]
    fn new_nodes_land_beside_their_parent() {
        let g = Graph {
            nodes: vec![
                node("e", "epic", None),
                node("a", "task", Some("e")),
                node("n", "task", Some("e")),
                node("m", "task", Some("n")),
                node("lone", "task", None),
            ],
            edges: vec![
                edge("n", "e", "parent-child"),
                edge("m", "n", "parent-child"),
            ],
        };
        let s = Shape::new(&g);
        let l = layout(&[("e", 1000.0, 1000.0), ("a", 1060.0, 1000.0)]);
        let got = beside_parents(&s, &l);
        assert_eq!(got.keys().collect::<Vec<_>>(), ["lone", "m", "n"]);
        assert!(got.values().all(|p| p.auto && !p.pinned));
        let near = |id: &str, to: Position, max: f64| {
            let p = got[id];
            (p.x - to.x).hypot(p.y - to.y) < max
        };
        assert!(near("n", at(1000.0, 1000.0), 120.0), "{:?}", got["n"]);
        assert!(near("m", got["n"], 120.0), "{:?}", got["m"]);
        // an island keeps its distance from the rest
        assert!(!near("lone", at(1000.0, 1000.0), ISLAND_CLEARANCE));
        // and nothing new overlaps anything
        let mut all = l.clone();
        all.positions
            .extend(got.iter().map(|(k, v)| (k.clone(), *v)));
        let ids: Vec<String> = got.keys().cloned().collect();
        assert!(checks(&s, &all, &ids).overlaps.is_empty());
        // the core's spots stay unplaced; a node with a position of its own isn't
        assert!(is_unplaced(&all, "n") && !is_unplaced(&all, "a"));
        // nothing missing, nothing to do
        assert!(beside_parents(&s, &all).is_empty());
    }

    fn layout(ps: &[(&str, f64, f64)]) -> Layout {
        Layout {
            positions: ps
                .iter()
                .map(|&(id, x, y)| (id.to_string(), at(x, y)))
                .collect(),
            ..Layout::default()
        }
    }

    fn wp(x: f64, y: f64) -> Waypoint {
        Waypoint { x, y }
    }

    #[test]
    fn crossings_follow_routes() {
        // a-b and c-d cross in an X as straight lines
        let g = Graph {
            nodes: ["a", "b", "c", "d"]
                .iter()
                .map(|id| node(id, "task", None))
                .collect(),
            edges: vec![edge("a", "b", "blocks"), edge("c", "d", "blocks")],
        };
        let s = Shape::new(&g);
        let mut l = layout(&[
            ("a", 0.0, 0.0),
            ("b", 200.0, 200.0),
            ("c", 0.0, 200.0),
            ("d", 200.0, 0.0),
        ]);
        assert_eq!(checks(&s, &l, &["a".into()]).crossings.len(), 1);
        // c-d routed round the far side of b: no crossing
        l.routes.insert(
            route_key("c", "d"),
            vec![wp(0.0, 300.0), wp(300.0, 300.0), wp(300.0, 0.0)],
        );
        assert!(checks(&s, &l, &["a".into()]).crossings.is_empty());
        // two edges from one node cross when one is routed over the other
        let g = Graph {
            nodes: ["a", "b", "c"]
                .iter()
                .map(|id| node(id, "task", None))
                .collect(),
            edges: vec![edge("a", "b", "blocks"), edge("a", "c", "blocks")],
        };
        let s = Shape::new(&g);
        let mut l = layout(&[("a", 0.0, 0.0), ("b", 200.0, 0.0), ("c", 200.0, 100.0)]);
        assert!(checks(&s, &l, &["a".into()]).crossings.is_empty());
        l.routes.insert(
            route_key("a", "c"),
            vec![wp(100.0, -50.0), wp(150.0, 150.0)],
        );
        assert_eq!(checks(&s, &l, &["a".into()]).crossings.len(), 1);
        // metrics measure along the route
        assert!(
            metrics(&s, &l, &["c".into()]).contains("mean length 389"),
            "{}",
            metrics(&s, &l, &["c".into()])
        );
    }

    #[test]
    fn routes_follow_their_ends() {
        use crate::serve::LayoutChange;
        let mut l = layout(&[("a", 0.0, 0.0), ("b", 100.0, 0.0), ("c", 0.0, 100.0)]);
        l.routes.insert(route_key("a", "b"), vec![wp(50.0, -50.0)]);
        l.routes.insert(route_key("c", "a"), vec![wp(-50.0, 50.0)]);
        let moved = |ps: &[(&str, f64, f64)]| {
            LayoutChange::positions(
                ps.iter()
                    .map(|&(id, x, y)| (id.to_string(), Some(at(x, y))))
                    .collect(),
            )
        };
        // a and b move together: a-b moves along; c-a loses its route, its other end stayed
        let asked = moved(&[("a", 10.0, 10.0), ("b", 110.0, 10.0)]);
        let out = l.apply(&asked);
        assert_eq!(l.routes[&route_key("a", "b")], vec![wp(60.0, -40.0)]);
        assert!(!l.routes.contains_key(&route_key("c", "a")));
        assert_eq!(out.unrouted(&asked), vec![route_key("c", "a")]);
        // a node named again where it already is changes nothing
        let out = l.apply(&moved(&[("b", 110.0, 10.0)]));
        assert!(out.routes.is_empty());
        assert_eq!(l.routes.len(), 1);
        // a dropped end drops the route
        let out = l.apply(&LayoutChange::positions([("b".to_string(), None)].into()));
        assert_eq!(out.routes, [(route_key("a", "b"), None)].into());
        assert!(l.routes.is_empty());
    }

    #[test]
    fn routes_go_stale_round_them() {
        // a-b routed in a hook above the line; c and d stand clear of it; e and its child f make a project elsewhere
        let g = Graph {
            nodes: vec![
                node("a", "task", None),
                node("b", "task", None),
                node("c", "task", None),
                node("d", "task", None),
                node("e", "epic", None),
                node("f", "task", Some("e")),
            ],
            edges: vec![edge("a", "b", "blocks")],
        };
        let s = Shape::new(&g);
        let before = {
            let mut l = layout(&[
                ("a", 0.0, 0.0),
                ("b", 400.0, 0.0),
                ("c", 200.0, 300.0),
                ("d", 200.0, 0.0),
                ("f", 2000.0, 2000.0),
            ]);
            l.routes.insert(
                route_key("a", "b"),
                vec![wp(0.0, -150.0), wp(400.0, -150.0)],
            );
            l
        };
        let none = BTreeMap::new();
        let after = |ps: &[(&str, f64, f64)]| {
            let mut l = before.clone();
            for &(id, x, y) in ps {
                l.positions.insert(id.into(), at(x, y));
            }
            l
        };
        // nothing on the route: it stays, though d sits on the straight line the route goes round
        assert!(stale_routes(&s, &before, &after(&[("c", 200.0, 250.0)]), &none).is_empty());
        // c placed on the route: stale
        let onto = after(&[("c", 200.0, -150.0)]);
        assert_eq!(
            stale_routes(&s, &before, &onto, &none),
            vec![route_key("a", "b")]
        );
        // unless the write sets that route itself
        let set = [(route_key("a", "b"), Some(vec![]))].into();
        assert!(stale_routes(&s, &before, &onto, &set).is_empty());
        // a route that already ran through c doesn't go stale by c moving along it
        assert!(stale_routes(&s, &onto, &after(&[("c", 220.0, -150.0)]), &none).is_empty());
        // another project's base moved under the route: stale; f's box itself is clear of the line
        let base = after(&[("f", 200.0, -125.0)]);
        assert_eq!(
            stale_routes(&s, &before, &base, &none),
            vec![route_key("a", "b")]
        );
    }

    #[test]
    fn size_follows_the_view() {
        let g = Graph {
            nodes: vec![
                node("e", "epic", None),
                node("t", "task", Some("e")),
                node("d", "decision", Some("e")),
                node("l", "decision", None),
            ],
            edges: vec![],
        };
        let s = Shape::new(&g);
        let one_line = 2.0 * crate::boxes::PAD_Y + crate::boxes::LINE;
        assert_eq!(s.size("e"), (92.0, one_line));
        assert_eq!(s.size("t"), (60.0, one_line));
        assert_eq!(s.size("d"), (11.25, 11.25));
        // a decision with no children is as small when it governs no node (web/src/render.ts, nodeRadius)
        assert_eq!(s.size("l"), (11.25, 11.25));
    }

    #[test]
    fn gaps_between_boxes() {
        let h = (30.0, 8.0);
        // side by side: the space between the sides
        assert_eq!(gap(at(0.0, 0.0), h, at(80.0, 5.0), h), 20.0);
        // one above the other
        assert_eq!(gap(at(0.0, 0.0), h, at(10.0, 30.0), h), 14.0);
        // apart on both axes: corner to corner
        assert_eq!(gap(at(0.0, 0.0), h, at(63.0, 20.0), h), 5.0);
        // overlapping: negative
        assert!(gap(at(0.0, 0.0), h, at(50.0, 0.0), h) < 0.0);
    }

    #[test]
    fn routed_edges_end_on_box_sides() {
        let h = (30.0, 8.0);
        let c = at(0.0, 0.0);
        // level with the box: the left or right side at the waypoint's height
        assert_eq!(attach(c, h, at(-80.0, 5.0)), at(-30.0, 5.0));
        // above or below within its width: the top or bottom at the waypoint's x
        assert_eq!(attach(c, h, at(12.0, 50.0)), at(12.0, 8.0));
        // off a corner: the centre, cut at the outline by the view
        assert_eq!(attach(c, h, at(60.0, 40.0)), c);
        let g = Graph {
            nodes: vec![node("a", "task", None), node("b", "task", None)],
            edges: vec![edge("a", "b", "blocks")],
        };
        let s = Shape::new(&g);
        let mut l = layout(&[("a", 0.0, 0.0), ("b", 200.0, 100.0)]);
        l.routes
            .insert(route_key("a", "b"), vec![wp(100.0, 0.0), wp(100.0, 100.0)]);
        let p = edge_path(&s, &l, "a", "b").unwrap();
        assert_eq!((p[0].x, p[0].y), (30.0, 0.0));
        assert_eq!((p[3].x, p[3].y), (170.0, 100.0));
        // straight edges run between the centres
        l.routes.clear();
        let p = edge_path(&s, &l, "a", "b").unwrap();
        assert_eq!((p[0].x, p[1].x), (0.0, 200.0));
    }

    #[test]
    fn crossings_and_overlaps() {
        // a-b and c-d cross in an X; e sits on top of a
        let g = Graph {
            nodes: ["a", "b", "c", "d", "e"]
                .iter()
                .map(|id| node(id, "task", None))
                .collect(),
            edges: vec![
                edge("a", "b", "blocks"),
                edge("c", "d", "parent-child"),
                edge("e", "c", "related"),
            ],
        };
        let s = Shape::new(&g);
        let l = layout(&[
            ("a", 0.0, 0.0),
            ("b", 200.0, 200.0),
            ("c", 0.0, 200.0),
            ("d", 200.0, 0.0),
            ("e", 10.0, 0.0),
        ]);
        let c = checks(&s, &l, &["a".into()]);
        // e-c crosses a-b too, but related edges aren't drawn by default and don't count
        assert_eq!(c.crossings.len(), 1);
        assert_eq!(c.overlaps.len(), 1);
        assert_eq!(
            (c.overlaps[0].a.as_str(), c.overlaps[0].b.as_str()),
            ("a", "e")
        );
        assert_eq!(c.overlaps[0].needed, CLEARANCE);
        assert_eq!(c.overlaps[0].gap, -15.5);
        // an edge from a shared end doesn't cross
        let l = layout(&[
            ("a", 0.0, 0.0),
            ("b", 200.0, 200.0),
            ("c", 0.0, 0.0),
            ("d", 200.0, 0.0),
        ]);
        assert!(checks(&s, &l, &["a".into()]).crossings.is_empty());
    }

    #[test]
    fn read_around_a_node() {
        let g = Graph {
            nodes: vec![
                node("e", "epic", None),
                node("a", "task", Some("e")),
                node("b", "task", Some("e")),
                node("x", "task", None),
                node("far", "task", None),
                node("u", "task", None),
            ],
            edges: vec![
                edge("a", "e", "parent-child"),
                edge("b", "e", "parent-child"),
                edge("a", "x", "blocks"),
                edge("u", "a", "related"),
            ],
        };
        let s = Shape::new(&g);
        let l = layout(&[
            ("e", 0.0, 0.0),
            ("a", 100.0, 0.0),
            ("b", -100.0, 0.0),
            ("x", 400.0, 0.0),
            ("far", 5000.0, 0.0),
        ]);
        let q = Query {
            around: Some(("b".into(), 1)),
            ..Query::default()
        };
        let ids = select(&s, &l, &q).unwrap();
        assert_eq!(ids, ["b", "e"]);
        let r = read(&s, &l, &ids, None);
        // a is the far end of e's edge; x and far are out of reach
        assert_eq!(
            r.outside.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
            ["a"]
        );
        assert!(r.nearby.is_empty());
        let ids = select(
            &s,
            &l,
            &Query {
                ids: vec!["a".into(), "u".into()],
                ..Query::default()
            },
        )
        .unwrap();
        let r = read(&s, &l, &ids, None);
        assert_eq!(r.checks.unplaced, ["u"]);
        assert_eq!(
            r.nearby.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
            Vec::<&str>::new()
        );
        assert!(
            select(
                &s,
                &l,
                &Query {
                    ids: vec!["nope".into()],
                    ..Query::default()
                }
            )
            .is_err()
        );
    }
}
