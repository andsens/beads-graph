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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    /// Open, unblocked and not deferred, as the tracker itself decides it
    pub ready: bool,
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

/// Every node and edge at one point in time. An empty list serializes as `null`, as the Go adapter's did.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Graph {
    #[serde(serialize_with = "empty_as_null", deserialize_with = "null_as_empty")]
    pub nodes: Vec<Node>,
    #[serde(serialize_with = "empty_as_null", deserialize_with = "null_as_empty")]
    pub edges: Vec<Edge>,
}

fn empty_as_null<S: serde::Serializer, T: Serialize>(v: &[T], s: S) -> Result<S::Ok, S::Error> {
    if v.is_empty() {
        s.serialize_none()
    } else {
        s.collect_seq(v)
    }
}

fn null_as_empty<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Vec<T>, D::Error> {
    Ok(Option::<Vec<T>>::deserialize(d)?.unwrap_or_default())
}

/// What [`Tracker::create`] needs. Empty fields take the tracker's defaults.
#[derive(Debug, Clone, Default)]
pub struct NewIssue {
    pub title: String,
    pub kind: Option<String>,
    pub description: Option<String>,
    pub parent: Option<String>,
    pub labels: Vec<String>,
}

/// Reads the graph and writes only through the tracker's own interface.
pub trait Tracker {
    fn graph(&self) -> anyhow::Result<Graph>;
    /// Receives after each change to the tracker's data; changes that arrive before the last one was received fold
    /// into it. The watcher stops once the receiver is dropped.
    fn changes(&self) -> anyhow::Result<Receiver<()>>;
    /// Makes an issue and returns its ID.
    fn create(&self, issue: &NewIssue) -> anyhow::Result<String>;
    /// Changes a status; closing goes through [`Tracker::close`].
    fn set_status(&self, id: &str, status: &str) -> anyhow::Result<()>;
    fn close(&self, id: &str, reason: &str) -> anyhow::Result<()>;
    /// Makes `from` depend on `to` with the given type (blocks when `None`).
    fn add_edge(&self, from: &str, to: &str, kind: Option<&str>) -> anyhow::Result<()>;
}

/// The label that ties an issue to a repository: `repo:owner--name`, since labels can't hold a slash.
pub fn repo_label(repo: &str) -> String {
    format!("repo:{}", repo.replace('/', "--"))
}

impl Graph {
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
            parent: parent.map(Into::into),
            ready: true,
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
}
