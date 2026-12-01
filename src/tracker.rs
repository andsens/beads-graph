//! The seam between the graph view and the issue tracker behind it. The view only sees these types; another tracker
//! replaces br by implementing [`Tracker`].
use std::collections::{HashMap, HashSet};
use std::sync::mpsc::Receiver;

use serde::{Deserialize, Serialize};

/// One issue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Node {
    pub id: String,
    pub title: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub status: String,
    pub priority: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignee: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    /// The acceptance criteria as the tracker holds them (br: markdown, usually a `- [ ]` checklist)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acceptance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    /// Open, unblocked and not deferred, as the tracker itself decides it
    pub ready: bool,
    /// Held up by open blockers, as the tracker itself decides it (br's blocked set)
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub blocked: bool,
    /// The model and effort whoever filed the issue suggests for working on it (aim-fal.87)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggest: Option<Suggest>,
}

/// A suggested model (`provider/model`, as Paseo names them) and effort (the provider's thinking option ID) for a
/// session on an issue; either may be missing. br holds it in the issue's `agent_context` JSON under `suggest`
/// (aim-fal.87), next to whatever else is kept there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Suggest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

impl Suggest {
    /// The suggestion in an `agent_context` JSON: its `suggest` object's non-empty `model` and `effort` strings. None
    /// for JSON that isn't an object, has no such object, or holds neither.
    pub fn from_agent_context(json: &str) -> Option<Self> {
        let value: serde_json::Value = serde_json::from_str(json).ok()?;
        let suggest = value.get("suggest")?;
        let field = |key: &str| {
            suggest
                .get(key)
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };
        let (model, effort) = (field("model"), field("effort"));
        (model.is_some() || effort.is_some()).then_some(Suggest { model, effort })
    }
}

/// A comment on an issue, oldest first in a list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Comment {
    pub author: String,
    pub text: String,
    /// RFC 3339
    #[serde(rename = "createdAt")]
    pub created_at: String,
    /// Filed by the view for a session on a blocked node, instead of sending it (contract section 2); `text` is the
    /// message without the marker
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub steering: bool,
}

/// What a steering comment starts with in the tracker, so whoever reads the issue (an agent with `br show`, or the
/// view) knows the message was held back rather than sent.
pub const STEERING_PREFIX: &str = "Steering held back while the node is blocked: ";

impl Comment {
    /// From the tracker's own text: a steering marker becomes `steering`.
    pub fn from_tracker(author: String, text: String, created_at: String) -> Self {
        match text.strip_prefix(STEERING_PREFIX) {
            Some(rest) => Comment {
                author,
                text: rest.to_string(),
                created_at,
                steering: true,
            },
            None => Comment {
                author,
                text,
                created_at,
                steering: false,
            },
        }
    }

    /// The text the tracker stores for a comment.
    pub fn tracker_text(text: &str, steering: bool) -> String {
        if steering {
            format!("{STEERING_PREFIX}{text}")
        } else {
            text.to_string()
        }
    }
}

/// Points from the issue that depends to the one it depends on. `kind` is the tracker's own: blocks, related,
/// parent-child, supersedes and so on.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Edge {
    pub from: String,
    pub to: String,
    #[serde(rename = "type")]
    pub kind: String,
}

/// Every node and edge at one point in time.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Graph {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
}

/// What [`Tracker::create`] needs. Empty fields take the tracker's defaults.
#[derive(Debug, Clone, Default)]
pub struct NewIssue {
    pub title: String,
    pub kind: Option<String>,
    pub description: Option<String>,
    pub parent: Option<String>,
    pub labels: Vec<String>,
    pub acceptance: Option<String>,
}

/// What the user may do with an issue's state now, as the tracker's workflow decides it (aim-fal.75).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatusOptions {
    /// The issue's status now
    pub status: String,
    /// The other statuses [`Tracker::set_status`] takes from here, in the tracker's order; empty for a closed issue
    pub targets: Vec<String>,
    /// [`Tracker::close`] would be tried: the issue isn't closed and the workflow lets it close from here (the
    /// tracker's close gates still decide)
    pub close: bool,
    /// [`Tracker::reopen`] would be tried: the issue is closed
    pub reopen: bool,
    /// The open issues that keep it from starting (no `in_progress` in `targets` then)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blockers: Vec<String>,
}

/// Reads the graph and writes only through the tracker's own interface. The writes the user makes by hand in the
/// view (title, status, close, reopen: aim-fal.75) carry the user's name as their actor; the rest the configured one.
pub trait Tracker {
    fn graph(&self) -> anyhow::Result<Graph>;
    /// Receives after each change to the tracker's data; changes that arrive before the last one was received fold
    /// into it. The watcher stops once the receiver is dropped.
    fn changes(&self) -> anyhow::Result<Receiver<()>>;
    /// Makes an issue and returns its ID.
    fn create(&self, issue: &NewIssue) -> anyhow::Result<String>;
    /// Changes a status; closing goes through [`Tracker::close`], a closed issue opens again through
    /// [`Tracker::reopen`].
    fn set_status(&self, id: &str, status: &str) -> anyhow::Result<()>;
    fn close(&self, id: &str, reason: &str) -> anyhow::Result<()>;
    /// Opens a closed issue again; `reason`, when not empty, goes on the issue the way the tracker records one.
    fn reopen(&self, id: &str, reason: &str) -> anyhow::Result<()>;
    /// Renames an issue.
    fn set_title(&self, id: &str, title: &str) -> anyhow::Result<()>;
    /// What [`Tracker::set_status`], [`Tracker::close`] and [`Tracker::reopen`] may do with the issue now.
    fn status_options(&self, id: &str) -> anyhow::Result<StatusOptions>;
    /// Makes `from` depend on `to` with the given type (blocks when `None`).
    fn add_edge(&self, from: &str, to: &str, kind: Option<&str>) -> anyhow::Result<()>;
    /// The comments on an issue, oldest first.
    fn comments(&self, id: &str) -> anyhow::Result<Vec<Comment>>;
    /// Adds a comment by the user's actor, with the steering marker when `steering`, and returns it.
    fn add_comment(&self, id: &str, text: &str, steering: bool) -> anyhow::Result<Comment>;
    /// Answers an open decision (Anders, on aim-fal.53): the text as a comment by the user's actor (aim-fal.75),
    /// then the [`OPEN_DECISION`] label off. Refuses an issue that isn't a decision or carries no such label.
    fn answer_decision(&self, id: &str, text: &str) -> anyhow::Result<Comment>;
    /// Puts the [`ARCHIVED`] label on each of `ids` (`archived`) or takes it off (aim-fal.83.1), as the user when
    /// `by_user` (the view), else as the configured actor (an agent); IDs that already are that way stay as they are.
    fn set_archived(&self, ids: &[String], archived: bool, by_user: bool) -> anyhow::Result<()>;
}

/// The label of an archived issue (aim-fal.83.1): the main graph leaves it out, the archive lists it.
pub const ARCHIVED: &str = "archived";

/// The label of a decision that waits on someone (contract section 1).
pub const OPEN_DECISION: &str = "open-decision";

/// The label that ties an issue to a repository: `repo:owner--name`, since labels can't hold a slash.
pub fn repo_label(repo: &str) -> String {
    format!("repo:{}", repo.replace('/', "--"))
}

impl Node {
    /// Carries the [`ARCHIVED`] label
    pub fn archived(&self) -> bool {
        self.labels.iter().any(|l| l == ARCHIVED)
    }
}

impl Graph {
    /// The graph without its archived issues and the edges that touch them (aim-fal.83.1): what the view, placement,
    /// locks and the layout tools see.
    pub fn live(self) -> Graph {
        self.keep(|n| !n.archived())
    }

    /// Only the archived issues and the edges between them (aim-fal.83.1).
    pub fn archive(self) -> Graph {
        self.keep(Node::archived)
    }

    fn keep(self, f: impl Fn(&Node) -> bool) -> Graph {
        let nodes: Vec<Node> = self.nodes.into_iter().filter(|n| f(n)).collect();
        let ids: HashSet<&str> = nodes.iter().map(|n| n.id.as_str()).collect();
        let edges = self
            .edges
            .into_iter()
            .filter(|e| ids.contains(e.from.as_str()) && ids.contains(e.to.as_str()))
            .collect();
        Graph { nodes, edges }
    }

    /// `id` and every issue below it by parent, `id` first, each once.
    pub fn subtree(&self, id: &str) -> Vec<String> {
        let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
        for n in &self.nodes {
            if let Some(p) = &n.parent {
                children.entry(p.as_str()).or_default().push(&n.id);
            }
        }
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut stack = vec![id];
        while let Some(id) = stack.pop() {
            if !seen.insert(id) {
                continue;
            }
            out.push(id.to_string());
            stack.extend(children.get(id).into_iter().flatten().rev());
        }
        out
    }

    /// The part of the graph that belongs to one repository: the nodes labelled with it, the descendants of those
    /// that carry no repository label of their own, and the ancestors of all of them for context.
    pub fn for_repo(&self, repo: &str) -> Graph {
        let label = repo_label(repo);
        let by_id: HashMap<&str, &Node> = self.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
        let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
        for n in &self.nodes {
            if let Some(p) = &n.parent {
                children.entry(p.as_str()).or_default().push(&n.id);
            }
        }
        let has_repo = |n: &Node| n.labels.iter().any(|l| l.starts_with("repo:"));

        let mut keep: HashSet<&str> = HashSet::new();
        let mut stack: Vec<&str> = self
            .nodes
            .iter()
            .filter(|n| n.labels.contains(&label))
            .map(|n| n.id.as_str())
            .collect();
        while let Some(id) = stack.pop() {
            if !keep.insert(id) {
                continue;
            }
            for c in children.get(id).into_iter().flatten() {
                if by_id.get(c).is_some_and(|n| !has_repo(n)) {
                    stack.push(c);
                }
            }
        }
        let descendants: Vec<&str> = keep.iter().copied().collect();
        for id in descendants {
            let mut parent = by_id[id].parent.as_deref();
            while let Some(p) = parent {
                let Some(n) = by_id.get(p) else { break };
                if !keep.insert(p) {
                    break;
                }
                parent = n.parent.as_deref();
            }
        }

        Graph {
            nodes: self
                .nodes
                .iter()
                .filter(|n| keep.contains(n.id.as_str()))
                .cloned()
                .collect(),
            edges: self
                .edges
                .iter()
                .filter(|e| keep.contains(e.from.as_str()) && keep.contains(e.to.as_str()))
                .cloned()
                .collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggest_from_agent_context() {
        let s = Suggest::from_agent_context(r#"{"other": 1, "suggest": {"model": "claude/claude-opus-5-5", "effort": " high "}}"#);
        assert_eq!(s, Some(Suggest { model: Some("claude/claude-opus-5-5".into()), effort: Some("high".into()) }));
        let s = Suggest::from_agent_context(r#"{"suggest": {"effort": "low", "model": ""}}"#);
        assert_eq!(s, Some(Suggest { model: None, effort: Some("low".into()) }));
        for none in [r#"{"other": 1}"#, r#"{"suggest": {}}"#, r#"{"suggest": "x"}"#, "[]", "not json", r#"{"suggest": {"model": 3}}"#] {
            assert_eq!(Suggest::from_agent_context(none), None, "{none}");
        }
    }

    fn node(id: &str, parent: Option<&str>, labels: &[&str]) -> Node {
        Node {
            id: id.into(),
            title: id.into(),
            kind: "task".into(),
            status: "open".into(),
            priority: 2,
            assignee: None,
            labels: labels.iter().map(|l| l.to_string()).collect(),
            description: None,
            notes: None,
            acceptance: None,
            parent: parent.map(Into::into),
            ready: true,
            blocked: false,
            suggest: None,
        }
    }

    #[test]
    fn for_repo_inherits_down_and_keeps_ancestors() {
        let x = repo_label("o/x");
        let y = repo_label("o/y");
        let g = Graph {
            nodes: vec![
                node("root", None, &[]),
                node("epic", Some("root"), &[&x]),
                node("a", Some("epic"), &[]),
                node("a.1", Some("a"), &[]),
                node("b", Some("epic"), &[&y]),
                node("b.1", Some("b"), &[]),
                node("other", None, &[]),
            ],
            edges: vec![
                Edge {
                    from: "a.1".into(),
                    to: "a".into(),
                    kind: "parent-child".into(),
                },
                Edge {
                    from: "b".into(),
                    to: "a".into(),
                    kind: "blocks".into(),
                },
                Edge {
                    from: "other".into(),
                    to: "a".into(),
                    kind: "related".into(),
                },
            ],
        };
        let sub = g.for_repo("o/x");
        let mut ids: Vec<_> = sub.nodes.iter().map(|n| n.id.as_str()).collect();
        ids.sort();
        assert_eq!(ids, ["a", "a.1", "epic", "root"]);
        assert_eq!(sub.edges.len(), 1);
    }

    #[test]
    fn live_and_archive_split_nodes_and_edges() {
        let g = Graph {
            nodes: vec![
                node("epic", None, &[ARCHIVED]),
                node("a", Some("epic"), &[ARCHIVED]),
                node("b", None, &[]),
            ],
            edges: vec![
                Edge { from: "a".into(), to: "epic".into(), kind: "parent-child".into() },
                Edge { from: "b".into(), to: "a".into(), kind: "blocks".into() },
            ],
        };
        let live = g.clone().live();
        assert_eq!(live.nodes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(), ["b"]);
        assert!(live.edges.is_empty());
        let archive = g.clone().archive();
        assert_eq!(archive.nodes.len(), 2);
        assert_eq!(archive.edges.len(), 1);
        assert_eq!(g.subtree("epic"), ["epic", "a"]);
        assert_eq!(g.subtree("b"), ["b"]);
    }

    #[test]
    fn steering_marker_round_trips() {
        let stored = Comment::tracker_text("wait for aim-1", true);
        assert!(stored.starts_with(STEERING_PREFIX));
        let c = Comment::from_tracker("anders".into(), stored, "2026-11-29T08:00:00Z".into());
        assert!(c.steering);
        assert_eq!(c.text, "wait for aim-1");
        let plain = Comment::from_tracker("anders".into(), "just a note".into(), "t".into());
        assert!(!plain.steering);
        assert_eq!(plain.text, "just a note");
        assert_eq!(Comment::tracker_text("x", false), "x");
    }
}
