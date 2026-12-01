//! Arrangements for `layout_arrange` (aim-fal.42): positions for a set of nodes after one scheme of the placement
//! catalogue (in the description of the MCP tool layout_metrics), worked out from the nodes' sizes and the edges
//! among them. A shortcut for geometry placers kept computing by hand (rows, columns, layers by dependency depth,
//! rings); the placer is free to use the answer, change it, or not call this at all. Pure functions over a graph and a layout; writes nothing.
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

use serde::Serialize;

use crate::placement::{self, Region, Shape};
use crate::serve::{Layout, LayoutChange, Position, Waypoint, route_key};

/// Space between the outlines of neighbours in a layer, row or column, unless asked otherwise
pub const GAP: f64 = 25.0;
/// Space between layers, levels, lanes, the columns of a matrix and the groups of a cluster, unless asked otherwise:
/// room for the edges between them
pub const LAYER_GAP: f64 = 60.0;
/// Node centres by ID, before or after anchoring
type Centres = HashMap<String, (f64, f64)>;
/// Bend points by (long edge, bend)
type Bends = HashMap<(usize, usize), (f64, f64)>;

/// How many rounds of reordering a layered arrangement tries
const SWEEPS: usize = 6;

/// The schemes `layout_arrange` knows, named as in the catalogue
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pattern {
    Spine,
    Timeline,
    Layered,
    Lanes,
    Tree,
    Matrix,
    Decisions,
    Cluster,
    Hub,
}

impl Pattern {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "spine" => Self::Spine,
            "timeline" => Self::Timeline,
            "layered" => Self::Layered,
            "lanes" => Self::Lanes,
            "tree" => Self::Tree,
            "matrix" => Self::Matrix,
            "decisions" => Self::Decisions,
            "cluster" => Self::Cluster,
            "hub" => Self::Hub,
            _ => return None,
        })
    }
}

/// Which way the work flows: where the next layer, level or step goes
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Right,
    Down,
    Left,
    Up,
}

impl Direction {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "right" => Self::Right,
            "down" => Self::Down,
            "left" => Self::Left,
            "up" => Self::Up,
            _ => return None,
        })
    }

    fn horizontal(self) -> bool {
        matches!(self, Self::Right | Self::Left)
    }

    /// A point from its distance along the flow (`main`) and across it (`cross`)
    fn xy(self, main: f64, cross: f64) -> (f64, f64) {
        match self {
            Self::Right => (main, cross),
            Self::Left => (-main, cross),
            Self::Down => (cross, main),
            Self::Up => (cross, -main),
        }
    }

    /// The cross coordinate of a point
    fn cross_of(self, x: f64, y: f64) -> f64 {
        if self.horizontal() { y } else { x }
    }
}

/// What to arrange and how
pub struct Request {
    pub pattern: Pattern,
    /// The nodes, in the order the placer gave them (matrix, cluster and lanes may name them in `rows`/`groups`)
    pub ids: Vec<String>,
    /// Matrix: one row per target, one column per step; `None` leaves a cell empty
    pub rows: Vec<Vec<Option<String>>>,
    /// Cluster: the groups; lanes: the lanes (else by `repo:` label)
    pub groups: Vec<Vec<String>>,
    /// Tree: the top nodes (else those whose parent isn't among `ids`)
    pub roots: Vec<String>,
    /// Spine: the main thread, in the order of the work (else the longest blocks chain)
    pub spine: Vec<String>,
    /// Hub: the node in the middle, which stays where it is
    pub hub: Option<String>,
    /// Hub: the arc, in degrees, 0 to the right, 90 below
    pub arc: Option<(f64, f64)>,
    pub direction: Option<Direction>,
    pub gap: f64,
    pub layer_gap: f64,
    /// Order nodes within layers (layered, timeline) or round the hub to cross as few edges as possible
    pub crossings: Option<bool>,
    /// The top left corner of the outlines of the arrangement; else where the placed ones of `ids` are now
    pub at: Option<(f64, f64)>,
}

/// What an arrangement comes to
#[derive(Debug, Serialize)]
pub struct Arrangement {
    pub positions: BTreeMap<String, Pos>,
    /// Waypoints for edges that skip a layer, so they run through a free slot of each layer they pass
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub routes: BTreeMap<String, Vec<Waypoint>>,
    /// The outlines of the arranged nodes
    pub bounds: Option<Region>,
    /// Spine: nodes with no edge to the spine or its branches, left out
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub left_out: Vec<String>,
    /// Hub: the radius used
    #[serde(skip_serializing_if = "Option::is_none")]
    pub radius: Option<f64>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
pub struct Pos {
    pub x: f64,
    pub y: f64,
}

/// The change that puts an arrangement into the layout: its positions, its routes, and no route for every other
/// edge at the arranged nodes (an old detour would no longer fit)
pub fn change(layout: &Layout, a: &Arrangement) -> LayoutChange {
    let mine: HashSet<&str> = a.positions.keys().map(String::as_str).collect();
    let mut c = LayoutChange::positions(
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
    for key in layout.routes.keys() {
        let Some((f, t)) = key.split_once(' ') else {
            continue;
        };
        if mine.contains(f) || mine.contains(t) {
            c.routes.insert(key.clone(), None);
        }
    }
    for (k, r) in &a.routes {
        c.routes.insert(k.clone(), Some(r.clone()));
    }
    c
}

/// The layout as it would be with `a` in it
pub fn preview(layout: &Layout, a: &Arrangement) -> Layout {
    let mut l = layout.clone();
    l.apply(&change(layout, a));
    l
}

/// Works out an arrangement, or says what is wrong with the request
pub fn arrange(shape: &Shape, layout: &Layout, r: &Request) -> Result<Arrangement, String> {
    let ctx = Ctx {
        shape,
        layout,
        gap: r.gap,
        layer_gap: r.layer_gap,
    };
    match r.pattern {
        Pattern::Layered | Pattern::Timeline => {
            let dir = r.direction.unwrap_or(Direction::Right);
            let crossings = r.crossings.unwrap_or(r.pattern == Pattern::Layered);
            ctx.layered(&r.ids, dir, crossings, anchor(&ctx, r)?)
        }
        Pattern::Spine => ctx.spine(
            &r.ids,
            &r.spine,
            r.direction.unwrap_or(Direction::Right),
            anchor(&ctx, r)?,
        ),
        Pattern::Lanes => ctx.lanes(
            &r.ids,
            &r.groups,
            r.direction.unwrap_or(Direction::Right),
            anchor(&ctx, r)?,
        ),
        Pattern::Tree => ctx.tree(
            &r.ids,
            &r.roots,
            r.direction.unwrap_or(Direction::Down),
            anchor(&ctx, r)?,
        ),
        Pattern::Matrix => ctx.matrix(&r.rows, anchor(&ctx, r)?),
        Pattern::Cluster => {
            let groups = if r.groups.is_empty() {
                vec![r.ids.clone()]
            } else {
                r.groups.clone()
            };
            ctx.cluster(&groups, anchor(&ctx, r)?)
        }
        Pattern::Decisions => ctx.decisions(&r.ids, r.direction.unwrap_or(Direction::Right), r.at),
        Pattern::Hub => {
            let hub = r.hub.as_deref().ok_or("hub: name the node in the middle")?;
            ctx.hub(&r.ids, hub, r.arc, r.crossings.unwrap_or(true), r.at)
        }
    }
}

/// Where the top left corner of the arrangement goes: `at`, else the corner of the placed ones of its nodes now
fn anchor(ctx: &Ctx, r: &Request) -> Result<(f64, f64), String> {
    if let Some(at) = r.at {
        return Ok(at);
    }
    placement::outline_bounds(ctx.shape, ctx.layout, &r.ids)
        .map(|b| (b.x0, b.y0))
        .ok_or_else(|| "none of these nodes is placed yet: give `at`, the top left corner".into())
}

struct Ctx<'s, 'a> {
    shape: &'s Shape<'a>,
    layout: &'s Layout,
    gap: f64,
    layer_gap: f64,
}

/// One slot in a layer: a node, or a bend of an edge that skips the layer
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Slot {
    Node(String),
    /// The edge (its index in the list of long edges) and which of its bends
    Bend(usize, usize),
}

impl Ctx<'_, '_> {
    /// A node's extent along the flow and across it
    fn extent(&self, id: &str, dir: Direction) -> (f64, f64) {
        let (w, h) = self.shape.size(id);
        if dir.horizontal() { (w, h) } else { (h, w) }
    }

    fn pos(&self, id: &str) -> Option<Position> {
        self.layout
            .positions
            .get(id)
            .filter(|p| p.is_valid())
            .copied()
    }

    /// The parent and blocks edges between two of `ids`, as (from, to, kind)
    fn edges_among<'e>(&'e self, ids: &HashSet<&str>) -> Vec<(&'e str, &'e str, &'e str)> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for e in self.shape.edges() {
            if placement::drawn_always(&e.kind)
                && ids.contains(e.from.as_str())
                && ids.contains(e.to.as_str())
                && e.from != e.to
                && seen.insert((e.from.as_str(), e.to.as_str(), e.kind.as_str()))
            {
                out.push((e.from.as_str(), e.to.as_str(), e.kind.as_str()));
            }
        }
        out
    }

    /// Layer of each node: 0 without a blocker among `ids`, else one past its latest blocker. Cycles are cut where
    /// a search in the given order first closes them.
    fn depths(&self, ids: &[String]) -> HashMap<String, usize> {
        let set: HashSet<&str> = ids.iter().map(String::as_str).collect();
        let mut blockers: HashMap<&str, Vec<&str>> = HashMap::new();
        for (f, t, k) in self.edges_among(&set) {
            if k == "blocks" {
                blockers.entry(f).or_default().push(t);
            }
        }
        let mut depth: HashMap<String, usize> = HashMap::new();
        // iterative search: 0 unseen, 1 on the stack, 2 done
        let mut state: HashMap<&str, u8> = HashMap::new();
        for start in ids {
            if state.contains_key(start.as_str()) {
                continue;
            }
            let mut stack: Vec<(&str, usize)> = vec![(start.as_str(), 0)];
            state.insert(start, 1);
            while let Some(&mut (n, ref mut i)) = stack.last_mut() {
                let bs = blockers.get(n).map(Vec::as_slice).unwrap_or(&[]);
                if *i < bs.len() {
                    let b = bs[*i];
                    *i += 1;
                    if !state.contains_key(b) {
                        state.insert(b, 1);
                        stack.push((b, 0));
                    }
                    continue;
                }
                let d = bs
                    .iter()
                    .filter(|b| state.get(*b) == Some(&2))
                    .map(|b| depth[*b] + 1)
                    .max()
                    .unwrap_or(0);
                depth.insert(n.to_string(), d);
                state.insert(n, 2);
                stack.pop();
            }
        }
        depth
    }

    /// Positions for layers of slots along the flow, each layer centred on one line; slots are spaced by `gap`, a
    /// bend takes no room of its own. Answers node centres and bend points, relative.
    fn stack(&self, layers: &[Vec<Slot>], dir: Direction) -> (Centres, Bends) {
        let ext = |s: &Slot| match s {
            Slot::Node(id) => self.extent(id, dir),
            Slot::Bend(..) => (0.0, 0.0),
        };
        let mut nodes = HashMap::new();
        let mut bends = HashMap::new();
        let mut main = 0.0;
        for layer in layers {
            let depth = layer.iter().map(|s| ext(s).0).fold(0.0, f64::max);
            let total: f64 = layer.iter().map(|s| ext(s).1).sum::<f64>()
                + self.gap * layer.len().saturating_sub(1) as f64;
            let mut c = -total / 2.0;
            for s in layer {
                let e = ext(s);
                let at = dir.xy(main + depth / 2.0, c + e.1 / 2.0);
                match s {
                    Slot::Node(id) => {
                        nodes.insert(id.clone(), at);
                    }
                    Slot::Bend(e, i) => {
                        bends.insert((*e, *i), at);
                    }
                }
                c += e.1 + self.gap;
            }
            main += depth + self.layer_gap;
        }
        (nodes, bends)
    }

    /// Moves relative centres so the outlines' top left corner lands on `at`
    fn anchored(&self, rel: &HashMap<String, (f64, f64)>, at: (f64, f64)) -> (f64, f64) {
        let mut x0 = f64::INFINITY;
        let mut y0 = f64::INFINITY;
        for (id, (x, y)) in rel {
            let (hw, hh) = self.shape.half(id);
            x0 = x0.min(x - hw);
            y0 = y0.min(y - hh);
        }
        if !x0.is_finite() {
            return (0.0, 0.0);
        }
        (at.0 - x0, at.1 - y0)
    }

    fn finish(
        &self,
        rel: HashMap<String, (f64, f64)>,
        routes: BTreeMap<String, Vec<(f64, f64)>>,
        shift: (f64, f64),
    ) -> Arrangement {
        let positions: BTreeMap<String, Pos> = rel
            .into_iter()
            .map(|(id, (x, y))| {
                (
                    id,
                    Pos {
                        x: round(x + shift.0),
                        y: round(y + shift.1),
                    },
                )
            })
            .collect();
        let routes = routes
            .into_iter()
            .map(|(k, r)| {
                (
                    k,
                    r.into_iter()
                        .map(|(x, y)| Waypoint {
                            x: round(x + shift.0),
                            y: round(y + shift.1),
                        })
                        .collect(),
                )
            })
            .collect();
        let bounds = self.outline(&positions);
        Arrangement {
            positions,
            routes,
            bounds,
            left_out: Vec::new(),
            radius: None,
        }
    }

    fn outline(&self, positions: &BTreeMap<String, Pos>) -> Option<Region> {
        positions
            .iter()
            .map(|(id, p)| {
                let (hw, hh) = self.shape.half(id);
                Region {
                    x0: p.x - hw,
                    y0: p.y - hh,
                    x1: p.x + hw,
                    y1: p.y + hh,
                }
            })
            .reduce(|a, b| Region {
                x0: a.x0.min(b.x0),
                y0: a.y0.min(b.y0),
                x1: a.x1.max(b.x1),
                y1: a.y1.max(b.y1),
            })
            .map(|r| Region {
                x0: round(r.x0),
                y0: round(r.y0),
                x1: round(r.x1),
                y1: round(r.y1),
            })
    }

    /// How many crossings the edges at `ids` would have with the arrangement in the layout
    fn crossings_of(&self, ids: &[String], a: &Arrangement) -> usize {
        let l = preview(self.layout, a);
        let focus: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
        placement::crossing_list(self.shape, &l, &focus).len()
    }

    /// Layered and timeline: columns (or rows) by dependency depth; edges that skip a layer bend through a slot of
    /// each layer they pass. With `crossings`, nodes within a layer are ordered to cross as few edges as possible,
    /// counting the edges to placed nodes outside; else they keep the order given.
    fn layered(
        &self,
        ids: &[String],
        dir: Direction,
        crossings: bool,
        at: (f64, f64),
    ) -> Result<Arrangement, String> {
        let depth = self.depths(ids);
        let n_layers = depth.values().max().map_or(0, |d| d + 1);
        let mut layers: Vec<Vec<Slot>> = vec![Vec::new(); n_layers];
        for id in ids {
            layers[depth[id]].push(Slot::Node(id.clone()));
        }
        // edges that skip layers: one bend per layer passed, listed from the blocked end (`from`)
        let set: HashSet<&str> = ids.iter().map(String::as_str).collect();
        let mut long: Vec<(String, String, usize, usize)> = Vec::new();
        for (f, t, k) in self.edges_among(&set) {
            if k != "blocks" {
                continue;
            }
            let (df, dt) = (depth[f], depth[t]);
            if df > dt + 1 {
                long.push((f.to_string(), t.to_string(), df, dt));
            }
        }
        for (e, (_, _, df, dt)) in long.iter().enumerate() {
            for (i, l) in ((dt + 1)..*df).rev().enumerate() {
                layers[l].push(Slot::Bend(e, i));
            }
        }
        let build = |layers: &[Vec<Slot>]| -> Arrangement {
            let (nodes, bends) = self.stack(layers, dir);
            let shift = self.anchored(&nodes, at);
            let mut routes = BTreeMap::new();
            for (e, (f, t, df, dt)) in long.iter().enumerate() {
                let r: Vec<(f64, f64)> = (0..(df - dt - 1)).map(|i| bends[&(e, i)]).collect();
                routes.insert(route_key(f, t), r);
            }
            self.finish(nodes, routes, shift)
        };
        if !crossings {
            return Ok(build(&layers));
        }

        // links between neighbouring layers: blocks edges that span one layer, and the legs of the bent ones
        let mut layer_of: HashMap<Slot, usize> = HashMap::new();
        for (l, layer) in layers.iter().enumerate() {
            for s in layer {
                layer_of.insert(s.clone(), l);
            }
        }
        let mut links: Vec<(Slot, Slot)> = Vec::new(); // (in layer l, in layer l + 1)
        let mut join = |a: Slot, b: Slot| {
            let (la, lb) = (layer_of[&a], layer_of[&b]);
            if la + 1 == lb {
                links.push((a, b));
            } else if lb + 1 == la {
                links.push((b, a));
            }
        };
        for (f, t, k) in self.edges_among(&set) {
            if k == "blocks" && depth[f] == depth[t] + 1 {
                join(Slot::Node(f.into()), Slot::Node(t.into()));
            }
        }
        for (e, (f, t, df, dt)) in long.iter().enumerate() {
            let mut chain = vec![Slot::Node(f.clone())];
            chain.extend((0..(df - dt - 1)).map(|i| Slot::Bend(e, i)));
            chain.push(Slot::Node(t.clone()));
            for w in chain.windows(2) {
                join(w[0].clone(), w[1].clone());
            }
        }
        // crossings between neighbouring layers, by order alone (exact for those links)
        let internal = |layers: &[Vec<Slot>]| -> usize {
            let idx: HashMap<&Slot, usize> = layers
                .iter()
                .flat_map(|l| l.iter().enumerate().map(|(i, s)| (s, i)))
                .collect();
            let mut by_layer: HashMap<usize, Vec<(usize, usize)>> = HashMap::new();
            for (a, b) in &links {
                by_layer
                    .entry(layer_of[a])
                    .or_default()
                    .push((idx[a], idx[b]));
            }
            let mut n = 0;
            for pairs in by_layer.values() {
                for (k, p) in pairs.iter().enumerate() {
                    for q in &pairs[k + 1..] {
                        if (p.0 < q.0 && p.1 > q.1) || (p.0 > q.0 && p.1 < q.1) {
                            n += 1;
                        }
                    }
                }
            }
            n
        };
        // the cost of an order: the crossings as drawn (edges to outside nodes too), then those by order alone
        let cost = |layers: &[Vec<Slot>]| -> ((usize, usize), Arrangement) {
            let a = build(layers);
            ((self.crossings_of(ids, &a), internal(layers)), a)
        };
        let mut ups: HashMap<&Slot, Vec<&Slot>> = HashMap::new();
        let mut downs: HashMap<&Slot, Vec<&Slot>> = HashMap::new();
        for (a, b) in &links {
            downs.entry(a).or_default().push(b);
            ups.entry(b).or_default().push(a);
        }
        let reorder = |layers: &mut Vec<Vec<Slot>>,
                       l: usize,
                       nbrs: &HashMap<&Slot, Vec<&Slot>>,
                       other: usize| {
            let idx: HashMap<Slot, usize> = layers[other]
                .iter()
                .enumerate()
                .map(|(i, s)| (s.clone(), i))
                .collect();
            let mut keyed: Vec<(f64, usize, Slot)> = layers[l]
                .iter()
                .enumerate()
                .map(|(i, s)| {
                    let ns: Vec<f64> = nbrs
                        .get(s)
                        .into_iter()
                        .flatten()
                        .filter_map(|n| idx.get(*n).map(|&k| k as f64))
                        .collect();
                    // spread over the other layer's slots so nodes without links keep their place among the rest
                    let scale = layers[other].len().max(1) as f64 / layers[l].len().max(1) as f64;
                    let key = if ns.is_empty() {
                        i as f64 * scale
                    } else {
                        ns.iter().sum::<f64>() / ns.len() as f64
                    };
                    (key, i, s.clone())
                })
                .collect();
            keyed.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
            layers[l] = keyed.into_iter().map(|k| k.2).collect();
        };

        // starts: the order given, and each layer sorted towards its placed neighbours outside
        let outside = self.outside_cross(ids, dir);
        let mut towards = layers.clone();
        for layer in towards.iter_mut() {
            let mut keyed: Vec<(f64, usize, Slot)> = layer
                .iter()
                .enumerate()
                .map(|(i, s)| {
                    let k = match s {
                        Slot::Node(id) => outside
                            .get(id)
                            .filter(|v| !v.is_empty())
                            .map(|v| v.iter().sum::<f64>() / v.len() as f64),
                        Slot::Bend(..) => None,
                    };
                    (k.unwrap_or(f64::INFINITY), i, s.clone())
                })
                .collect();
            keyed.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
            *layer = keyed.into_iter().map(|k| k.2).collect();
        }
        let (mut best_n, mut best_a) = cost(&layers);
        let mut best = layers.clone();
        for start in [layers, towards] {
            let mut cur = start;
            for sweep in 0..SWEEPS * 2 {
                if sweep % 2 == 0 {
                    for l in 1..cur.len() {
                        reorder(&mut cur, l, &ups, l - 1);
                    }
                } else {
                    for l in (0..cur.len().saturating_sub(1)).rev() {
                        reorder(&mut cur, l, &downs, l + 1);
                    }
                }
                let (n, a) = cost(&cur);
                if n < best_n {
                    best_n = n;
                    best = cur.clone();
                    best_a = a;
                }
            }
        }
        // then swap neighbours in a layer while that lowers the cost
        let mut improved = true;
        let mut rounds = 0;
        while improved && rounds < 10 && best_n != (0, 0) {
            improved = false;
            rounds += 1;
            for l in 0..best.len() {
                for i in 0..best[l].len().saturating_sub(1) {
                    let mut t = best.clone();
                    t[l].swap(i, i + 1);
                    let (n, a) = cost(&t);
                    if n < best_n {
                        best_n = n;
                        best = t;
                        best_a = a;
                        improved = true;
                    }
                }
            }
        }
        Ok(best_a)
    }

    /// For each of `ids`, the cross coordinates of its placed neighbours outside `ids` (drawn edges only)
    fn outside_cross(&self, ids: &[String], dir: Direction) -> HashMap<String, Vec<f64>> {
        let set: HashSet<&str> = ids.iter().map(String::as_str).collect();
        let mut out: HashMap<String, Vec<f64>> = HashMap::new();
        for e in self.shape.edges() {
            if !placement::drawn_always(&e.kind) || !self.shape.drawn_as_line(&e.from, &e.to) {
                continue;
            }
            for (a, b) in [(&e.from, &e.to), (&e.to, &e.from)] {
                if set.contains(a.as_str())
                    && !set.contains(b.as_str())
                    && let Some(p) = self.pos(b)
                {
                    out.entry(a.clone())
                        .or_default()
                        .push(dir.cross_of(p.x, p.y));
                }
            }
        }
        out
    }

    /// Spine with side branches: the main thread on a line in the order of the work, every other node beside the
    /// step it hangs off (by the shortest chain of edges), alternating sides, stacked outwards
    fn spine(
        &self,
        ids: &[String],
        given: &[String],
        dir: Direction,
        at: (f64, f64),
    ) -> Result<Arrangement, String> {
        let set: HashSet<&str> = ids.iter().map(String::as_str).collect();
        let spine: Vec<String> = if given.is_empty() {
            self.longest_chain(ids)
        } else {
            given.to_vec()
        };
        if spine.is_empty() {
            return Err("spine: no nodes".into());
        }
        // which step each side node hangs off, nearest first
        let mut adj: HashMap<&str, Vec<&str>> = HashMap::new();
        for (f, t, _) in self.edges_among(&set) {
            adj.entry(f).or_default().push(t);
            adj.entry(t).or_default().push(f);
        }
        let mut step_of: HashMap<&str, usize> = HashMap::new();
        let mut queue: VecDeque<&str> = VecDeque::new();
        for (i, s) in spine.iter().enumerate() {
            step_of.insert(s, i);
            queue.push_back(s);
        }
        let mut sides: Vec<Vec<&str>> = vec![Vec::new(); spine.len()];
        while let Some(n) = queue.pop_front() {
            let step = step_of[n];
            let mut next: Vec<&str> = adj.get(n).cloned().unwrap_or_default();
            // the given order among neighbours
            next.sort_by_key(|m| ids.iter().position(|i| i == m));
            for m in next {
                if !step_of.contains_key(m) {
                    step_of.insert(m, step);
                    sides[step].push(m);
                    queue.push_back(m);
                }
            }
        }
        let left_out: Vec<String> = ids
            .iter()
            .filter(|id| !step_of.contains_key(id.as_str()))
            .cloned()
            .collect();
        let mut rel: HashMap<String, (f64, f64)> = HashMap::new();
        let mut main = 0.0;
        let side_gap = self.layer_gap / 2.0;
        for (i, s) in spine.iter().enumerate() {
            let (sm, sc) = self.extent(s, dir);
            let depth = sides[i]
                .iter()
                .map(|m| self.extent(m, dir).0)
                .fold(sm, f64::max);
            let mid = main + depth / 2.0;
            rel.insert(s.clone(), dir.xy(mid, 0.0));
            // alternate sides, the first one before the spine (above a row, left of a column)
            let mut reach = [sc / 2.0 + side_gap, sc / 2.0 + side_gap];
            for (k, m) in sides[i].iter().enumerate() {
                let side = k % 2;
                let (_, mc) = self.extent(m, dir);
                let c = reach[side] + mc / 2.0;
                reach[side] += mc + self.gap;
                let cross = if side == 0 { -c } else { c };
                rel.insert(m.to_string(), dir.xy(mid, cross));
            }
            main += depth + self.layer_gap;
        }
        let shift = self.anchored(&rel, at);
        let mut a = self.finish(rel, BTreeMap::new(), shift);
        a.left_out = left_out;
        Ok(a)
    }

    /// The longest chain of blocks edges among `ids`, blocker first; ties go to the order given
    fn longest_chain(&self, ids: &[String]) -> Vec<String> {
        let depth = self.depths(ids);
        let set: HashSet<&str> = ids.iter().map(String::as_str).collect();
        let mut blockers: HashMap<&str, Vec<&str>> = HashMap::new();
        for (f, t, k) in self.edges_among(&set) {
            if k == "blocks" {
                blockers.entry(f).or_default().push(t);
            }
        }
        let Some(deepest) = depth.values().max().copied() else {
            return Vec::new();
        };
        // the first of the deepest in the given order
        let Some(mut cur) = ids
            .iter()
            .map(String::as_str)
            .find(|id| depth[*id] == deepest)
        else {
            return Vec::new();
        };
        let mut chain = vec![cur.to_string()];
        while depth[cur] > 0 {
            let next = ids.iter().map(String::as_str).find(|b| {
                blockers.get(cur).is_some_and(|bs| bs.contains(b)) && depth[*b] + 1 == depth[cur]
            });
            match next {
                Some(b) => {
                    chain.push(b.to_string());
                    cur = b;
                }
                None => break,
            }
        }
        chain.reverse();
        chain
    }

    /// Swimlanes: one lane per group (or `repo:` label), lanes stacked across the flow; columns by dependency depth
    /// over all lanes, so an edge between lanes in neighbouring columns runs straight
    fn lanes(
        &self,
        ids: &[String],
        groups: &[Vec<String>],
        dir: Direction,
        at: (f64, f64),
    ) -> Result<Arrangement, String> {
        let lanes: Vec<Vec<String>> = if groups.is_empty() {
            let mut by: Vec<(String, Vec<String>)> = Vec::new();
            for id in ids {
                let repo = self
                    .shape
                    .labels(id)
                    .iter()
                    .find_map(|l| l.strip_prefix("repo:"))
                    .unwrap_or("")
                    .to_string();
                match by.iter_mut().find(|(r, _)| *r == repo) {
                    Some((_, l)) => l.push(id.clone()),
                    None => by.push((repo, vec![id.clone()])),
                }
            }
            by.into_iter().map(|(_, l)| l).collect()
        } else {
            groups.to_vec()
        };
        let all: Vec<String> = lanes.iter().flatten().cloned().collect();
        let depth = self.depths(&all);
        let n_cols = depth.values().max().map_or(0, |d| d + 1);
        // each column's extent along the flow, over all lanes
        let mut col_main = vec![0.0f64; n_cols];
        for id in &all {
            let d = depth[id];
            col_main[d] = col_main[d].max(self.extent(id, dir).0);
        }
        let mut col_mid = Vec::with_capacity(n_cols);
        let mut m = 0.0;
        for w in &col_main {
            col_mid.push(m + w / 2.0);
            m += w + self.layer_gap;
        }
        let mut rel = HashMap::new();
        let mut cross = 0.0;
        for lane in &lanes {
            // cells stack across the flow within the lane
            let mut cells: Vec<Vec<&String>> = vec![Vec::new(); n_cols];
            for id in lane {
                cells[depth[id]].push(id);
            }
            let height = cells
                .iter()
                .map(|c| {
                    c.iter().map(|id| self.extent(id, dir).1).sum::<f64>()
                        + self.gap * c.len().saturating_sub(1) as f64
                })
                .fold(0.0, f64::max);
            for (d, cell) in cells.iter().enumerate() {
                let mut c = cross;
                for id in cell {
                    let e = self.extent(id, dir).1;
                    rel.insert((*id).clone(), dir.xy(col_mid[d], c + e / 2.0));
                    c += e + self.gap;
                }
            }
            cross += height + self.layer_gap;
        }
        let shift = self.anchored(&rel, at);
        Ok(self.finish(rel, BTreeMap::new(), shift))
    }

    /// Top-down tree: each parent centred over its children, subtrees side by side, one level per row (column when
    /// the flow runs sideways). Parent links among `ids` make the tree.
    fn tree(
        &self,
        ids: &[String],
        roots: &[String],
        dir: Direction,
        at: (f64, f64),
    ) -> Result<Arrangement, String> {
        let set: HashSet<&str> = ids.iter().map(String::as_str).collect();
        let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
        for id in ids {
            if let Some(p) = self.shape.parent(id).filter(|p| set.contains(p)) {
                children.entry(p).or_default().push(id);
            }
        }
        let tops: Vec<&str> = if roots.is_empty() {
            ids.iter()
                .map(String::as_str)
                .filter(|id| self.shape.parent(id).is_none_or(|p| !set.contains(p)))
                .collect()
        } else {
            roots.iter().map(String::as_str).collect()
        };
        // levels: depth below its top
        let mut level: HashMap<&str, usize> = HashMap::new();
        let mut order: Vec<&str> = Vec::new();
        let mut queue: VecDeque<(&str, usize)> = tops.iter().map(|t| (*t, 0)).collect();
        while let Some((n, d)) = queue.pop_front() {
            if level.contains_key(n) {
                continue;
            }
            level.insert(n, d);
            order.push(n);
            for c in children.get(n).into_iter().flatten() {
                queue.push_back((c, d + 1));
            }
        }
        let n_levels = level.values().max().map_or(0, |d| d + 1);
        let mut level_main = vec![0.0f64; n_levels];
        for (n, d) in &level {
            level_main[*d] = level_main[*d].max(self.extent(n, dir).0);
        }
        let mut level_mid = Vec::new();
        let mut m = 0.0;
        for w in &level_main {
            level_mid.push(m + w / 2.0);
            m += w + self.layer_gap;
        }
        // subtree widths across the flow
        fn width<'n>(
            ctx: &Ctx,
            n: &'n str,
            children: &HashMap<&str, Vec<&'n str>>,
            level: &HashMap<&str, usize>,
            dir: Direction,
            memo: &mut HashMap<&'n str, f64>,
        ) -> f64 {
            if let Some(w) = memo.get(n) {
                return *w;
            }
            let own = ctx.extent(n, dir).1;
            let kids: Vec<&str> = children
                .get(n)
                .into_iter()
                .flatten()
                .copied()
                .filter(|c| level.get(c) == level.get(n).map(|d| d + 1).as_ref())
                .collect();
            let sum: f64 = kids
                .iter()
                .map(|c| width(ctx, c, children, level, dir, memo))
                .sum::<f64>()
                + ctx.gap * kids.len().saturating_sub(1) as f64;
            let w = own.max(sum);
            memo.insert(n, w);
            w
        }
        #[allow(clippy::too_many_arguments)]
        fn put<'n>(
            ctx: &Ctx,
            n: &'n str,
            start: f64,
            children: &HashMap<&str, Vec<&'n str>>,
            level: &HashMap<&str, usize>,
            level_mid: &[f64],
            dir: Direction,
            memo: &mut HashMap<&'n str, f64>,
            out: &mut HashMap<String, (f64, f64)>,
        ) {
            let w = width(ctx, n, children, level, dir, memo);
            let d = level[n];
            out.insert(n.to_string(), dir.xy(level_mid[d], start + w / 2.0));
            let kids: Vec<&str> = children
                .get(n)
                .into_iter()
                .flatten()
                .copied()
                .filter(|c| level.get(c) == Some(&(d + 1)))
                .collect();
            let sum: f64 = kids
                .iter()
                .map(|c| width(ctx, c, children, level, dir, memo))
                .sum::<f64>()
                + ctx.gap * kids.len().saturating_sub(1) as f64;
            let mut c = start + (w - sum) / 2.0;
            for k in kids {
                let kw = width(ctx, k, children, level, dir, memo);
                put(ctx, k, c, children, level, level_mid, dir, memo, out);
                c += kw + ctx.gap;
            }
        }
        let mut memo = HashMap::new();
        let mut rel = HashMap::new();
        let mut start = 0.0;
        for t in &tops {
            let w = width(self, t, &children, &level, dir, &mut memo);
            put(
                self, t, start, &children, &level, &level_mid, dir, &mut memo, &mut rel,
            );
            start += w + self.layer_gap;
        }
        // nodes the tree didn't reach (a parent among ids that is a descendant of itself): none in a sane graph
        let shift = self.anchored(&rel, at);
        let mut a = self.finish(rel, BTreeMap::new(), shift);
        a.left_out = ids
            .iter()
            .filter(|id| !level.contains_key(id.as_str()))
            .cloned()
            .collect();
        Ok(a)
    }

    /// Matrix: the rows as given, columns aligned; a column is as wide as its widest node
    fn matrix(&self, rows: &[Vec<Option<String>>], at: (f64, f64)) -> Result<Arrangement, String> {
        if rows.is_empty() {
            return Err("rows: give the matrix, one list per row".into());
        }
        let n_cols = rows.iter().map(Vec::len).max().unwrap_or(0);
        let mut col_w = vec![0.0f64; n_cols];
        let mut row_h = vec![0.0f64; rows.len()];
        for (r, row) in rows.iter().enumerate() {
            for (c, cell) in row.iter().enumerate() {
                if let Some(id) = cell {
                    let (w, h) = self.shape.size(id);
                    col_w[c] = col_w[c].max(w);
                    row_h[r] = row_h[r].max(h);
                }
            }
        }
        let mids = |sizes: &[f64], gap: f64| {
            let mut out = Vec::new();
            let mut m = 0.0;
            for s in sizes {
                out.push(m + s / 2.0);
                m += s + gap;
            }
            out
        };
        let xs = mids(&col_w, self.layer_gap);
        let ys = mids(&row_h, self.gap);
        let mut rel = HashMap::new();
        for (r, row) in rows.iter().enumerate() {
            for (c, cell) in row.iter().enumerate() {
                if let Some(id) = cell {
                    rel.insert(id.clone(), (xs[c], ys[r]));
                }
            }
        }
        let shift = self.anchored(&rel, at);
        Ok(self.finish(rel, BTreeMap::new(), shift))
    }

    /// Theme clusters: each group packed into a compact block of rows, the blocks side by side, wrapping into a new
    /// row of blocks when the row gets wider than the whole is tall
    fn cluster(&self, groups: &[Vec<String>], at: (f64, f64)) -> Result<Arrangement, String> {
        // each group on its own: a grid as square as its boxes allow
        let mut blocks: Vec<(Centres, f64, f64)> = Vec::new();
        for g in groups.iter().filter(|g| !g.is_empty()) {
            let w = g.iter().map(|id| self.shape.size(id).0).fold(0.0, f64::max);
            let h = g.iter().map(|id| self.shape.size(id).1).fold(0.0, f64::max);
            let (pw, ph) = (w + self.gap, h + self.gap);
            let n = g.len();
            let cols = ((n as f64 * ph / pw).sqrt().ceil() as usize).clamp(1, n);
            let rows = n.div_ceil(cols);
            let mut rel = HashMap::new();
            for (i, id) in g.iter().enumerate() {
                let (r, c) = (i / cols, i % cols);
                rel.insert(
                    id.clone(),
                    (c as f64 * pw + w / 2.0, r as f64 * ph + h / 2.0),
                );
            }
            blocks.push((
                rel,
                cols as f64 * pw - self.gap,
                rows as f64 * ph - self.gap,
            ));
        }
        let area: f64 = blocks
            .iter()
            .map(|b| (b.1 + self.layer_gap) * (b.2 + self.layer_gap))
            .sum();
        let widest = blocks.iter().map(|b| b.1).fold(0.0, f64::max);
        let row_max = widest.max(area.sqrt() * 1.4);
        let mut rel = HashMap::new();
        let (mut x, mut y, mut row_h) = (0.0, 0.0, 0.0f64);
        for (b, w, h) in blocks {
            if x > 0.0 && x + w > row_max {
                x = 0.0;
                y += row_h + self.layer_gap;
                row_h = 0.0;
            }
            for (id, (bx, by)) in b {
                rel.insert(id, (x + bx, y + by));
            }
            x += w + self.layer_gap;
            row_h = row_h.max(h);
        }
        let shift = self.anchored(&rel, at);
        Ok(self.finish(rel, BTreeMap::new(), shift))
    }

    /// Decision column: decisions in a column beside the work they govern, each at the height of its issue where
    /// that leaves room, else pushed down; the column goes right of that work (`left`: left of it), or at `at`
    fn decisions(
        &self,
        ids: &[String],
        dir: Direction,
        at: Option<(f64, f64)>,
    ) -> Result<Arrangement, String> {
        let set: HashSet<&str> = ids.iter().map(String::as_str).collect();
        // what each governs: its parent, else what it is related to, else what it blocks
        let governs = |id: &str| -> Option<String> {
            if let Some(p) = self
                .shape
                .parent(id)
                .filter(|p| self.pos(p).is_some() && !self.shape.is_base(p))
            {
                return Some(p.to_string());
            }
            for kind in ["related", "blocks"] {
                for e in self.shape.edges() {
                    if e.kind != kind {
                        continue;
                    }
                    let other = if e.from == id && kind == "related" {
                        &e.to
                    } else if e.to == id {
                        &e.from
                    } else {
                        continue;
                    };
                    if !set.contains(other.as_str()) && self.pos(other).is_some() {
                        return Some(other.clone());
                    }
                }
            }
            None
        };
        let gov: Vec<(String, Option<String>)> =
            ids.iter().map(|id| (id.clone(), governs(id))).collect();
        let work: Vec<String> = gov.iter().filter_map(|(_, g)| g.clone()).collect();
        let bounds = placement::outline_bounds(self.shape, self.layout, &work);
        let width = ids
            .iter()
            .map(|id| self.shape.size(id).0)
            .fold(0.0, f64::max);
        let (x, top) = match (at, bounds) {
            (Some((x, y)), _) => (x + width / 2.0, y),
            (None, Some(b)) => {
                let x = if dir == Direction::Left {
                    b.x0 - self.layer_gap - width / 2.0
                } else {
                    b.x1 + self.layer_gap + width / 2.0
                };
                (x, f64::NEG_INFINITY)
            }
            (None, None) => {
                return Err("none of what these decisions govern is placed: give `at`".into());
            }
        };
        // wanted heights; those without a governed issue go after the others
        let mut want: Vec<(f64, usize, String)> = gov
            .iter()
            .enumerate()
            .map(|(i, (id, g))| {
                let y = g
                    .as_deref()
                    .and_then(|g| self.pos(g))
                    .map_or(f64::INFINITY, |p| p.y);
                (y, i, id.clone())
            })
            .collect();
        want.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        let mut rel = HashMap::new();
        let mut next = top;
        let mut last = bounds.map_or(top, |b| b.y0);
        for (y, _, id) in want {
            let (_, h) = self.shape.size(&id);
            let wanted = if y.is_finite() { y } else { last + h / 2.0 };
            let y = wanted.max(next + h / 2.0);
            rel.insert(id, (x, y));
            next = y + h / 2.0 + self.gap;
            last = next;
        }
        let positions: BTreeMap<String, Pos> = rel
            .into_iter()
            .map(|(id, (x, y))| {
                (
                    id,
                    Pos {
                        x: round(x),
                        y: round(y),
                    },
                )
            })
            .collect();
        let bounds = self.outline(&positions);
        Ok(Arrangement {
            positions,
            routes: BTreeMap::new(),
            bounds,
            left_out: Vec::new(),
            radius: None,
        })
    }

    /// Hub and spokes: the nodes on a ring (or an arc, degrees clockwise from the right) round the hub, as close as
    /// keeps `gap` between neighbours and `layer_gap` from the hub. With `crossings`, nodes go towards the side
    /// their other placed neighbours are on, then swap while that removes crossings.
    fn hub(
        &self,
        ids: &[String],
        hub: &str,
        arc: Option<(f64, f64)>,
        crossings: bool,
        at: Option<(f64, f64)>,
    ) -> Result<Arrangement, String> {
        let centre = match at {
            Some((x, y)) => (x, y),
            None => {
                let p = self
                    .pos(hub)
                    .ok_or("the hub has no position: give `at`, its centre")?;
                (p.x, p.y)
            }
        };
        let ids: Vec<String> = ids.iter().filter(|id| *id != hub).cloned().collect();
        let n = ids.len();
        if n == 0 {
            return Err("hub: no nodes to put round it".into());
        }
        let (from, to, full) = match arc {
            Some((a, b)) => (a, b, (b - a).abs() >= 360.0),
            None => (0.0, 360.0, true),
        };
        let angle = |i: usize| -> f64 {
            let span = to - from;
            let step = if full {
                span / n as f64
            } else if n > 1 {
                span / (n - 1) as f64
            } else {
                0.0
            };
            let a = if !full && n == 1 {
                from + span / 2.0
            } else {
                from + step * i as f64
            };
            a.to_radians()
        };
        // the radius: grow until neighbours and the hub keep their gaps, whatever order the nodes take
        let hub_half = if self.shape.is_base(hub) {
            (0.0, 0.0)
        } else {
            self.shape.half(hub)
        };
        let biggest = ids
            .iter()
            .map(|id| self.shape.half(id))
            .fold((0.0f64, 0.0f64), |a, b| (a.0.max(b.0), a.1.max(b.1)));
        let at_r = |r: f64, i: usize| {
            let a = angle(i);
            Position {
                x: r * a.cos(),
                y: r * a.sin(),
                pinned: false,
                auto: false,
            }
        };
        let origin = Position {
            x: 0.0,
            y: 0.0,
            pinned: false,
            auto: false,
        };
        let fits = |r: f64| -> bool {
            (0..n).all(|i| {
                let p = at_r(r, i);
                placement::gap(p, biggest, origin, hub_half) >= self.layer_gap
                    && (i + 1 == n && !full
                        || placement::gap(p, biggest, at_r(r, (i + 1) % n), biggest) >= self.gap
                        || n == 1)
            })
        };
        let mut r = 10.0;
        while !fits(r) && r < 5000.0 {
            r += 5.0;
        }
        let build = |order: &[String]| -> Arrangement {
            let rel: HashMap<String, (f64, f64)> = order
                .iter()
                .enumerate()
                .map(|(i, id)| {
                    let p = at_r(r, i);
                    (id.clone(), (p.x, p.y))
                })
                .collect();
            let mut a = self.finish(rel, BTreeMap::new(), centre);
            a.radius = Some(round(r));
            a
        };
        let mut order = ids.clone();
        if crossings {
            // first by the angle of their placed neighbours outside, then the rest in the gaps, in the order given
            let set: HashSet<&str> = ids.iter().map(String::as_str).collect();
            let mut pull: HashMap<&str, (f64, f64)> = HashMap::new();
            for e in self.shape.edges() {
                if !placement::drawn_always(&e.kind) {
                    continue;
                }
                for (a, b) in [(&e.from, &e.to), (&e.to, &e.from)] {
                    if set.contains(a.as_str())
                        && b != hub
                        && !set.contains(b.as_str())
                        && let Some(p) = self.pos(b)
                    {
                        let s = pull.entry(a.as_str()).or_insert((0.0, 0.0));
                        s.0 += p.x - centre.0;
                        s.1 += p.y - centre.1;
                    }
                }
            }
            let slot_angles: Vec<f64> = (0..n).map(angle).collect();
            let mut taken = vec![None::<String>; n];
            let mut pulled: Vec<(&str, f64)> = ids
                .iter()
                .filter_map(|id| pull.get(id.as_str()).map(|v| (id.as_str(), v.1.atan2(v.0))))
                .collect();
            pulled.sort_by(|a, b| a.1.total_cmp(&b.1));
            for (id, want) in pulled {
                let best = (0..n)
                    .filter(|i| taken[*i].is_none())
                    .min_by(|a, b| {
                        let d = |i: usize| {
                            let x = (slot_angles[i] - want).rem_euclid(std::f64::consts::TAU);
                            x.min(std::f64::consts::TAU - x)
                        };
                        d(*a).total_cmp(&d(*b))
                    })
                    .expect("as many slots as nodes");
                taken[best] = Some(id.to_string());
            }
            let mut rest = ids.iter().filter(|id| !pull.contains_key(id.as_str()));
            for t in taken.iter_mut() {
                if t.is_none() {
                    *t = rest.next().cloned();
                }
            }
            order = taken.into_iter().flatten().collect();
            let mut best_a = build(&order);
            let mut best_n = self.crossings_of(&order, &best_a);
            let mut improved = best_n > 0;
            let mut rounds = 0;
            while improved && rounds < 4 {
                improved = false;
                rounds += 1;
                for i in 0..n {
                    let j = (i + 1) % n;
                    if i == j || (!full && j == 0) {
                        continue;
                    }
                    let mut t = order.clone();
                    t.swap(i, j);
                    let a = build(&t);
                    let c = self.crossings_of(&t, &a);
                    if c < best_n {
                        best_n = c;
                        order = t;
                        best_a = a;
                        improved = true;
                    }
                }
            }
            return Ok(best_a);
        }
        Ok(build(&order))
    }
}

fn round(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracker::{Edge, Graph, Node};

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

    fn req(pattern: Pattern, ids: &[&str]) -> Request {
        Request {
            pattern,
            ids: ids.iter().map(|s| s.to_string()).collect(),
            rows: vec![],
            groups: vec![],
            roots: vec![],
            spine: vec![],
            hub: None,
            arc: None,
            direction: None,
            gap: GAP,
            layer_gap: LAYER_GAP,
            crossings: None,
            at: Some((0.0, 0.0)),
        }
    }

    /// A chain c -> b -> a (c waits on b, b on a) and d waiting on a, under parent p
    fn chain() -> Graph {
        let mut nodes = vec![node("p", "epic", None)];
        for id in ["a", "b", "c", "d"] {
            nodes.push(node(id, "task", Some("p")));
        }
        let mut edges: Vec<Edge> = ["a", "b", "c", "d"]
            .iter()
            .map(|id| edge(id, "p", "parent-child"))
            .collect();
        edges.push(edge("b", "a", "blocks"));
        edges.push(edge("c", "b", "blocks"));
        edges.push(edge("d", "a", "blocks"));
        Graph { nodes, edges }
    }

    fn no_overlaps(shape: &Shape, layout: &Layout, a: &Arrangement) {
        let ids: Vec<String> = a.positions.keys().cloned().collect();
        let l = preview(layout, a);
        let c = placement::checks(shape, &l, &ids);
        assert!(c.overlaps.is_empty(), "overlaps: {:?}", c.overlaps);
    }

    #[test]
    fn timeline_puts_blockers_first() {
        let g = chain();
        let shape = Shape::new(&g);
        let layout = Layout::default();
        let a = arrange(
            &shape,
            &layout,
            &req(Pattern::Timeline, &["a", "b", "c", "d"]),
        )
        .unwrap();
        let x = |id: &str| a.positions[id].x;
        assert!(x("a") < x("b") && x("b") < x("c"));
        assert_eq!(x("b"), x("d"), "parallel steps share a column");
        let b = a.bounds.unwrap();
        assert_eq!((b.x0, b.y0), (0.0, 0.0), "anchored at `at`");
        no_overlaps(&shape, &layout, &a);
    }

    #[test]
    fn layered_routes_edges_that_skip_a_layer() {
        let mut g = chain();
        g.edges.push(edge("c", "a", "blocks"));
        let shape = Shape::new(&g);
        let layout = Layout::default();
        let a = arrange(
            &shape,
            &layout,
            &req(Pattern::Layered, &["a", "b", "c", "d"]),
        )
        .unwrap();
        let r = &a.routes["c a"];
        assert_eq!(r.len(), 1, "one bend in the layer of b");
        assert_eq!(r[0].x, a.positions["b"].x);
        assert_ne!(r[0].y, a.positions["b"].y);
        no_overlaps(&shape, &layout, &a);
    }

    #[test]
    fn layered_cuts_cycles() {
        let mut g = chain();
        g.edges.push(edge("a", "c", "blocks"));
        let shape = Shape::new(&g);
        let a = arrange(
            &shape,
            &Layout::default(),
            &req(Pattern::Layered, &["a", "b", "c", "d"]),
        )
        .unwrap();
        assert_eq!(a.positions.len(), 4);
    }

    #[test]
    fn layered_orders_towards_outside_neighbours() {
        // x and y wait on a and b in that order; outside, b's partner sits far up, a's far down
        let nodes = vec![
            node("a", "task", None),
            node("b", "task", None),
            node("x", "task", None),
            node("y", "task", None),
            node("up", "task", None),
            node("down", "task", None),
        ];
        let edges = vec![
            edge("x", "a", "blocks"),
            edge("y", "b", "blocks"),
            edge("a", "down", "blocks"),
            edge("b", "up", "blocks"),
        ];
        let g = Graph { nodes, edges };
        let shape = Shape::new(&g);
        let mut layout = Layout::default();
        for (id, x, y) in [("up", -200.0, -400.0), ("down", -200.0, 400.0)] {
            layout.positions.insert(
                id.into(),
                Position {
                    x,
                    y,
                    pinned: true,
                    auto: false,
                },
            );
        }
        let a = arrange(
            &shape,
            &layout,
            &req(Pattern::Layered, &["a", "b", "x", "y"]),
        )
        .unwrap();
        assert!(
            a.positions["b"].y < a.positions["a"].y,
            "b goes up, towards its partner"
        );
        let ids: Vec<String> = ["a", "b", "x", "y"].iter().map(|s| s.to_string()).collect();
        assert_eq!(
            Ctx {
                shape: &shape,
                layout: &layout,
                gap: GAP,
                layer_gap: LAYER_GAP
            }
            .crossings_of(&ids, &a),
            0
        );
    }

    #[test]
    fn spine_hangs_side_nodes_off_their_step() {
        let mut g = chain();
        g.nodes.push(node("s", "task", Some("p")));
        g.edges.push(edge("s", "b", "blocks"));
        let shape = Shape::new(&g);
        let layout = Layout::default();
        let mut r = req(Pattern::Spine, &["a", "b", "c", "d", "s"]);
        r.direction = Some(Direction::Right);
        let a = arrange(&shape, &layout, &r).unwrap();
        let p = |id: &str| a.positions[id];
        assert_eq!(p("a").y, p("b").y);
        assert_eq!(p("b").y, p("c").y);
        assert!(p("a").x < p("b").x && p("b").x < p("c").x);
        assert_eq!(p("s").x, p("b").x, "beside its step");
        assert_eq!(p("d").x, p("a").x);
        assert!(a.left_out.is_empty());
        no_overlaps(&shape, &layout, &a);
    }

    #[test]
    fn tree_centres_parents_over_children() {
        let g = chain();
        let shape = Shape::new(&g);
        let layout = Layout::default();
        let a = arrange(
            &shape,
            &layout,
            &req(Pattern::Tree, &["p", "a", "b", "c", "d"]),
        )
        .unwrap();
        let p = |id: &str| a.positions[id];
        assert!(p("p").y < p("a").y);
        assert_eq!(p("a").y, p("d").y);
        let mid = (p("a").x + p("d").x) / 2.0;
        assert!((p("p").x - mid).abs() < 0.2);
        no_overlaps(&shape, &layout, &a);
    }

    #[test]
    fn matrix_aligns_columns() {
        let g = chain();
        let shape = Shape::new(&g);
        let layout = Layout::default();
        let mut r = req(Pattern::Matrix, &[]);
        r.rows = vec![
            vec![Some("a".into()), Some("b".into())],
            vec![None, Some("c".into())],
        ];
        let a = arrange(&shape, &layout, &r).unwrap();
        assert_eq!(a.positions["b"].x, a.positions["c"].x);
        assert_eq!(a.positions["a"].y, a.positions["b"].y);
        no_overlaps(&shape, &layout, &a);
    }

    #[test]
    fn clusters_and_lanes_keep_apart() {
        let g = chain();
        let shape = Shape::new(&g);
        let layout = Layout::default();
        let mut r = req(Pattern::Cluster, &[]);
        r.groups = vec![vec!["a".into(), "b".into(), "c".into()], vec!["d".into()]];
        let a = arrange(&shape, &layout, &r).unwrap();
        no_overlaps(&shape, &layout, &a);
        let mut r = req(Pattern::Lanes, &[]);
        r.groups = vec![vec!["a".into(), "b".into()], vec!["c".into(), "d".into()]];
        let a = arrange(&shape, &layout, &r).unwrap();
        assert_eq!(
            a.positions["b"].x, a.positions["d"].x,
            "columns span the lanes"
        );
        assert!(a.positions["c"].y > a.positions["a"].y);
        no_overlaps(&shape, &layout, &a);
    }

    #[test]
    fn hub_ring_keeps_gaps() {
        let mut nodes = vec![node("h", "feature", None)];
        let mut edges = vec![];
        for i in 0..12 {
            let id = format!("l{i}");
            nodes.push(node(&id, "task", Some("h")));
            edges.push(edge(&id, "h", "parent-child"));
        }
        let mut g = Graph { nodes, edges };
        g.nodes[0].parent = Some("top".into());
        g.nodes.push(node("top", "epic", None));
        let shape = Shape::new(&g);
        let mut layout = Layout::default();
        layout.positions.insert(
            "h".into(),
            Position {
                x: 100.0,
                y: 100.0,
                pinned: true,
                auto: false,
            },
        );
        let ids: Vec<&str> = (0..12)
            .map(|i| Box::leak(format!("l{i}").into_boxed_str()) as &str)
            .collect();
        let mut r = req(Pattern::Hub, &ids);
        r.hub = Some("h".into());
        r.at = None;
        let a = arrange(&shape, &layout, &r).unwrap();
        assert!(a.radius.unwrap() > 50.0);
        no_overlaps(&shape, &layout, &a);
        let mut r2 = req(Pattern::Hub, &ids);
        r2.hub = Some("h".into());
        r2.at = None;
        r2.arc = Some((90.0, 270.0));
        let b = arrange(&shape, &layout, &r2).unwrap();
        assert!(
            b.positions.values().all(|p| p.x <= 100.1),
            "a half ring on the left"
        );
        no_overlaps(&shape, &layout, &b);
    }

    #[test]
    fn decisions_go_in_a_column_beside_their_work() {
        let mut g = chain();
        g.nodes.push(node("q1", "decision", Some("a")));
        g.nodes.push(node("q2", "decision", Some("b")));
        let shape = Shape::new(&g);
        let mut layout = Layout::default();
        for (id, y) in [("a", 0.0), ("b", 4.0)] {
            layout.positions.insert(
                id.into(),
                Position {
                    x: 0.0,
                    y,
                    pinned: true,
                    auto: false,
                },
            );
        }
        let mut r = req(Pattern::Decisions, &["q1", "q2"]);
        r.at = None;
        let a = arrange(&shape, &layout, &r).unwrap();
        assert_eq!(a.positions["q1"].x, a.positions["q2"].x);
        assert!(a.positions["q1"].x > 30.0);
        assert!(a.positions["q2"].y > a.positions["q1"].y);
        no_overlaps(&shape, &layout, &a);
    }
}
