//! The dev-mode marker tool of docs/contracts.md, section 2: notes made in the view, filed as issues labelled
//! `view-feedback` under the feedback parent, and read back from them.
use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::tracker::{Graph, NewIssue, Node};

/// The label every filed note carries
pub const LABEL: &str = "view-feedback";
/// The account label when the note's node sits under no root with one, or the note has no node
const DEFAULT_ACCOUNT: &str = "acct:shared";
/// Longest title before it's cut, in characters
const TITLE_MAX: usize = 72;
/// Separates the note's text from its place in the issue's description
const PLACE_MARK: &str = "\n\n---\n";

/// The body of `POST /api/dev/annotations`
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewNote {
    pub text: String,
    #[serde(default)]
    pub node_id: Option<String>,
    pub x: f64,
    pub y: f64,
    pub url: String,
}

/// One entry of `GET /api/dev/annotations`
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: String,
    pub text: String,
    pub node_id: Option<String>,
    pub x: f64,
    pub y: f64,
    pub url: String,
}

impl NewNote {
    /// The issue the note is filed as: a task under `parent` with the note's text as title (cut) and description, and
    /// its place (node, coordinates, URL) at the end of the description, where [`notes`] reads it back
    pub fn issue(&self, graph: &Graph, parent: &str) -> NewIssue {
        let text = self.text.trim();
        let node = self.node_id.as_deref().filter(|n| !n.is_empty());
        let description = format!(
            "{text}{PLACE_MARK}Node: {}\nAt: {}, {}\nView: {}",
            node.unwrap_or("none"),
            self.x,
            self.y,
            self.url
        );
        NewIssue {
            title: title(text),
            kind: Some("task".into()),
            description: Some(description),
            parent: Some(parent.into()),
            labels: vec![LABEL.into(), account(graph, node).to_string()],
            acceptance: None,
        }
    }
}

/// The first line of the text, cut to [`TITLE_MAX`] characters at a word where it can
fn title(text: &str) -> String {
    let line = text.lines().next().unwrap_or("").trim();
    if line.chars().count() <= TITLE_MAX && !text.contains('\n') {
        return line.to_string();
    }
    if line.chars().count() <= TITLE_MAX {
        return format!("{line} …");
    }
    let cut: String = line.chars().take(TITLE_MAX - 1).collect();
    let cut = match cut.rfind(' ') {
        Some(i) if i > TITLE_MAX / 2 => &cut[..i],
        _ => &cut,
    };
    format!("{}…", cut.trim_end())
}

/// The `acct:` label of the root the node sits under, else [`DEFAULT_ACCOUNT`]
fn account<'a>(graph: &'a Graph, node: Option<&str>) -> &'a str {
    let by_id: HashMap<&str, &Node> = graph.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let Some(mut n) = node.and_then(|id| by_id.get(id).copied()) else {
        return DEFAULT_ACCOUNT;
    };
    // bounded by the node count, in case the parents form a cycle
    for _ in 0..graph.nodes.len() {
        match n.parent.as_deref().and_then(|p| by_id.get(p)) {
            Some(p) => n = p,
            None => break,
        }
    }
    n.labels
        .iter()
        .find(|l| l.starts_with("acct:"))
        .map_or(DEFAULT_ACCOUNT, String::as_str)
}

/// The notes still open under `parent`: its children labelled [`LABEL`] that aren't closed, whose description holds a
/// place as [`NewNote::issue`] writes it. Others (an issue someone filed by hand) are left out.
pub fn notes(graph: &Graph, parent: &str) -> Vec<Note> {
    graph
        .nodes
        .iter()
        .filter(|n| {
            n.parent.as_deref() == Some(parent)
                && n.status != "closed"
                && n.labels.iter().any(|l| l == LABEL)
        })
        .filter_map(|n| {
            let (text, place) = n.description.as_deref()?.rsplit_once(PLACE_MARK)?;
            let mut node_id = None;
            let mut at = None;
            let mut url = None;
            for line in place.lines() {
                if let Some(v) = line.strip_prefix("Node: ") {
                    node_id = Some((v != "none").then(|| v.to_string()));
                } else if let Some(v) = line.strip_prefix("At: ") {
                    let (x, y) = v.split_once(", ")?;
                    at = Some((x.parse().ok()?, y.parse().ok()?));
                } else if let Some(v) = line.strip_prefix("View: ") {
                    url = Some(v.to_string());
                }
            }
            let (x, y) = at?;
            Some(Note {
                id: n.id.clone(),
                text: text.to_string(),
                node_id: node_id?,
                x,
                y,
                url: url?,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles() {
        assert_eq!(title("move the label left"), "move the label left");
        assert_eq!(title("first line\nmore"), "first line …");
        let long = "word ".repeat(30);
        let t = title(&long);
        assert!(t.chars().count() <= TITLE_MAX, "{t}");
        assert!(t.ends_with("word…"), "{t}");
        let one = "x".repeat(100);
        assert_eq!(title(&one).chars().count(), TITLE_MAX);
    }
}
