//! The layout render of the MCP server (docs/contracts.md, section 6): a small schematic PNG of a region, for a placing
//! agent to check its work. IDs, shapes and edges only, no effects: an image costs the agent about one token per
//! 28 × 28 pixels, so it stays small and plain.
use std::collections::HashSet;
use std::fmt::Write as _;

use anyhow::{Context, Result};
use resvg::{tiny_skia, usvg};

use crate::placement::{Region, Shape};
use crate::serve::{Layout, Position};

/// DejaVu Sans, printable ASCII only (assets/README.md)
const FONT: &[u8] = include_bytes!("../assets/DejaVuSans-ascii.ttf");
const FONT_PX: f64 = 10.0;
/// Long edge of the image when the caller doesn't say: 20 tiles of 28 px
pub const DEFAULT_SIZE: u32 = 560;
pub const MIN_SIZE: u32 = 200;
pub const MAX_SIZE: u32 = 1200;
/// A region is never smaller than this on its long edge, in layout units, so one node isn't drawn huge
const MIN_EXTENT: f64 = 200.0;

/// What to draw: the region, and which nodes in it the agent asked about (drawn in full; the rest lighter)
pub struct Render<'a> {
    pub region: Region,
    pub asked: &'a [String],
    /// Long edge in pixels
    pub size: u32,
    /// Node pairs to ring in red
    pub overlaps: &'a [(String, String)],
}

/// The longest prefix ending in `.` or `-` that all IDs share, left out of the labels and named once in a corner
fn common_prefix<'s>(ids: impl IntoIterator<Item = &'s str>) -> String {
    let mut it = ids.into_iter();
    let (Some(first), Some(second)) = (it.next(), it.next()) else {
        // one label needs no shortening
        return String::new();
    };
    let it = std::iter::once(second).chain(it);
    let mut len = first.len();
    for id in it {
        len = len.min(
            first
                .bytes()
                .zip(id.bytes())
                .take_while(|(a, b)| a == b)
                .count(),
        );
    }
    let p = &first[..len];
    match p.rfind(['.', '-']) {
        Some(i) => p[..=i].to_string(),
        None => String::new(),
    }
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// The region squared up to at least MIN_EXTENT and given the image's aspect
fn fit(r: Region, size: u32) -> (Region, u32, u32, f64) {
    let (cx, cy) = ((r.x0 + r.x1) / 2.0, (r.y0 + r.y1) / 2.0);
    let w = (r.x1 - r.x0).max(1.0);
    let h = (r.y1 - r.y0).max(1.0);
    let long = w.max(h).max(MIN_EXTENT);
    let (w, h) = (w.max(long * 0.4), h.max(long * 0.4));
    let scale = size as f64 / long;
    let (pw, ph) = (
        (w * scale).round().max(1.0) as u32,
        (h * scale).round().max(1.0) as u32,
    );
    let r = Region {
        x0: cx - w / 2.0,
        y0: cy - h / 2.0,
        x1: cx + w / 2.0,
        y1: cy + h / 2.0,
    };
    (r, pw, ph, scale)
}

/// The SVG of the render, before rasterising: for tests, and to see what the PNG holds
pub fn svg(shape: &Shape, layout: &Layout, r: &Render) -> (String, u32, u32) {
    let size = r.size.clamp(MIN_SIZE, MAX_SIZE);
    let (region, pw, ph, scale) = fit(r.region, size);
    let to_px = |p: &Position| ((p.x - region.x0) * scale, (p.y - region.y0) * scale);
    let pos = |id: &str| layout.positions.get(id).filter(|p| p.is_valid());
    let margin = 40.0 / scale; // nodes just outside still draw their edges in
    let near = |p: &Position| {
        p.x >= region.x0 - margin
            && p.x <= region.x1 + margin
            && p.y >= region.y0 - margin
            && p.y <= region.y1 + margin
    };
    let asked: HashSet<&str> = r.asked.iter().map(String::as_str).collect();
    let drawn: Vec<&str> = shape.ids().filter(|id| pos(id).is_some_and(near)).collect();
    let drawn_set: HashSet<&str> = drawn.iter().copied().collect();
    let prefix = common_prefix(drawn.iter().copied().filter(|id| asked.contains(id)));
    let ringed: HashSet<&str> = r
        .overlaps
        .iter()
        .flat_map(|(a, b)| [a.as_str(), b.as_str()])
        .collect();

    let mut s = String::new();
    let _ = write!(
        s,
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="{pw}" height="{ph}" viewBox="0 0 {pw} {ph}" font-family="DejaVu Sans" font-size="{FONT_PX}">
<defs><marker id="a" viewBox="0 0 6 6" refX="6" refY="3" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L6 3L0 6z" fill="#333"/></marker></defs>
<rect width="{pw}" height="{ph}" fill="#fff"/>
"##
    );

    // Project bases under everything (aim-fal.46): light grey, the root's ID at the top edge for the asked ones
    for (root, members) in crate::bases::projects(shape) {
        let rects = crate::bases::member_rects(shape, layout, &root, &members);
        if rects.is_empty() {
            continue;
        }
        let o = crate::bases::outline(&rects);
        let ring = &o.drawn;
        let (bx0, bx1) = ring
            .iter()
            .fold((f64::MAX, f64::MIN), |(a, b), p| (a.min(p.x), b.max(p.x)));
        let (by0, by1) = ring
            .iter()
            .fold((f64::MAX, f64::MIN), |(a, b), p| (a.min(p.y), b.max(p.y)));
        if bx1 < region.x0 || bx0 > region.x1 || by1 < region.y0 || by0 > region.y1 {
            continue;
        }
        let points: Vec<String> = ring
            .iter()
            .map(|p| {
                let (x, y) = to_px(&Position {
                    x: p.x,
                    y: p.y,
                    pinned: false,
                    auto: false,
                });
                format!("{x:.1},{y:.1}")
            })
            .collect();
        let _ = writeln!(
            s,
            r##"<polygon points="{}" fill="#eef0f3" stroke="#b8bec8" stroke-width="1"/>"##,
            points.join(" ")
        );
        if asked.contains(root.as_str()) || members.iter().any(|m| asked.contains(m.as_str())) {
            let top = ring
                .iter()
                .min_by(|a, b| a.y.total_cmp(&b.y))
                .expect("a ring has points");
            let (x, y) = to_px(&Position {
                x: top.x,
                y: top.y,
                pinned: false,
                auto: false,
            });
            let label = root.strip_prefix(prefix.as_str()).unwrap_or(&root);
            let _ = writeln!(
                s,
                r##"<text x="{x:.1}" y="{:.1}" text-anchor="middle" fill="#667" stroke="#fff" stroke-width="2.5" paint-order="stroke">base {}</text>"##,
                y + FONT_PX + 2.0,
                esc(label)
            );
        }
    }

    // Edges first, under the nodes; an edge shows when one end is drawn; none at a project root, which is its base
    for e in shape.edges() {
        if !shape.drawn_as_line(&e.from, &e.to) {
            continue;
        }
        // through the route's waypoints, if it has one (aim-fal.23)
        let Some(path) = crate::placement::edge_path(shape, layout, &e.from, &e.to) else {
            continue;
        };
        if !drawn_set.contains(e.from.as_str()) && !drawn_set.contains(e.to.as_str()) {
            continue;
        }
        let mut px: Vec<(f64, f64)> = path.iter().map(to_px).collect();
        // stop at the outline of the far end, so the arrowhead shows
        let n = px.len();
        let ((x1, y1), (x2, y2)) = (px[n - 2], px[n - 1]);
        let len = (x2 - x1).hypot(y2 - y1).max(1e-6);
        let (ux, uy) = ((x2 - x1) / len, (y2 - y1) / len);
        let to_c = pos(&e.to).map(to_px).unwrap_or((x2, y2));
        let (hw, hh) = shape.size(&e.to);
        // an end on a box side (a routed edge, aim-fal.25) is on the outline already; one at the centre is cut there
        let at_centre = (x2 - to_c.0).abs() < 0.01 && (y2 - to_c.1).abs() < 0.01;
        let rb = if at_centre {
            rim_along(hw * scale / 2.0, hh * scale / 2.0, ux, uy).max(2.5)
        } else {
            0.0
        } + 1.0;
        px[n - 1] = (x2 - ux * rb, y2 - uy * rb);
        let points: Vec<String> = px.iter().map(|(x, y)| format!("{x:.1},{y:.1}")).collect();
        let points = points.join(" ");
        let faded = !asked.contains(e.from.as_str()) && !asked.contains(e.to.as_str());
        let op = if faded { 0.35 } else { 1.0 };
        let style = match e.kind.as_str() {
            "parent-child" => r##"stroke="#bbb" stroke-width="1""##.to_string(),
            "blocks" => r##"stroke="#333" stroke-width="1.2" marker-end="url(#a)""##.to_string(),
            _ => r##"stroke="#888" stroke-width="1" stroke-dasharray="3 3""##.to_string(),
        };
        let _ = writeln!(
            s,
            r#"<polyline points="{points}" fill="none" stroke-linejoin="round" {style} opacity="{op}"/>"#
        );
    }

    // Nodes, then their labels on top
    let mut labels = String::new();
    for id in &drawn {
        if shape.is_base(id) {
            continue;
        }
        let p = pos(id).expect("drawn nodes are placed");
        let (x, y) = to_px(p);
        let (w, h) = shape.size(id);
        let (hw, hh) = ((w * scale / 2.0).max(2.5), (h * scale / 2.0).max(2.5));
        let (kind, status) = shape.kind_status(id);
        let fill = match status {
            "closed" => "#ddd",
            "in_progress" => "#5b8def",
            "deferred" => "#f3f3f3",
            _ => "#fff",
        };
        let stroke = if status == "closed" { "#999" } else { "#222" };
        let op = if asked.contains(id) { 1.0 } else { 0.45 };
        let common = format!(r#"fill="{fill}" stroke="{stroke}" opacity="{op}""#);
        // Boxes as the view draws them (aim-fal.25), the border heavier for features and heavier still for epics;
        // decisions as diamonds
        let _ = if kind == "decision" {
            writeln!(
                s,
                r#"<path d="M{x:.1} {:.1}L{:.1} {y:.1}L{x:.1} {:.1}L{:.1} {y:.1}z" {common} stroke-width="1"/>"#,
                y - hh,
                x + hw,
                y + hh,
                x - hw
            )
        } else {
            let sw = match kind {
                "epic" => 2.5,
                "feature" => 1.6,
                _ => 1.0,
            };
            writeln!(
                s,
                r#"<rect x="{:.1}" y="{:.1}" width="{:.1}" height="{:.1}" rx="{:.1}" {common} stroke-width="{sw}"/>"#,
                x - hw,
                y - hh,
                hw * 2.0,
                hh * 2.0,
                (4.0 * scale).min(hh)
            )
        };
        if ringed.contains(id) {
            let _ = writeln!(
                s,
                r##"<rect x="{:.1}" y="{:.1}" width="{:.1}" height="{:.1}" rx="{:.1}" fill="none" stroke="#e00" stroke-width="2"/>"##,
                x - hw - 3.0,
                y - hh - 3.0,
                hw * 2.0 + 6.0,
                hh * 2.0 + 6.0,
                (4.0 * scale).min(hh) + 3.0
            );
        }
        // Only the asked nodes get a label, their ID in the middle of the box: the rest is context, and its labels
        // would bury theirs
        if !asked.contains(id) {
            continue;
        }
        let label = id.strip_prefix(prefix.as_str()).unwrap_or(id);
        let _ = writeln!(
            labels,
            r##"<text x="{x:.1}" y="{:.1}" text-anchor="middle" fill="#000" opacity="{op}" stroke="#fff" stroke-width="2.5" paint-order="stroke">{}</text>"##,
            y + FONT_PX * 0.35,
            esc(label)
        );
    }
    s.push_str(&labels);
    // The region and the prefix left out of the labels, so the agent can read coordinates back
    let _ = writeln!(
        s,
        r##"<rect x="0" y="{:.1}" width="{pw}" height="16" fill="#fff" opacity="0.85"/>"##,
        ph as f64 - 16.0
    );
    let _ = writeln!(
        s,
        r##"<text x="4" y="{:.1}" fill="#333">{}x {:.0}..{:.0}  y {:.0}..{:.0}</text>"##,
        ph as f64 - 4.0,
        if prefix.is_empty() {
            String::new()
        } else {
            format!("{}*  ", esc(&prefix))
        },
        region.x0,
        region.x1,
        region.y0,
        region.y1
    );
    s.push_str("</svg>\n");
    (s, pw, ph)
}

/// How far from the centre of a box of half extents `hw`, `hh` its outline is in direction (`ux`, `uy`), a unit vector
fn rim_along(hw: f64, hh: f64, ux: f64, uy: f64) -> f64 {
    let tx = if ux.abs() > 1e-6 {
        hw / ux.abs()
    } else {
        f64::INFINITY
    };
    let ty = if uy.abs() > 1e-6 {
        hh / uy.abs()
    } else {
        f64::INFINITY
    };
    tx.min(ty)
}

/// The render as PNG bytes
pub fn png(shape: &Shape, layout: &Layout, r: &Render) -> Result<Vec<u8>> {
    let (svg, pw, ph) = svg(shape, layout, r);
    let mut opt = usvg::Options {
        font_family: "DejaVu Sans".into(),
        ..usvg::Options::default()
    };
    opt.fontdb_mut().load_font_data(FONT.to_vec());
    let tree = usvg::Tree::from_str(&svg, &opt).context("building the render")?;
    let mut pixmap = tiny_skia::Pixmap::new(pw, ph).context("render size")?;
    resvg::render(&tree, tiny_skia::Transform::default(), &mut pixmap.as_mut());
    pixmap.encode_png().context("encoding the render")
}

/// Standard base64, for MCP image content
pub fn base64(data: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        out.push(A[(n >> 18) as usize & 63] as char);
        out.push(A[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 {
            A[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if c.len() > 2 {
            A[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc4648() {
        for (i, o) in [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(base64(i.as_bytes()), o);
        }
    }

    #[test]
    fn prefix_stops_at_a_separator() {
        assert_eq!(common_prefix(["aim-fal.2", "aim-fal.21"]), "aim-fal.");
        assert_eq!(common_prefix(["aim-fal", "aim-rw0"]), "aim-");
        assert_eq!(common_prefix(["x"]), "");
        assert_eq!(common_prefix(["aim-fal"]), "");
    }
}
