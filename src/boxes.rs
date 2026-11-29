//! The size of a work node as the view draws it (aim-fal.25): tasks, features and epics are boxes of a fixed width per
//! type with the title wrapped inside on up to three lines, so a box is as tall as its title needs. The view
//! (web/src/boxes.ts) wraps with the same width table and the same rule, so the core's overlap checks and placement
//! see the boxes the view draws.
use std::sync::OnceLock;

use serde::Deserialize;

/// Box widths in layout units, by type; a sun (the top of a tree with children) is `SUN_EXTRA` wider
pub const WIDTH_TASK: f64 = 60.0;
pub const WIDTH_FEATURE: f64 = 70.0;
pub const WIDTH_EPIC: f64 = 82.0;
pub const SUN_EXTRA: f64 = 10.0;
/// The title font inside, its line height, and the padding round the text, in layout units
pub const FONT: f64 = 7.0;
pub const LINE: f64 = 8.5;
pub const PAD_X: f64 = 4.0;
pub const PAD_Y: f64 = 3.5;
pub const MAX_LINES: usize = 3;
/// A done box is drawn this much smaller
pub const DONE_SCALE: f64 = 0.9;

#[derive(Deserialize)]
struct Metrics {
    normal: Vec<f64>,
    bold: Vec<f64>,
    other: f64,
}

fn metrics() -> &'static Metrics {
    static M: OnceLock<Metrics> = OnceLock::new();
    M.get_or_init(|| {
        serde_json::from_str(include_str!("../web/src/box-metrics.json"))
            .expect("web/src/box-metrics.json is valid")
    })
}

/// The width of `s` in layout units at the title font, by the shared table
pub fn text_width(s: &str, bold: bool) -> f64 {
    let m = metrics();
    let table = if bold { &m.bold } else { &m.normal };
    let mut w = 0.0;
    for c in s.chars() {
        let i = c as u32;
        w += if (0x20..0x7f).contains(&i) {
            table[(i - 0x20) as usize]
        } else {
            m.other
        };
    }
    w * FONT
}

/// `title` wrapped to lines of at most `max_w` layout units: greedy by words, a word wider than a line broken where it
/// runs out, at most `MAX_LINES` lines with an ellipsis on the last when cut. Mirrors `wrap` in web/src/boxes.ts.
pub fn wrap(title: &str, max_w: f64, bold: bool) -> Vec<String> {
    let fits = |s: &str| text_width(s, bold) <= max_w;
    let mut lines: Vec<String> = Vec::new();
    let mut line = String::new();
    for word in title.split_whitespace() {
        let next = if line.is_empty() {
            word.to_string()
        } else {
            format!("{line} {word}")
        };
        if fits(&next) {
            line = next;
            continue;
        }
        if !line.is_empty() {
            lines.push(std::mem::take(&mut line));
        }
        let mut word: Vec<char> = word.chars().collect();
        while word.len() > 1 && !fits(&word.iter().collect::<String>()) {
            let mut n = word.len() - 1;
            while n > 1 && !fits(&word[..n].iter().collect::<String>()) {
                n -= 1;
            }
            lines.push(word[..n].iter().collect());
            word.drain(..n);
        }
        line = word.into_iter().collect();
    }
    if !line.is_empty() {
        lines.push(line);
    }
    if lines.len() > MAX_LINES {
        let mut last: Vec<char> = lines[MAX_LINES - 1].chars().collect();
        while !last.is_empty() && !fits(&format!("{}…", last.iter().collect::<String>())) {
            last.pop();
        }
        lines.truncate(MAX_LINES - 1);
        lines.push(format!("{}…", last.iter().collect::<String>().trim_end()));
    }
    lines
}

/// The full width and height of a work node's box in layout units: by type, `sun` for the top of a tree with
/// children (wider, bold title), `done` for a closed one (drawn smaller)
pub fn size(kind: &str, title: &str, sun: bool, done: bool) -> (f64, f64) {
    let w = match kind {
        "epic" => WIDTH_EPIC,
        "feature" => WIDTH_FEATURE,
        _ => WIDTH_TASK,
    } + if sun { SUN_EXTRA } else { 0.0 };
    let lines = wrap(title, w - 2.0 * PAD_X, sun).len().max(1);
    let h = 2.0 * PAD_Y + lines as f64 * LINE;
    let s = if done { DONE_SCALE } else { 1.0 };
    (w * s, h * s)
}

/// A collapsed idea (aim-fal.55): one node with the project icon on the left, `COLLAPSED_ICON` square, and the root's
/// title beside it, bold, wrapped as in the box of a sun epic; never drawn smaller when done. Mirrors `collapsedSize`
/// in web/src/boxes.ts.
pub const COLLAPSED_ICON: f64 = 22.0;
pub fn collapsed_size(title: &str) -> (f64, f64) {
    let text = WIDTH_EPIC + SUN_EXTRA - 2.0 * PAD_X;
    let lines = wrap(title, text, true).len().max(1);
    let w = PAD_X + COLLAPSED_ICON + PAD_X + text + PAD_X;
    let h = (2.0 * PAD_Y + lines as f64 * LINE).max(COLLAPSED_ICON + 2.0 * PAD_Y);
    (w, h)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_wrap_onto_three_lines_at_most() {
        assert_eq!(wrap("Upload retries", 52.0, false), ["Upload retries"]);
        assert_eq!(
            wrap("Placer progress in the view", 52.0, false),
            ["Placer progress", "in the view"]
        );
        let long = wrap(
            "A title that goes on and on well past what three lines of a box hold",
            52.0,
            false,
        );
        assert_eq!(long.len(), 3);
        assert!(long[2].ends_with('…'));
        assert!(long.iter().all(|l| text_width(l, false) <= 52.0));
        // a word wider than the box is broken
        let w = wrap("Supercalifragilisticexpialidocious", 52.0, false);
        assert!(w.len() > 1 && w.iter().all(|l| text_width(l, false) <= 52.0));
    }

    #[test]
    fn box_size_follows_type_and_title() {
        let (w, h) = size("task", "Upload retries", false, false);
        assert_eq!((w, h), (60.0, 2.0 * PAD_Y + LINE));
        let (w, h) = size("epic", "Placer progress in the view", true, false);
        assert_eq!((w, h), (92.0, 2.0 * PAD_Y + 2.0 * LINE));
        let (w, _) = size("feature", "x", false, true);
        assert!((w - 63.0).abs() < 1e-9);
    }

    #[test]
    fn a_collapsed_idea_holds_its_icon_and_title() {
        let (w, h) = collapsed_size("Alerting");
        assert_eq!((w, h), (4.0 + 22.0 + 4.0 + 84.0 + 4.0, 22.0 + 2.0 * PAD_Y));
        let (_, h) = collapsed_size("A title that goes on and on well past what three lines of a box hold");
        assert_eq!(h, 2.0 * PAD_Y + 3.0 * LINE);
    }
}
