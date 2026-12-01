//! Project bases (aim-fal.46): the root of a tree with children is drawn as a base under its descendants instead of
//! as a box they hang off. A base is a smooth shape round the outlines of the nodes on it, `MARGIN` out from them,
//! following their dents. The core works the shapes out from the positions (never stored), and serves them to the
//! view (`GET /api/bases`), the render and the push.
//!
//! The push: when a project grows into its neighbours (a place or move changed its base), the neighbours it now
//! comes too close to move away whole, just far enough, and push in turn. The growing project never moves; every
//! other unit (a base, or a root without children) moves at most once per push.
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};

use serde::Serialize;

use crate::placement::{CLEARANCE, Shape};
use crate::serve::{Layout, Position};

/// Space between the outlines of a project's nodes and the edge of its base, in layout units
pub const MARGIN: f64 = 30.0;
/// The least space between two bases, or a base and a node that isn't on it
pub const GAP: f64 = 10.0;

/// A point in layout units
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Pt {
    pub x: f64,
    pub y: f64,
}

/// A node's outline: centre and half extents
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub cx: f64,
    pub cy: f64,
    pub hw: f64,
    pub hh: f64,
}

/// The projects of a graph: each root with children, and every node below it, in graph order
pub fn projects(shape: &Shape) -> Vec<(String, Vec<String>)> {
    let mut out = Vec::new();
    for id in shape.ids() {
        if shape.is_base(id) {
            let members: Vec<String> = shape.subtree(id).into_iter().filter(|m| m != id).collect();
            out.push((id.to_string(), members));
        }
    }
    out
}

/// The outlines a base goes round: the placed nodes on it, or the root's own box while none of them is placed
pub fn member_rects(shape: &Shape, layout: &Layout, root: &str, members: &[String]) -> Vec<Rect> {
    let rect = |id: &str| {
        let p = layout.positions.get(id).filter(|p| p.is_valid())?;
        let (w, h) = shape.size(id);
        Some(Rect {
            cx: p.x,
            cy: p.y,
            hw: w / 2.0,
            hh: h / 2.0,
        })
    };
    let rects: Vec<Rect> = members.iter().filter_map(|m| rect(m)).collect();
    if rects.is_empty() {
        rect(root).into_iter().collect()
    } else {
        rects
    }
}

/// One base as `GET /api/bases` serves it
#[derive(Debug, Clone, Serialize)]
pub struct Base {
    /// The root issue
    pub id: String,
    pub title: String,
    /// The outline, a closed polygon smooth enough to draw as is, as `[x, y]` pairs
    pub outline: Vec<[f64; 2]>,
    /// How many nodes are on it (placed descendants)
    pub nodes: usize,
    /// The idea is collapsed (aim-fal.55): the view draws this node in place of the base and the nodes on it
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collapsed: Option<Collapsed>,
}

/// A collapsed idea as one node (aim-fal.55): its centre and its full width and height, in layout units
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Collapsed {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Where a collapsed idea's node sits: in the middle of the outlines its base goes round, so it stays where the
/// project was and the project opens round it. None for an idea that isn't collapsed.
pub fn collapsed_node(shape: &Shape, root: &str, rects: &[Rect]) -> Option<Collapsed> {
    if !shape.is_collapsed(root) || rects.is_empty() {
        return None;
    }
    let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for r in rects {
        x0 = x0.min(r.cx - r.hw);
        y0 = y0.min(r.cy - r.hh);
        x1 = x1.max(r.cx + r.hw);
        y1 = y1.max(r.cy + r.hh);
    }
    let (width, height) = shape.size(root);
    Some(Collapsed {
        x: round((x0 + x1) / 2.0),
        y: round((y0 + y1) / 2.0),
        width,
        height,
    })
}

/// Every base of the graph, in graph order
pub fn bases(shape: &Shape, layout: &Layout) -> Vec<Base> {
    projects(shape)
        .into_iter()
        .filter_map(|(root, members)| {
            let rects = member_rects(shape, layout, &root, &members);
            if rects.is_empty() {
                return None;
            }
            let o = outline(&rects);
            let nodes = members
                .iter()
                .filter(|m| layout.positions.get(*m).is_some_and(|p| p.is_valid()))
                .count();
            Some(Base {
                title: shape.title(&root).to_string(),
                collapsed: collapsed_node(shape, &root, &rects),
                id: root,
                outline: o.drawn.iter().map(|p| [round(p.x), round(p.y)]).collect(),
                nodes,
            })
        })
        .collect()
}

/// A base outline: the smooth one the view draws, and a coarser one for the push tests
#[derive(Debug, Clone)]
pub struct Outline {
    pub drawn: Vec<Pt>,
    pub coarse: Vec<Pt>,
}

/// The outline round some node outlines, from a cache of recent ones
pub fn outline(rects: &[Rect]) -> Arc<Outline> {
    static CACHE: OnceLock<Mutex<HashMap<Vec<i64>, Arc<Outline>>>> = OnceLock::new();
    let key: Vec<i64> = rects
        .iter()
        .flat_map(|r| [r.cx, r.cy, r.hw, r.hh])
        .map(|v| (v * 10.0).round() as i64)
        .collect();
    let cache = CACHE.get_or_init(Mutex::default);
    if let Some(o) = cache.lock().expect("outline cache").get(&key) {
        return o.clone();
    }
    let o = Arc::new(compute_outline(rects));
    let mut c = cache.lock().expect("outline cache");
    if c.len() > 4000 {
        c.clear();
    }
    c.insert(key, o.clone());
    o
}

/// How far a node's blob reaches, as a multiple of its ellipse (box plus margin): blobs of nodes nearer than about
/// this blend into one shape, swelling between them; farther apart, a neck joins them
const BLEND: f64 = 1.7;
/// Half the width of a neck between groups of nodes too far apart to blend
const NECK: f64 = 24.0;
/// How far a neck bows to the side, as a share of its length, and at most; and how much narrower it gets in its middle
const BEND: f64 = 0.12;
const MAX_BEND: f64 = 90.0;
const WAIST: f64 = 0.3;
/// The finest grid cell, and the most cells along a side
const CELL: f64 = 4.0;
const MAX_SIDE: f64 = 700.0;
/// Spacing of the points of the drawn outline and of the coarse one the push tests, in layout units
const DRAWN_STEP: f64 = 5.0;
const COARSE_STEP: f64 = 12.0;

/// The blob kernel over a squared normalised distance: 1 at the centre, 0 from `BLEND` on, smooth in between
fn kernel(r2: f64) -> f64 {
    let t = 1.0 - r2 / (BLEND * BLEND);
    if t > 0.0 { t * t } else { 0.0 }
}

/// The outline as an iso line of a blended field (Anders, 2026-11-29: no straight lines, organic): each node adds an
/// elliptical blob, its box grown by the margin, so a lone node gets the margin all round and its base is an ellipse;
/// near nodes blend into one shape that bulges round each node and dips between them, filling narrow gaps. Groups
/// too far apart to blend are joined by necks along the shortest links between them (a spanning tree), so a base is
/// always one shape and never a hull.
fn compute_outline(rects: &[Rect]) -> Outline {
    let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    let mut half = 0.0f64;
    for r in rects {
        x0 = x0.min(r.cx - r.hw);
        y0 = y0.min(r.cy - r.hh);
        x1 = x1.max(r.cx + r.hw);
        y1 = y1.max(r.cy + r.hh);
        half = half.max(r.hw).max(r.hh);
    }
    let pad = BLEND * (half + MARGIN);
    let cell = CELL.max(((x1 - x0).max(y1 - y0) + 2.0 * pad) / MAX_SIDE);
    // two cells of outside round the padded area, so every contour closes
    let ox = x0 - pad - 2.0 * cell;
    let oy = y0 - pad - 2.0 * cell;
    let nx = (((x1 - x0) + 2.0 * pad) / cell).ceil() as usize + 5;
    let ny = (((y1 - y0) + 2.0 * pad) / cell).ceil() as usize + 5;
    let threshold = kernel(1.0);
    let mut field = vec![-threshold; nx * ny];
    let span = |lo: f64, hi: f64, n: usize, o: f64| {
        let a = ((lo - o) / cell).floor().max(0.0) as usize;
        let b = (((hi - o) / cell).ceil().max(0.0) as usize).min(n - 1);
        (a, b)
    };
    for r in rects {
        let (a, b) = (r.hw + MARGIN, r.hh + MARGIN);
        let (i0, i1) = span(r.cx - BLEND * a, r.cx + BLEND * a, nx, ox);
        let (j0, j1) = span(r.cy - BLEND * b, r.cy + BLEND * b, ny, oy);
        for j in j0..=j1 {
            let dy = (oy + j as f64 * cell - r.cy) / b;
            for i in i0..=i1 {
                let dx = (ox + i as f64 * cell - r.cx) / a;
                field[j * nx + i] += kernel(dx * dx + dy * dy);
            }
        }
    }
    // necks between groups that didn't blend, until it is one shape
    for _ in 0..4 {
        let (label, n) = labels(&field, nx, ny);
        if n <= 1 {
            break;
        }
        let group = |r: &Rect| {
            let i = (((r.cx - ox) / cell).round() as usize).min(nx - 1);
            let j = (((r.cy - oy) / cell).round() as usize).min(ny - 1);
            label[j * nx + i]
        };
        let groups: Vec<i32> = rects.iter().map(group).collect();
        for (k, (p, q)) in spanning_links(rects, &groups).into_iter().enumerate() {
            // A neck curves a little to one side (alternating), and narrows towards its middle before widening
            // again (Anders, 2026-11-29): a quadratic curve between the two nodes, its half width NECK at the ends
            // and NECK * (1 - WAIST) in the middle
            let (a, b) = (
                Pt {
                    x: rects[p].cx,
                    y: rects[p].cy,
                },
                Pt {
                    x: rects[q].cx,
                    y: rects[q].cy,
                },
            );
            let len = dist2(a, b).sqrt().max(1.0);
            let bend = (BEND * len).min(MAX_BEND) * if k % 2 == 0 { 1.0 } else { -1.0 };
            let c = Pt {
                x: (a.x + b.x) / 2.0 - (b.y - a.y) / len * bend,
                y: (a.y + b.y) / 2.0 + (b.x - a.x) / len * bend,
            };
            let n = ((len / 6.0).ceil() as usize).max(8);
            let samples: Vec<(Pt, f64)> = (0..=n)
                .map(|s| {
                    let t = s as f64 / n as f64;
                    let u = 1.0 - t;
                    let pt = Pt {
                        x: u * u * a.x + 2.0 * u * t * c.x + t * t * b.x,
                        y: u * u * a.y + 2.0 * u * t * c.y + t * t * b.y,
                    };
                    let half = NECK * (1.0 - WAIST * (std::f64::consts::PI * t).sin());
                    (pt, half * half)
                })
                .collect();
            let reach = BLEND * NECK;
            let (lx, hx) = (a.x.min(b.x).min(c.x), a.x.max(b.x).max(c.x));
            let (ly, hy) = (a.y.min(b.y).min(c.y), a.y.max(b.y).max(c.y));
            let (i0, i1) = span(lx - reach, hx + reach, nx, ox);
            let (j0, j1) = span(ly - reach, hy + reach, ny, oy);
            for j in j0..=j1 {
                for i in i0..=i1 {
                    let pt = Pt {
                        x: ox + i as f64 * cell,
                        y: oy + j as f64 * cell,
                    };
                    let r2 = samples
                        .iter()
                        .map(|(sp, h2)| dist2(pt, *sp) / h2)
                        .fold(f64::INFINITY, f64::min);
                    field[j * nx + i] += kernel(r2);
                }
            }
        }
    }
    let loops = contours(&field, nx, ny);
    let Some(best) = loops
        .into_iter()
        .max_by(|a, b| area(a).abs().total_cmp(&area(b).abs()))
    else {
        let hull = rounded_hull(rects, MARGIN);
        return Outline {
            drawn: hull.clone(),
            coarse: hull,
        };
    };
    let pts: Vec<Pt> = best
        .iter()
        .map(|&(i, j)| Pt {
            x: ox + i * cell,
            y: oy + j * cell,
        })
        .collect();
    // even spacing, then a light smoothing pass for the grid's steps
    let drawn = smooth(&resample(&pts, DRAWN_STEP.max(cell)), 2);
    let coarse = resample(&drawn, COARSE_STEP.max(cell * 2.0));
    Outline {
        drawn: orient(drawn),
        coarse: orient(coarse),
    }
}

/// The links that join every group of nodes to the rest: a spanning tree over the groups (Prim), each link between
/// the closest pair of node centres of two groups. Nodes in no group (label -1) count as a group of their own each.
fn spanning_links(rects: &[Rect], groups: &[i32]) -> Vec<(usize, usize)> {
    let mut ids: Vec<i32> = Vec::new();
    for (k, &g) in groups.iter().enumerate() {
        let g = if g < 0 { -(k as i32) - 2 } else { g };
        if !ids.contains(&g) {
            ids.push(g);
        }
    }
    let gid = |k: usize| {
        if groups[k] < 0 {
            -(k as i32) - 2
        } else {
            groups[k]
        }
    };
    let mut joined: HashSet<i32> = HashSet::from([ids[0]]);
    let mut out = Vec::new();
    while joined.len() < ids.len() {
        let mut best: Option<(f64, usize, usize)> = None;
        for p in 0..rects.len() {
            if !joined.contains(&gid(p)) {
                continue;
            }
            for q in 0..rects.len() {
                if joined.contains(&gid(q)) {
                    continue;
                }
                let d = (rects[p].cx - rects[q].cx).powi(2) + (rects[p].cy - rects[q].cy).powi(2);
                if best.is_none_or(|b| d < b.0) {
                    best = Some((d, p, q));
                }
            }
        }
        let Some((_, p, q)) = best else { break };
        joined.insert(gid(q));
        out.push((p, q));
    }
    out
}

/// Points along a closed ring at even spacing `step`
fn resample(ring: &[Pt], step: f64) -> Vec<Pt> {
    let n = ring.len();
    if n < 3 {
        return ring.to_vec();
    }
    let total: f64 = (0..n)
        .map(|k| dist2(ring[k], ring[(k + 1) % n]).sqrt())
        .sum();
    let count = ((total / step).round() as usize).max(12);
    let step = total / count as f64;
    let mut out = Vec::with_capacity(count);
    let (mut target, mut acc) = (0.0, 0.0);
    for k in 0..n {
        let (a, b) = (ring[k], ring[(k + 1) % n]);
        let len = dist2(a, b).sqrt();
        while target <= acc + len && out.len() < count {
            let t = if len > 0.0 { (target - acc) / len } else { 0.0 };
            out.push(Pt {
                x: a.x + t * (b.x - a.x),
                y: a.y + t * (b.y - a.y),
            });
            target += step;
        }
        acc += len;
    }
    out
}

/// Averages each point of a closed ring with its neighbours (1 2 1), `rounds` times
fn smooth(ring: &[Pt], rounds: usize) -> Vec<Pt> {
    let mut cur = ring.to_vec();
    let n = cur.len();
    for _ in 0..rounds {
        cur = (0..n)
            .map(|k| {
                let (a, b, c) = (cur[(k + n - 1) % n], cur[k], cur[(k + 1) % n]);
                Pt {
                    x: (a.x + 2.0 * b.x + c.x) / 4.0,
                    y: (a.y + 2.0 * b.y + c.y) / 4.0,
                }
            })
            .collect();
    }
    cur
}

/// The 4-connected groups of cells with `field > 0`: a label per cell (-1 outside) and how many groups
fn labels(field: &[f64], nx: usize, ny: usize) -> (Vec<i32>, usize) {
    let mut label = vec![-1i32; field.len()];
    let mut count = 0usize;
    let mut stack = Vec::new();
    for start in 0..field.len() {
        if label[start] >= 0 || field[start] <= 0.0 {
            continue;
        }
        let id = count as i32;
        count += 1;
        label[start] = id;
        stack.push(start);
        while let Some(c) = stack.pop() {
            let (i, j) = (c % nx, c / nx);
            let mut visit = |n: usize| {
                if label[n] < 0 && field[n] > 0.0 {
                    label[n] = id;
                    stack.push(n);
                }
            };
            if i > 0 {
                visit(c - 1);
            }
            if i + 1 < nx {
                visit(c + 1);
            }
            if j > 0 {
                visit(c - nx);
            }
            if j + 1 < ny {
                visit(c + nx);
            }
        }
    }
    (label, count)
}

/// The closed contours of `field = 0` (marching squares over the cell centres), in cell coordinates
fn contours(field: &[f64], nx: usize, ny: usize) -> Vec<Vec<(f64, f64)>> {
    // An edge of the grid: horizontal from (i, j) to (i + 1, j), or vertical from (i, j) to (i, j + 1)
    #[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
    enum E {
        H(usize, usize),
        V(usize, usize),
    }
    let at = |i: usize, j: usize| field[j * nx + i];
    let point = |e: E| -> (f64, f64) {
        let (a, b, ia, ja, horizontal) = match e {
            E::H(i, j) => (at(i, j), at(i + 1, j), i, j, true),
            E::V(i, j) => (at(i, j), at(i, j + 1), i, j, false),
        };
        let t = if (a - b).abs() < 1e-12 {
            0.5
        } else {
            a / (a - b)
        };
        let t = t.clamp(0.0, 1.0);
        if horizontal {
            (ia as f64 + t, ja as f64)
        } else {
            (ia as f64, ja as f64 + t)
        }
    };
    let mut links: BTreeMap<E, Vec<E>> = BTreeMap::new();
    let mut link = |a: E, b: E| {
        links.entry(a).or_default().push(b);
        links.entry(b).or_default().push(a);
    };
    for j in 0..ny - 1 {
        for i in 0..nx - 1 {
            let (a, b, c, d) = (at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1));
            let case = (a > 0.0) as u8
                | ((b > 0.0) as u8) << 1
                | ((c > 0.0) as u8) << 2
                | ((d > 0.0) as u8) << 3;
            let (top, right, bottom, left) =
                (E::H(i, j), E::V(i + 1, j), E::H(i, j + 1), E::V(i, j));
            let centre = (a + b + c + d) / 4.0 > 0.0;
            match case {
                1 | 14 => link(left, top),
                2 | 13 => link(top, right),
                3 | 12 => link(left, right),
                4 | 11 => link(right, bottom),
                6 | 9 => link(top, bottom),
                7 | 8 => link(left, bottom),
                5 if centre => {
                    link(top, right);
                    link(bottom, left);
                }
                5 => {
                    link(left, top);
                    link(right, bottom);
                }
                10 if centre => {
                    link(left, top);
                    link(right, bottom);
                }
                10 => {
                    link(top, right);
                    link(bottom, left);
                }
                _ => {}
            }
        }
    }
    let mut used: HashSet<E> = HashSet::new();
    let mut out = Vec::new();
    for &start in links.keys() {
        if used.contains(&start) {
            continue;
        }
        let mut ring = vec![point(start)];
        used.insert(start);
        let mut prev = start;
        let mut cur = match links[&start].first() {
            Some(&n) => n,
            None => continue,
        };
        while cur != start {
            if !used.insert(cur) {
                break;
            }
            ring.push(point(cur));
            let next = links[&cur]
                .iter()
                .copied()
                .find(|&n| n != prev && (n == start || !used.contains(&n)));
            match next {
                Some(n) => {
                    prev = cur;
                    cur = n;
                }
                None => break,
            }
        }
        if ring.len() >= 3 {
            out.push(ring);
        }
    }
    out
}

/// The signed area of a polygon (shoelace)
fn area<P: Copy + Into<(f64, f64)>>(ring: &[P]) -> f64 {
    let n = ring.len();
    (0..n)
        .map(|k| {
            let (x0, y0) = ring[k].into();
            let (x1, y1) = ring[(k + 1) % n].into();
            x0 * y1 - x1 * y0
        })
        .sum::<f64>()
        / 2.0
}

impl From<Pt> for (f64, f64) {
    fn from(p: Pt) -> Self {
        (p.x, p.y)
    }
}

/// The same polygon, clockwise on screen (positive shoelace area with y downwards)
fn orient(mut ring: Vec<Pt>) -> Vec<Pt> {
    if area(&ring) < 0.0 {
        ring.reverse();
    }
    ring
}

/// The convex hull of the outlines, grown by `by` with rounded corners
fn rounded_hull(rects: &[Rect], by: f64) -> Vec<Pt> {
    let mut pts = Vec::new();
    for r in rects {
        for (sx, sy) in [(-1.0, -1.0), (1.0, -1.0), (1.0, 1.0), (-1.0, 1.0)] {
            for k in 0..8 {
                let a = k as f64 * std::f64::consts::TAU / 8.0;
                pts.push(Pt {
                    x: r.cx + sx * r.hw + by * a.cos(),
                    y: r.cy + sy * r.hh + by * a.sin(),
                });
            }
        }
    }
    hull(&pts)
}

/// The convex hull of some points (monotone chain), clockwise on screen
pub fn hull(points: &[Pt]) -> Vec<Pt> {
    let mut p = points.to_vec();
    p.sort_by(|a, b| a.x.total_cmp(&b.x).then(a.y.total_cmp(&b.y)));
    p.dedup_by(|a, b| a.x == b.x && a.y == b.y);
    if p.len() < 3 {
        return p;
    }
    let turn = |o: Pt, a: Pt, b: Pt| (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    let mut lower: Vec<Pt> = Vec::new();
    for &q in &p {
        while lower.len() >= 2 && turn(lower[lower.len() - 2], lower[lower.len() - 1], q) <= 0.0 {
            lower.pop();
        }
        lower.push(q);
    }
    let mut upper: Vec<Pt> = Vec::new();
    for &q in p.iter().rev() {
        while upper.len() >= 2 && turn(upper[upper.len() - 2], upper[upper.len() - 1], q) <= 0.0 {
            upper.pop();
        }
        upper.push(q);
    }
    lower.pop();
    upper.pop();
    lower.extend(upper);
    orient(lower)
}

fn dist2(a: Pt, b: Pt) -> f64 {
    (a.x - b.x).powi(2) + (a.y - b.y).powi(2)
}

/// Squared distance from `p` to the segment `a`-`b`
fn seg_dist2(p: Pt, a: Pt, b: Pt) -> f64 {
    let (dx, dy) = (b.x - a.x, b.y - a.y);
    let l = dx * dx + dy * dy;
    let t = if l == 0.0 {
        0.0
    } else {
        (((p.x - a.x) * dx + (p.y - a.y) * dy) / l).clamp(0.0, 1.0)
    };
    dist2(
        p,
        Pt {
            x: a.x + t * dx,
            y: a.y + t * dy,
        },
    )
}

fn segs_cross(a: Pt, b: Pt, c: Pt, d: Pt) -> bool {
    let o = |p: Pt, q: Pt, r: Pt| (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    let (d1, d2, d3, d4) = (o(c, d, a), o(c, d, b), o(a, b, c), o(a, b, d));
    ((d1 > 0.0) != (d2 > 0.0)) && ((d3 > 0.0) != (d4 > 0.0))
}

/// Whether an open path runs into the polygon: a point of it inside, or a segment of it across the outline
pub fn path_enters(path: &[Pt], ring: &[Pt]) -> bool {
    let n = ring.len();
    if n < 3 || path.is_empty() {
        return false;
    }
    path.iter().any(|&p| inside(p, ring))
        || path
            .windows(2)
            .any(|s| (0..n).any(|i| segs_cross(s[0], s[1], ring[i], ring[(i + 1) % n])))
}

/// Whether `p` lies inside the polygon (even-odd)
pub fn inside(p: Pt, ring: &[Pt]) -> bool {
    let n = ring.len();
    let mut c = false;
    let mut j = n.wrapping_sub(1);
    for i in 0..n {
        let (a, b) = (ring[i], ring[j]);
        if (a.y > p.y) != (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x {
            c = !c;
        }
        j = i;
    }
    c
}

/// The distance between two polygons' outlines; zero when they overlap or one holds the other
pub fn distance(a: &[Pt], b: &[Pt]) -> f64 {
    if a.is_empty() || b.is_empty() {
        return f64::INFINITY;
    }
    if inside(a[0], b) || inside(b[0], a) {
        return 0.0;
    }
    let mut best = f64::INFINITY;
    let (na, nb) = (a.len(), b.len());
    for i in 0..na {
        let (p, q) = (a[i], a[(i + 1) % na]);
        for j in 0..nb {
            let (r, s) = (b[j], b[(j + 1) % nb]);
            if segs_cross(p, q, r, s) {
                return 0.0;
            }
            best = best.min(seg_dist2(p, r, s)).min(seg_dist2(r, p, q));
        }
    }
    best.sqrt()
}

/// Whether two polygons come closer than `gap` (`gap` > 0)
fn too_close(a: &[Pt], ab: &Bounds, b: &[Pt], bb: &Bounds, gap: f64) -> bool {
    if ab.x0 - gap > bb.x1 || bb.x0 - gap > ab.x1 || ab.y0 - gap > bb.y1 || bb.y0 - gap > ab.y1 {
        return false;
    }
    distance(a, b) < gap
}

/// The axis-aligned bounds of a polygon
#[derive(Debug, Clone, Copy)]
struct Bounds {
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
}

impl Bounds {
    fn of(ring: &[Pt]) -> Self {
        ring.iter().fold(
            Bounds {
                x0: f64::MAX,
                y0: f64::MAX,
                x1: f64::MIN,
                y1: f64::MIN,
            },
            |b, p| Bounds {
                x0: b.x0.min(p.x),
                y0: b.y0.min(p.y),
                x1: b.x1.max(p.x),
                y1: b.y1.max(p.y),
            },
        )
    }

    fn shifted(&self, dx: f64, dy: f64) -> Self {
        Bounds {
            x0: self.x0 + dx,
            y0: self.y0 + dy,
            x1: self.x1 + dx,
            y1: self.y1 + dy,
        }
    }

    fn centre(&self) -> Pt {
        Pt {
            x: (self.x0 + self.x1) / 2.0,
            y: (self.y0 + self.y1) / 2.0,
        }
    }

    fn diagonal(&self) -> f64 {
        (self.x1 - self.x0).hypot(self.y1 - self.y0)
    }
}

/// Something the push moves whole: a project (its base, and every node on it with the root), or a root without
/// children (its box)
#[derive(Debug, Clone)]
struct Unit {
    id: String,
    nodes: Vec<String>,
    ring: Vec<Pt>,
    hull: Vec<Pt>,
    bounds: Bounds,
    base: bool,
}

impl Unit {
    fn shifted_ring(&self, dx: f64, dy: f64, use_hull: bool) -> Vec<Pt> {
        let src = if use_hull { &self.hull } else { &self.ring };
        src.iter()
            .map(|p| Pt {
                x: p.x + dx,
                y: p.y + dy,
            })
            .collect()
    }
}

/// The space two units need between them: the clearance of the layout rules between two boxes, `GAP` with a base
fn needed(a: &Unit, b: &Unit) -> f64 {
    if a.base || b.base { GAP } else { CLEARANCE }
}

/// The units of a layout, by ID, in graph order: every project with a placed node, every placed root without children
fn units(shape: &Shape, layout: &Layout) -> Vec<Unit> {
    let mut out = Vec::new();
    for (root, members) in projects(shape) {
        let rects = member_rects(shape, layout, &root, &members);
        if rects.is_empty() {
            continue;
        }
        let o = outline(&rects);
        let ring = o.coarse.clone();
        let mut nodes = vec![root.clone()];
        nodes.extend(members);
        out.push(Unit {
            id: root,
            nodes,
            hull: hull(&ring),
            bounds: Bounds::of(&ring),
            ring,
            base: true,
        });
    }
    for id in shape.ids() {
        if !shape.is_top(id) || shape.is_base(id) {
            continue;
        }
        let Some(p) = layout.positions.get(id).filter(|p| p.is_valid()) else {
            continue;
        };
        let (w, h) = shape.size(id);
        let ring = orient(vec![
            Pt {
                x: p.x - w / 2.0,
                y: p.y - h / 2.0,
            },
            Pt {
                x: p.x + w / 2.0,
                y: p.y - h / 2.0,
            },
            Pt {
                x: p.x + w / 2.0,
                y: p.y + h / 2.0,
            },
            Pt {
                x: p.x - w / 2.0,
                y: p.y + h / 2.0,
            },
        ]);
        out.push(Unit {
            id: id.to_string(),
            nodes: vec![id.to_string()],
            hull: ring.clone(),
            bounds: Bounds::of(&ring),
            ring,
            base: false,
        });
    }
    out
}

/// One unit the push moved
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Pushed {
    /// The root of the project, or the root without children
    pub id: String,
    pub dx: f64,
    pub dy: f64,
    /// How many placed nodes moved with it
    pub nodes: usize,
}

/// Directions a unit may move in, besides straight away from its pusher
const DIRECTIONS: usize = 16;
/// The step of the search along a direction, and how far the search goes beyond the two units' sizes
const STEP: f64 = 6.0;
const REACH: f64 = 1500.0;
/// How much a move off the line straight away from the pusher counts against it: at 45 degrees a move is taken as
/// 15 % longer, at 90 degrees as 50 %
const OFF_LINE: f64 = 0.5;

/// The push after a write that took the layout from `before` to `after` (aim-fal.46): for every project whose base
/// changed, the units its new base comes too close to, that its old base didn't, move away; each moves whole, once,
/// the shortest way that clears it of every unit fixed so far (within 90 degrees of straight away from its pusher,
/// and taken as longer the farther off that line it goes, [`OFF_LINE`]),
/// and pushes in turn. Pairs that were too close before the write stay as they are. The projects that changed never
/// move. Where real shapes give no clear spot within reach (a unit caught in a dent), the search tests on the convex
/// hulls instead. Answers the new positions of the moved nodes and what moved.
pub fn push(
    shape: &Shape,
    before: &Layout,
    after: &Layout,
) -> (BTreeMap<String, Position>, Vec<Pushed>) {
    let mut moves = BTreeMap::new();
    let mut pushed = Vec::new();
    let old = units(shape, before);
    let mut now = units(shape, after);
    let index: HashMap<String, usize> = now
        .iter()
        .enumerate()
        .map(|(k, u)| (u.id.clone(), k))
        .collect();
    let old_ring: HashMap<&str, &Unit> = old.iter().map(|u| (u.id.as_str(), u)).collect();
    // the projects the write changed
    let growing: Vec<usize> = now
        .iter()
        .enumerate()
        .filter(|(_, u)| u.base && old_ring.get(u.id.as_str()).is_none_or(|o| o.ring != u.ring))
        .map(|(k, _)| k)
        .collect();
    if growing.is_empty() {
        return (moves, pushed);
    }
    // pairs too close already before the write, which the push leaves be
    let mut tolerated: HashSet<(usize, usize)> = HashSet::new();
    for a in &old {
        for b in &old {
            if a.id < b.id
                && too_close(&a.ring, &a.bounds, &b.ring, &b.bounds, needed(a, b))
                && let (Some(&ia), Some(&ib)) = (index.get(&a.id), index.get(&b.id))
            {
                tolerated.insert((ia.min(ib), ia.max(ib)));
            }
        }
    }
    let pair = |a: usize, b: usize| (a.min(b), a.max(b));
    let mut fixed: HashSet<usize> = growing.iter().copied().collect();
    let mut queue: VecDeque<usize> = growing.iter().copied().collect();
    while let Some(p) = queue.pop_front() {
        let mut hit: Vec<usize> = (0..now.len())
            .filter(|&u| !fixed.contains(&u) && !tolerated.contains(&pair(u, p)))
            .filter(|&u| {
                let (a, b) = (&now[u], &now[p]);
                too_close(&a.ring, &a.bounds, &b.ring, &b.bounds, needed(a, b))
            })
            .collect();
        let pc = now[p].bounds.centre();
        hit.sort_by(|&a, &b| {
            dist2(now[a].bounds.centre(), pc).total_cmp(&dist2(now[b].bounds.centre(), pc))
        });
        for u in hit {
            let others: Vec<usize> = fixed
                .iter()
                .copied()
                .filter(|&f| !tolerated.contains(&pair(u, f)))
                .collect();
            let shift =
                search(&now, u, p, &others, false).or_else(|| search(&now, u, p, &others, true));
            let Some((dx, dy)) = shift else { continue };
            let unit = &mut now[u];
            for q in unit.ring.iter_mut().chain(unit.hull.iter_mut()) {
                q.x += dx;
                q.y += dy;
            }
            unit.bounds = unit.bounds.shifted(dx, dy);
            let mut count = 0;
            for id in &unit.nodes {
                if let Some(pos) = after.positions.get(id).filter(|p| p.is_valid()) {
                    moves.insert(
                        id.clone(),
                        Position {
                            x: round(pos.x + dx),
                            y: round(pos.y + dy),
                            ..*pos
                        },
                    );
                    count += 1;
                }
            }
            pushed.push(Pushed {
                id: unit.id.clone(),
                dx: round(dx),
                dy: round(dy),
                nodes: count,
            });
            fixed.insert(u);
            queue.push_back(u);
        }
    }
    (moves, pushed)
}

/// The shortest shift that takes unit `u` clear of every unit in `others`, along a direction within 90 degrees of
/// straight away from its pusher `p`; with `use_hull`, the others are taken as their convex hulls
fn search(
    units: &[Unit],
    u: usize,
    p: usize,
    others: &[usize],
    use_hull: bool,
) -> Option<(f64, f64)> {
    let (uc, pc) = (units[u].bounds.centre(), units[p].bounds.centre());
    let (mut ax, mut ay) = (uc.x - pc.x, uc.y - pc.y);
    let l = ax.hypot(ay);
    if l < 1e-9 {
        (ax, ay) = (1.0, 0.0);
    } else {
        (ax, ay) = (ax / l, ay / l);
    }
    let mut dirs = vec![(ax, ay)];
    for k in 0..DIRECTIONS {
        let a = k as f64 * std::f64::consts::TAU / DIRECTIONS as f64;
        let d = (a.cos(), a.sin());
        if d.0 * ax + d.1 * ay >= -1e-9 {
            dirs.push(d);
        }
    }
    let reach = units[u].bounds.diagonal() + units[p].bounds.diagonal() + REACH;
    let clear = |dx: f64, dy: f64| {
        let ring = units[u].shifted_ring(dx, dy, false);
        let b = units[u].bounds.shifted(dx, dy);
        others.iter().all(|&o| {
            let other = &units[o];
            let (oring, ob) = if use_hull {
                (&other.hull, Bounds::of(&other.hull))
            } else {
                (&other.ring, other.bounds)
            };
            !too_close(&ring, &b, oring, &ob, needed(&units[u], other))
        })
    };
    // score: the length of the move, weighed up the farther its direction is off straight away from the pusher, so a
    // unit moves the way the project grows unless another way is clearly shorter (Anders: "if it grows to the right,
    // move everything it would intersect with that much to the right")
    let weight = |dot: f64| 1.0 + OFF_LINE * (1.0 - dot);
    let mut best: Option<(f64, f64, f64)> = None; // score, dx, dy
    for (dx, dy) in dirs {
        let dot = dx * ax + dy * ay;
        let limit = best.map_or(reach, |b| b.0 / weight(dot));
        let mut t = STEP;
        let mut found = None;
        while t <= limit + 1e-9 {
            if clear(dx * t, dy * t) {
                // the first clear spot lies between the last step and this one
                let (mut lo, mut hi) = (t - STEP, t);
                while hi - lo > 0.5 {
                    let mid = (lo + hi) / 2.0;
                    if clear(dx * mid, dy * mid) {
                        hi = mid;
                    } else {
                        lo = mid;
                    }
                }
                found = Some(hi);
                break;
            }
            t += STEP;
        }
        if let Some(t) = found {
            let score = t * weight(dot);
            if best.is_none_or(|b| score < b.0) {
                best = Some((score, dx * t, dy * t));
            }
        }
    }
    best.map(|(_, dx, dy)| (dx, dy))
}

fn round(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracker::{Edge, Graph, Node};

    fn node(id: &str, parent: Option<&str>) -> Node {
        Node {
            id: id.into(),
            title: id.into(),
            kind: "task".into(),
            status: "open".into(),
            priority: 2,
            assignee: None,
            labels: vec![],
            description: None,
            notes: None,
            acceptance: None,
            parent: parent.map(Into::into),
            ready: true,
            blocked: false,
            suggest: None,
        }
    }

    fn graph(nodes: Vec<Node>) -> Graph {
        let edges = nodes
            .iter()
            .filter_map(|n| {
                n.parent.as_ref().map(|p| Edge {
                    from: n.id.clone(),
                    to: p.clone(),
                    kind: "parent-child".into(),
                })
            })
            .collect();
        Graph { nodes, edges }
    }

    fn layout(ps: &[(&str, f64, f64)]) -> Layout {
        let mut l = Layout::default();
        for (id, x, y) in ps {
            l.positions.insert(
                id.to_string(),
                Position {
                    x: *x,
                    y: *y,
                    pinned: true,
                    auto: false,
                },
            );
        }
        l
    }

    #[test]
    fn an_idea_collapses_once_everything_in_it_is_closed() {
        let closed = |mut n: Node| {
            n.status = "closed".into();
            n
        };
        let l = layout(&[("r", 0.0, 0.0), ("a", 0.0, 0.0), ("b", 200.0, 100.0)]);
        // all closed: one node in the middle of the outlines, nothing but the size changes for the push
        let g = graph(vec![
            closed(node("r", None)),
            closed(node("a", Some("r"))),
            closed(node("b", Some("a"))),
        ]);
        let shape = Shape::new(&g);
        assert!(shape.is_collapsed("r"));
        assert_eq!(shape.folded_into("b"), Some("r"));
        assert_eq!(shape.folded_into("r"), None);
        let b = bases(&shape, &l);
        let c = b[0].collapsed.expect("collapsed");
        assert_eq!((c.x, c.y), (100.0, 50.0));
        assert_eq!((c.width, c.height), crate::boxes::collapsed_size("r"));
        // the outline stays the one round the stored positions
        assert!(!b[0].outline.is_empty() && b[0].outline.iter().any(|p| p[0] > 200.0));
        // a new open issue in it expands it again
        let g = graph(vec![
            closed(node("r", None)),
            closed(node("a", Some("r"))),
            closed(node("b", Some("a"))),
            node("c", Some("a")),
        ]);
        let shape = Shape::new(&g);
        assert!(!shape.is_collapsed("r"));
        assert_eq!(shape.folded_into("b"), None);
        assert!(bases(&shape, &l)[0].collapsed.is_none());
        // an open root keeps it open
        let g = graph(vec![node("r", None), closed(node("a", Some("r")))]);
        assert!(!Shape::new(&g).is_collapsed("r"));
    }

    #[test]
    fn a_base_keeps_the_margin_round_its_nodes() {
        let rects = [
            Rect {
                cx: 0.0,
                cy: 0.0,
                hw: 30.0,
                hh: 8.0,
            },
            Rect {
                cx: 100.0,
                cy: 0.0,
                hw: 30.0,
                hh: 8.0,
            },
        ];
        let o = outline(&rects);
        let b = Bounds::of(&o.drawn);
        // margin on every side, within a grid cell or two
        assert!((b.x0 - (-30.0 - MARGIN)).abs() < 6.0, "{b:?}");
        assert!((b.x1 - (130.0 + MARGIN)).abs() < 6.0, "{b:?}");
        assert!((b.y0 - (-8.0 - MARGIN)).abs() < 6.0, "{b:?}");
        assert!((b.y1 - (8.0 + MARGIN)).abs() < 6.0, "{b:?}");
        // the nodes are inside, and the gap between them is filled
        assert!(inside(Pt { x: 50.0, y: 0.0 }, &o.drawn));
        assert!(inside(Pt { x: 0.0, y: 0.0 }, &o.drawn));
    }

    #[test]
    fn a_base_follows_a_dent() {
        // an L of nodes: the base must leave the far corner out
        let mut rects = Vec::new();
        for k in 0..6 {
            rects.push(Rect {
                cx: k as f64 * 90.0,
                cy: 0.0,
                hw: 30.0,
                hh: 8.0,
            });
            rects.push(Rect {
                cx: 0.0,
                cy: k as f64 * 45.0,
                hw: 30.0,
                hh: 8.0,
            });
        }
        let o = outline(&rects);
        assert!(!inside(Pt { x: 400.0, y: 200.0 }, &o.drawn));
        assert!(inside(Pt { x: 400.0, y: 0.0 }, &o.drawn));
    }

    #[test]
    fn far_groups_still_make_one_base() {
        let rects = [
            Rect {
                cx: 0.0,
                cy: 0.0,
                hw: 30.0,
                hh: 8.0,
            },
            Rect {
                cx: 3000.0,
                cy: 0.0,
                hw: 30.0,
                hh: 8.0,
            },
        ];
        let o = outline(&rects);
        // one outline holds both, joined by a neck that bows to one side
        assert!(inside(Pt { x: 0.0, y: 0.0 }, &o.drawn));
        assert!(inside(Pt { x: 3000.0, y: 0.0 }, &o.drawn));
        assert!(
            !inside(Pt { x: 1500.0, y: 0.0 }, &o.drawn) || o.drawn.iter().any(|p| p.y.abs() > 40.0)
        );
    }

    #[test]
    fn a_growing_project_pushes_its_neighbour_just_clear() {
        let g = graph(vec![
            node("a", None),
            node("a.1", Some("a")),
            node("a.2", Some("a")),
            node("b", None),
            node("b.1", Some("b")),
            node("c", None),
        ]);
        let shape = Shape::new(&g);
        let before = layout(&[
            ("a", 0.0, 0.0),
            ("a.1", 0.0, 0.0),
            ("a.2", 0.0, 40.0),
            ("b", 300.0, 0.0),
            ("b.1", 300.0, 0.0),
            ("c", 2000.0, 2000.0),
        ]);
        let base = |l: &Layout, root: &str, members: &[&str]| {
            let m: Vec<String> = members.iter().map(|s| s.to_string()).collect();
            outline(&member_rects(&shape, l, root, &m)).coarse.clone()
        };
        assert!(
            distance(
                &base(&before, "a", &["a.1", "a.2"]),
                &base(&before, "b", &["b.1"])
            ) > GAP
        );
        // a.2 moves right, into b's way
        let mut after = before.clone();
        after.positions.get_mut("a.2").unwrap().x = 200.0;
        let (moves, pushed) = push(&shape, &before, &after);
        assert_eq!(pushed.len(), 1, "{pushed:?}");
        assert_eq!(pushed[0].id, "b");
        assert!(pushed[0].dx > 0.0, "{pushed:?}");
        assert_eq!(pushed[0].nodes, 2);
        // b's root moves along with its node, by the same shift; the far root and a stay
        assert_eq!(moves["b"].x - 300.0, moves["b.1"].x - 300.0);
        assert!(!moves.contains_key("c") && !moves.contains_key("a.1"));
        let mut done = after.clone();
        for (id, p) in &moves {
            done.positions.insert(id.clone(), *p);
        }
        let d = distance(
            &base(&done, "a", &["a.1", "a.2"]),
            &base(&done, "b", &["b.1"]),
        );
        // the pushed base, worked out again at its new place, lies on a shifted grid: a few tenths either way
        assert!((GAP - 0.5..GAP + 4.0).contains(&d), "{d}");
    }

    #[test]
    fn the_push_cascades_once_per_unit_and_leaves_old_overlaps() {
        let g = graph(vec![
            node("a", None),
            node("a.1", Some("a")),
            node("b", None),
            node("b.1", Some("b")),
            node("c", None),
            node("d", None),
            node("d.1", Some("d")),
        ]);
        let shape = Shape::new(&g);
        let before = layout(&[
            ("a", 0.0, 0.0),
            ("a.1", 0.0, 0.0),
            ("b", 170.0, 0.0),
            ("b.1", 170.0, 0.0),
            // a lone root right of b
            ("c", 275.0, 0.0),
            // d overlaps a from the start, below it
            ("d", 0.0, 40.0),
            ("d.1", 0.0, 40.0),
        ]);
        let mut after = before.clone();
        after.positions.get_mut("a.1").unwrap().x = 60.0;
        let (_, pushed) = push(&shape, &before, &after);
        let ids: Vec<&str> = pushed.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["b", "c"], "{pushed:?}");
        assert!(pushed.iter().all(|p| p.dx > 0.0));
    }

    #[test]
    fn moves_that_change_no_base_push_nothing() {
        let g = graph(vec![
            node("a", None),
            node("a.1", Some("a")),
            node("b", None),
        ]);
        let shape = Shape::new(&g);
        let before = layout(&[("a", 0.0, 0.0), ("a.1", 0.0, 0.0), ("b", 40.0, 0.0)]);
        let mut after = before.clone();
        after.positions.get_mut("b").unwrap().x = 10.0;
        let (moves, pushed) = push(&shape, &before, &after);
        assert!(moves.is_empty() && pushed.is_empty());
    }
}
