//! Scope locks (aim-fal.73, Anders, 2026-11-30: "sounds like a lock tbh"): a job that writes the layout holds a lock
//! on its scope, so two jobs never arrange the same nodes at once and the view can show where work happens.
//!
//! A lock has a holder (the agent ID from `?agent=` on the MCP URL), a scope (the whole graph, an idea's subtree, a
//! repository's part, or a set of nodes) and a lease. Each MCP call of the holder renews the lease, and so does the host
//! bridge while it sees the holder's job running; a lock nobody renews runs out. Locks whose scopes share a node refuse
//! each other. A write to the layout from an agent goes through only inside that agent's own lock: no lock, a lock
//! that ran out, or a node outside its scope or inside someone else's lock, and the write is refused with the reason.
//! The core's own writes (new nodes beside their parent, the push of neighbours, aim-fal.46) and the user's (the view)
//! need no lock. Everything here is in memory: a restarted core holds no locks, and the bridge takes them again.
//!
//! The functions take `now` so tests can move time.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::placement::Shape;

/// How long a lock holds without a renewal, unless the router is set up otherwise (contract section 2)
pub const LEASE: Duration = Duration::from_secs(120);

/// What a lock is for: the view says it ("Placer (aim-fal) is rearranging"), and a placement's scope takes in the
/// siblings of its nodes
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Job {
    /// A rearrangement of a scope (the view's Rearrange)
    Rearrange,
    /// New nodes placed by a placer: the nodes and their siblings, which may move a little to make room
    Placement,
    /// Project icons drawn by an icon agent (aim-fal.46) or redrawn on request (aim-fal.60)
    Icons,
    /// Any other agent that took a lock itself with `layout_lock` (an agent on a node, an orchestrator)
    Manual,
}

/// The part of the graph a lock covers, named as the view names its cameras and the reorder its scope
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scope {
    Everything,
    /// An issue and its descendants through `parent`
    Idea(String),
    /// `owner/name`: the nodes labelled `repo:owner--name` and their descendants without a `repo:` label of their own
    Repo(String),
    /// These nodes (for a placement, with their siblings)
    Nodes(Vec<String>),
}

impl Scope {
    /// `everything`, `idea:<id>`, `repo:<owner>/<name>`, or `nodes` with `ids`
    pub fn parse(scope: &str, ids: Option<Vec<String>>) -> Result<Self, String> {
        let scope = scope.trim();
        let nodes = |ids: Option<Vec<String>>| -> Result<Self, String> {
            let mut out: Vec<String> = Vec::new();
            for id in ids.unwrap_or_default() {
                let id = id.trim().to_string();
                if !id.is_empty() && !out.contains(&id) {
                    out.push(id);
                }
            }
            if out.is_empty() {
                return Err("ids: none given for the scope nodes".into());
            }
            Ok(Self::Nodes(out))
        };
        if scope == "everything" {
            return Ok(Self::Everything);
        }
        if scope == "nodes" || (scope.is_empty() && ids.is_some()) {
            return nodes(ids);
        }
        if let Some(id) = scope
            .strip_prefix("idea:")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Ok(Self::Idea(id.to_string()));
        }
        if let Some(repo) = scope.strip_prefix("repo:").map(str::trim)
            && let Some((owner, name)) = repo.split_once('/')
            && !owner.is_empty()
            && !name.is_empty()
            && !name.contains('/')
        {
            return Ok(Self::Repo(repo.to_string()));
        }
        Err(format!(
            "scope {scope:?}: everything, idea:<id>, repo:<owner>/<name>, or nodes with ids"
        ))
    }

    /// The name [`parse`](Self::parse) takes back (without the IDs of `nodes`)
    pub fn name(&self) -> String {
        match self {
            Self::Everything => "everything".into(),
            Self::Idea(id) => format!("idea:{id}"),
            Self::Repo(repo) => format!("repo:{repo}"),
            Self::Nodes(_) => "nodes".into(),
        }
    }

    /// The scope in words, for messages: "aim-fal and its descendants"
    pub fn describe(&self, job: Job) -> String {
        match self {
            Self::Everything => "the whole graph".into(),
            Self::Idea(id) => format!("{id} and its descendants"),
            Self::Repo(repo) => format!("the part of the graph that belongs to {repo}"),
            Self::Nodes(ids) => {
                let list = if ids.len() > 6 {
                    format!("{} and {} more", ids[..6].join(", "), ids.len() - 6)
                } else {
                    ids.join(", ")
                };
                if job == Job::Placement {
                    format!("{list} and their siblings")
                } else {
                    list
                }
            }
        }
    }

    /// The nodes the scope covers now, in a graph as `shape` has it; `None` when it names an issue that isn't in the
    /// graph (an idea's root, or every one of its nodes). A placement takes in the siblings of its nodes, the other
    /// children of their parent: the prompt lets a placer move those a little to make room.
    pub fn members(&self, job: Job, shape: &Shape) -> Option<HashSet<String>> {
        match self {
            Self::Everything => Some(shape.ids().map(str::to_string).collect()),
            Self::Idea(id) => shape
                .contains(id)
                .then(|| shape.subtree(id).into_iter().collect()),
            Self::Repo(repo) => Some(repo_members(repo, shape)),
            Self::Nodes(ids) => {
                let known: Vec<&String> = ids.iter().filter(|id| shape.contains(id)).collect();
                if known.is_empty() {
                    return None;
                }
                let mut out: HashSet<String> = HashSet::new();
                for id in known {
                    out.extend(group(id, job, shape));
                }
                Some(out)
            }
        }
    }

    /// The nodes the view frames: the scope's members, but for a set of nodes only those named
    pub fn framed(&self, job: Job, shape: &Shape) -> Vec<String> {
        match self {
            Self::Nodes(ids) => ids
                .iter()
                .filter(|id| shape.contains(id))
                .cloned()
                .collect(),
            _ => {
                let mut m: Vec<String> = self
                    .members(job, shape)
                    .unwrap_or_default()
                    .into_iter()
                    .collect();
                m.sort();
                m
            }
        }
    }
}

/// A node of a set and, for a placement, the other children of its parent
fn group(id: &str, job: Job, shape: &Shape) -> Vec<String> {
    let mut out = vec![id.to_string()];
    if job == Job::Placement
        && let Some(p) = shape.parent(id)
    {
        out.extend(
            shape
                .ids()
                .filter(|n| *n != id && shape.parent(n) == Some(p))
                .map(str::to_string),
        );
    }
    out
}

/// The nodes that belong to a repository, as the bridge's hold read them before (aim-fal.72): those labelled with it
/// and their descendants without a `repo:` label of their own; no ancestors
fn repo_members(repo: &str, shape: &Shape) -> HashSet<String> {
    let label = crate::tracker::repo_label(repo);
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for id in shape.ids() {
        if let Some(p) = shape.parent(id) {
            children.entry(p).or_default().push(id);
        }
    }
    let has_repo = |id: &str| shape.labels(id).iter().any(|l| l.starts_with("repo:"));
    let mut out = HashSet::new();
    let mut stack: Vec<&str> = shape
        .ids()
        .filter(|id| shape.labels(id).contains(&label))
        .collect();
    while let Some(id) = stack.pop() {
        if !out.insert(id.to_string()) {
            continue;
        }
        for c in children.get(id).into_iter().flatten() {
            if !has_repo(c) {
                stack.push(c);
            }
        }
    }
    out
}

/// One lock
#[derive(Debug, Clone)]
pub struct Lock {
    /// `l` and a number the core counts up from 1 at its start
    pub id: String,
    /// The agent that holds it (`?agent=` on the MCP URL); the bridge may take it under a placeholder and hand it to
    /// the agent once that has an ID
    pub holder: String,
    /// Who holds it, as the view says it: the agent's title, e.g. `Placer (aim-fal)`
    pub name: Option<String>,
    pub job: Job,
    pub scope: Scope,
    pub since: Instant,
    /// It runs out then, unless renewed
    pub until: Instant,
}

impl Lock {
    /// "Placer (aim-fal) (agent 3f2a) has held aim-fal and its descendants for 2m 5s, rearranging (lock l3)"
    pub fn describe(&self, now: Instant) -> String {
        let who = match &self.name {
            Some(n) => format!("{n} (agent {})", self.holder),
            None => format!("agent {}", self.holder),
        };
        format!(
            "{who} has held {} for {}, {} (lock {})",
            self.scope.describe(self.job),
            duration(now.saturating_duration_since(self.since)),
            verb(self.job),
            self.id
        )
    }

    /// The lock as `GET /api/locks` and `event: locks` list it, without its box (contract section 2)
    pub fn json(&self, now: Instant) -> Value {
        let mut v = json!({
            "id": self.id,
            "holder": self.holder,
            "job": self.job,
            "scope": self.scope.name(),
            "age": now.saturating_duration_since(self.since).as_secs(),
            "expires": self.until.saturating_duration_since(now).as_secs(),
        });
        if let Some(n) = &self.name {
            v["name"] = json!(n);
        }
        if let Scope::Nodes(ids) = &self.scope {
            v["ids"] = json!(ids);
        }
        v
    }
}

/// What the job does, in words
fn verb(job: Job) -> &'static str {
    match job {
        Job::Rearrange => "rearranging",
        Job::Placement => "placing new nodes",
        Job::Icons => "drawing icons",
        Job::Manual => "arranging",
    }
}

/// "2m 5s", "40s", "1h 3m"
fn duration(d: Duration) -> String {
    let s = d.as_secs();
    match s {
        0..60 => format!("{s}s"),
        60..3600 => format!("{}m {}s", s / 60, s % 60),
        _ => format!("{}h {}m", s / 3600, (s % 3600) / 60),
    }
}

/// A lock asked for
#[derive(Debug, Clone, Deserialize)]
pub struct Request {
    pub holder: String,
    #[serde(default)]
    pub name: Option<String>,
    pub job: Job,
    pub scope: String,
    #[serde(default)]
    pub ids: Option<Vec<String>>,
}

/// Why a lock wasn't taken
#[derive(Debug)]
pub enum Refused {
    /// Arguments the core can't use: an unknown scope name, no IDs, an issue not in the graph
    Bad(String),
    /// Its scope shares nodes with the locks of others. `ids`: for a set of nodes, those of them (with their siblings,
    /// for a placement) that lie in those locks, so the caller can take the rest
    Overlap {
        message: String,
        conflicts: Vec<Value>,
        ids: Vec<String>,
    },
}

/// A lock that ran out, kept for the message its holder gets at its next write
#[derive(Debug, Clone)]
struct RanOut {
    name: Option<String>,
    job: Job,
    scope: Scope,
    at: Instant,
}

/// Every lock, by number
#[derive(Debug)]
pub struct Locks {
    last: u64,
    all: BTreeMap<u64, Lock>,
    lease: Duration,
    ran_out: HashMap<String, RanOut>,
}

impl Locks {
    pub fn new(lease: Duration) -> Self {
        Self {
            last: 0,
            all: BTreeMap::new(),
            lease,
            ran_out: HashMap::new(),
        }
    }

    pub fn lease(&self) -> Duration {
        self.lease
    }

    /// Drops the locks that ran out by `now`. Answers whether one did.
    pub fn prune(&mut self, now: Instant) -> bool {
        let mut gone = false;
        let ran_out = &mut self.ran_out;
        self.all.retain(|_, l| {
            if l.until > now {
                return true;
            }
            ran_out.insert(
                l.holder.clone(),
                RanOut {
                    name: l.name.clone(),
                    job: l.job,
                    scope: l.scope.clone(),
                    at: l.until,
                },
            );
            gone = true;
            false
        });
        // an hour is plenty to tell a holder why its write fails
        self.ran_out
            .retain(|_, r| now.saturating_duration_since(r.at) < Duration::from_secs(3600));
        gone
    }

    /// When the next lock runs out, if any
    pub fn next_expiry(&self) -> Option<Instant> {
        self.all.values().map(|l| l.until).min()
    }

    /// The locks that hold at `now`, oldest first
    pub fn list(&mut self, now: Instant) -> Vec<Lock> {
        self.prune(now);
        self.all.values().cloned().collect()
    }

    pub fn is_empty(&self) -> bool {
        self.all.is_empty()
    }

    /// The lock `holder` holds at `now`
    pub fn of(&mut self, holder: &str, now: Instant) -> Option<Lock> {
        self.prune(now);
        self.all.values().find(|l| l.holder == holder).cloned()
    }

    /// Takes a lock for `req` in the graph `shape` has. A holder has one lock: a new one replaces the one it held. Locks
    /// of others whose scope shares a node with it refuse it. A request without a name or job of its own from a holder
    /// whose lock ran out (a placer taking its lock again with `layout_lock`) gets those of the lock that ran out.
    pub fn take(&mut self, req: Request, shape: &Shape, now: Instant) -> Result<Lock, Refused> {
        self.prune(now);
        let holder = req.holder.trim().to_string();
        if holder.is_empty() {
            return Err(Refused::Bad("holder: none given".into()));
        }
        let scope = Scope::parse(&req.scope, req.ids).map_err(Refused::Bad)?;
        let (mut name, mut job) = (
            req.name
                .map(|n| n.trim().to_string())
                .filter(|n| !n.is_empty()),
            req.job,
        );
        if job == Job::Manual
            && name.is_none()
            && let Some(r) = self.ran_out.get(&holder)
            && r.scope == scope
        {
            name = r.name.clone();
            job = r.job;
        }
        let mine = match &scope {
            Scope::Nodes(ids) => {
                let unknown: Vec<&String> = ids.iter().filter(|id| !shape.contains(id)).collect();
                if !unknown.is_empty() {
                    return Err(Refused::Bad(format!(
                        "not in the graph: {}",
                        unknown
                            .iter()
                            .map(|s| s.as_str())
                            .collect::<Vec<_>>()
                            .join(", ")
                    )));
                }
                scope.members(job, shape).unwrap_or_default()
            }
            _ => scope
                .members(job, shape)
                .ok_or_else(|| Refused::Bad(format!("not in the graph: {}", scope.name())))?,
        };
        let mut conflicts: Vec<&Lock> = Vec::new();
        let mut taken: HashSet<String> = HashSet::new();
        for l in self.all.values().filter(|l| l.holder != holder) {
            let theirs = l.scope.members(l.job, shape).unwrap_or_default();
            let shared = scope == Scope::Everything && l.scope == Scope::Everything
                || mine.iter().any(|id| theirs.contains(id));
            if shared {
                conflicts.push(l);
                taken.extend(theirs);
            }
        }
        if !conflicts.is_empty() {
            let ids: Vec<String> = match &scope {
                Scope::Nodes(ids) => ids
                    .iter()
                    .filter(|id| group(id, job, shape).iter().any(|m| taken.contains(m)))
                    .cloned()
                    .collect(),
                _ => Vec::new(),
            };
            let message = format!(
                "Locked already: {}. The scope asked for ({}) shares nodes with it. Wait until that job is done, \
                 or lock a scope that doesn't share nodes with it.",
                conflicts
                    .iter()
                    .map(|l| l.describe(now))
                    .collect::<Vec<_>>()
                    .join("; "),
                scope.describe(job),
            );
            return Err(Refused::Overlap {
                message,
                conflicts: conflicts.iter().map(|l| l.json(now)).collect(),
                ids,
            });
        }
        self.all.retain(|_, l| l.holder != holder);
        self.ran_out.remove(&holder);
        self.last += 1;
        let lock = Lock {
            id: format!("l{}", self.last),
            holder,
            name,
            job,
            scope,
            since: now,
            until: now + self.lease,
        };
        self.all.insert(self.last, lock.clone());
        Ok(lock)
    }

    fn get_mut(&mut self, id: &str) -> Option<&mut Lock> {
        let n = id.strip_prefix('l')?.parse::<u64>().ok()?;
        self.all.get_mut(&n)
    }

    /// Renews the lock `id`, and with `holder` hands it to that holder (the bridge took it before the agent had an
    /// ID); a lock the new holder already held goes. Answers the lock, `None` when it doesn't hold.
    pub fn update(&mut self, id: &str, holder: Option<&str>, now: Instant) -> Option<Lock> {
        self.prune(now);
        let lease = self.lease;
        let holder = holder
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .map(str::to_string);
        if let Some(h) = &holder {
            let keep = id.strip_prefix('l').and_then(|n| n.parse::<u64>().ok());
            if keep.is_some_and(|k| self.all.contains_key(&k)) {
                self.all.retain(|n, l| Some(*n) == keep || &l.holder != h);
            }
        }
        let l = self.get_mut(id)?;
        if let Some(h) = holder {
            l.holder = h;
        }
        l.until = now + lease;
        Some(l.clone())
    }

    /// Renews the lock of `holder`, its MCP call at `now`. Answers whether it holds one.
    pub fn renew_holder(&mut self, holder: &str, now: Instant) -> bool {
        self.prune(now);
        let lease = self.lease;
        match self.all.values_mut().find(|l| l.holder == holder) {
            Some(l) => {
                l.until = now + lease;
                true
            }
            None => false,
        }
    }

    /// Drops the lock `id`. Answers whether it held.
    pub fn release(&mut self, id: &str) -> bool {
        let Some(n) = id.strip_prefix('l').and_then(|n| n.parse::<u64>().ok()) else {
            return false;
        };
        self.all.remove(&n).is_some()
    }

    /// Drops the lock of `holder`. Answers its ID.
    pub fn release_holder(&mut self, holder: &str) -> Option<String> {
        let n = *self.all.iter().find(|(_, l)| l.holder == holder)?.0;
        self.all.remove(&n).map(|l| l.id)
    }

    /// Whether `holder` may write the nodes `ids` and the edges `edges` (`(from, to)`): only inside its own lock, and
    /// outside the locks of others. An edge needs one end in its scope. The error says why not, for the agent.
    pub fn may_write(
        &mut self,
        holder: &str,
        ids: &[&str],
        edges: &[(&str, &str)],
        shape: &Shape,
        now: Instant,
    ) -> Result<(), String> {
        self.prune(now);
        let Some(mine) = self.all.values().find(|l| l.holder == holder) else {
            let mut m = String::from(
                "No lock: a write to the layout goes through a lock on the part of the graph you work on, so two \
                 agents never arrange the same nodes at once (the view shows each lock as a frame). ",
            );
            match self.ran_out.get(holder) {
                Some(r) => m.push_str(&format!(
                    "Your lock on {} ran out {} ago, after {} without a call from you. Take it again with layout_lock \
                     (scope {}{}), then write again.",
                    r.scope.describe(r.job),
                    duration(now.saturating_duration_since(r.at)),
                    duration(self.lease),
                    r.scope.name(),
                    if matches!(r.scope, Scope::Nodes(_)) { " with the same ids" } else { "" },
                )),
                None => m.push_str(
                    "A placer gets its lock when it starts. Any other agent takes one with layout_lock (scope \
                     idea:<id>, repo:<owner>/<name> or everything, or nodes with ids), then writes again.",
                ),
            }
            return Err(m);
        };
        let members = mine.scope.members(mine.job, shape).unwrap_or_default();
        let mut outside: Vec<String> = ids
            .iter()
            .filter(|id| !members.contains(**id))
            .map(|s| s.to_string())
            .collect();
        for (f, t) in edges {
            if !members.contains(*f) && !members.contains(*t) {
                outside.push(format!("the edge {f} {t}"));
            }
        }
        if !outside.is_empty() {
            return Err(format!(
                "Outside your lock: {}. Your lock covers {}, for {}: leave nodes outside it where they are. Nothing was \
                 written.",
                outside.join(", "),
                mine.scope.describe(mine.job),
                verb(mine.job)
            ));
        }
        // A lock's members follow the graph: a node re-parented into another lock's scope belongs to both
        for l in self.all.values().filter(|l| l.holder != holder) {
            let theirs = l.scope.members(l.job, shape).unwrap_or_default();
            let hit: Vec<&str> = ids
                .iter()
                .copied()
                .filter(|id| theirs.contains(*id))
                .collect();
            if !hit.is_empty() {
                return Err(format!(
                    "{} also in another lock: {}. Leave them to that job. Nothing was written.",
                    hit.join(", "),
                    l.describe(now)
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracker::{Graph, Node};

    fn node(id: &str, parent: Option<&str>, labels: &[&str]) -> Node {
        serde_json::from_value(json!({
            "id": id, "title": id, "type": "task", "status": "open", "priority": 2,
            "labels": labels, "parent": parent, "ready": true
        }))
        .unwrap()
    }

    /// a (repo x/y) with children a1, a2 (a2 with child a21); b (repo x/z) with child b1; c alone
    fn graph() -> Graph {
        Graph {
            nodes: vec![
                node("a", None, &["repo:x--y"]),
                node("a1", Some("a"), &[]),
                node("a2", Some("a"), &[]),
                node("a21", Some("a2"), &[]),
                node("b", None, &["repo:x--z"]),
                node("b1", Some("b"), &[]),
                node("c", None, &[]),
            ],
            edges: vec![],
        }
    }

    fn req(holder: &str, job: Job, scope: &str, ids: &[&str]) -> Request {
        Request {
            holder: holder.into(),
            name: Some(format!("Placer ({holder})")),
            job,
            scope: scope.into(),
            ids: (!ids.is_empty()).then(|| ids.iter().map(|s| s.to_string()).collect()),
        }
    }

    #[test]
    fn scopes_parse_and_cover() {
        let g = graph();
        let shape = Shape::new(&g);
        let m = |s: &str, ids: Option<Vec<String>>, job| {
            let mut v: Vec<String> = Scope::parse(s, ids)
                .unwrap()
                .members(job, &shape)
                .unwrap()
                .into_iter()
                .collect();
            v.sort();
            v
        };
        assert_eq!(m("idea:a2", None, Job::Rearrange), ["a2", "a21"]);
        assert_eq!(
            m("repo:x/y", None, Job::Rearrange),
            ["a", "a1", "a2", "a21"]
        );
        assert_eq!(m("everything", None, Job::Rearrange).len(), 7);
        // a placement takes in the siblings; icons don't
        assert_eq!(
            m("nodes", Some(vec!["a1".into()]), Job::Placement),
            ["a1", "a2"]
        );
        assert_eq!(m("nodes", Some(vec!["a1".into()]), Job::Icons), ["a1"]);
        assert!(Scope::parse("idea:", None).is_err());
        assert!(Scope::parse("repo:nope", None).is_err());
        assert!(Scope::parse("nodes", None).is_err());
        assert!(
            Scope::parse("idea:zz", None)
                .unwrap()
                .members(Job::Rearrange, &shape)
                .is_none()
        );
    }

    #[test]
    fn lease_runs_out_unless_renewed() {
        let g = graph();
        let shape = Shape::new(&g);
        let mut locks = Locks::new(Duration::from_secs(120));
        let t0 = Instant::now();
        let l = locks
            .take(req("p1", Job::Rearrange, "idea:a", &[]), &shape, t0)
            .unwrap();
        assert_eq!(l.id, "l1");
        // renewed by a call at 100 s: holds at 200 s, runs out at 221 s
        assert!(locks.renew_holder("p1", t0 + Duration::from_secs(100)));
        assert!(locks.of("p1", t0 + Duration::from_secs(200)).is_some());
        assert_eq!(locks.next_expiry(), Some(t0 + Duration::from_secs(220)));
        assert!(locks.of("p1", t0 + Duration::from_secs(221)).is_none());
        assert!(!locks.renew_holder("p1", t0 + Duration::from_secs(222)));
        // the holder's next write says it ran out and how to take it again
        let e = locks
            .may_write("p1", &["a1"], &[], &shape, t0 + Duration::from_secs(230))
            .unwrap_err();
        assert!(e.contains("ran out 10s ago"), "{e}");
        assert!(e.contains("layout_lock (scope idea:a)"), "{e}");
        // taking it again with layout_lock keeps the name and job of the lock that ran out
        let mut again = req("p1", Job::Manual, "idea:a", &[]);
        again.name = None;
        let l = locks
            .take(again, &shape, t0 + Duration::from_secs(231))
            .unwrap();
        assert_eq!(
            (l.job, l.name.as_deref()),
            (Job::Rearrange, Some("Placer (p1)"))
        );
        // the bridge renews through update
        let t = t0 + Duration::from_secs(300);
        assert!(locks.update(&l.id, None, t).is_some());
        assert!(locks.of("p1", t + Duration::from_secs(119)).is_some());
    }

    #[test]
    fn overlapping_scopes_refuse_each_other() {
        let g = graph();
        let shape = Shape::new(&g);
        let mut locks = Locks::new(LEASE);
        let t = Instant::now();
        locks
            .take(req("p1", Job::Rearrange, "idea:a2", &[]), &shape, t)
            .unwrap();
        // the repo holds a2: refused, with who holds what since when
        let Err(Refused::Overlap {
            message, conflicts, ..
        }) = locks.take(
            req("p2", Job::Rearrange, "repo:x/y", &[]),
            &shape,
            t + Duration::from_secs(65),
        )
        else {
            panic!("no overlap")
        };
        assert!(message.contains("Placer (p1) (agent p1) has held a2 and its descendants for 1m 5s, rearranging (lock l1)"), "{message}");
        assert_eq!(conflicts[0]["id"], "l1");
        // everything overlaps anything
        assert!(
            locks
                .take(req("p2", Job::Rearrange, "everything", &[]), &shape, t)
                .is_err()
        );
        // a placement of a1 takes in its sibling a2: refused, and says a1 is the one in the way; c is free
        let Err(Refused::Overlap { ids, .. }) =
            locks.take(req("p3", Job::Placement, "nodes", &["a1", "c"]), &shape, t)
        else {
            panic!("no overlap")
        };
        assert_eq!(ids, ["a1"]);
        locks
            .take(req("p3", Job::Placement, "nodes", &["c"]), &shape, t)
            .unwrap();
        // disjoint: fine
        locks
            .take(req("p4", Job::Rearrange, "repo:x/z", &[]), &shape, t)
            .unwrap();
        // a holder's new lock replaces its old one, without refusing itself
        locks
            .take(req("p1", Job::Rearrange, "idea:a", &[]), &shape, t)
            .unwrap();
        assert_eq!(locks.list(t).len(), 3);
        // released: the scope is free
        let id = locks.of("p1", t).unwrap().id;
        assert!(locks.release(&id));
        locks
            .take(req("p2", Job::Rearrange, "repo:x/y", &[]), &shape, t)
            .unwrap();
        // unknown issues are bad requests, not overlaps
        assert!(matches!(
            locks.take(req("p5", Job::Rearrange, "idea:zz", &[]), &shape, t),
            Err(Refused::Bad(_))
        ));
        assert!(matches!(
            locks.take(req("p5", Job::Placement, "nodes", &["zz"]), &shape, t),
            Err(Refused::Bad(_))
        ));
    }

    #[test]
    fn writes_only_inside_the_own_lock() {
        let g = graph();
        let shape = Shape::new(&g);
        let mut locks = Locks::new(LEASE);
        let t = Instant::now();
        // no lock: refused, with the way to take one
        let e = locks.may_write("p1", &["a1"], &[], &shape, t).unwrap_err();
        assert!(e.contains("layout_lock"), "{e}");
        locks
            .take(req("p1", Job::Rearrange, "idea:a2", &[]), &shape, t)
            .unwrap();
        locks
            .may_write("p1", &["a2", "a21"], &[("a21", "b1")], &shape, t)
            .unwrap();
        let e = locks
            .may_write("p1", &["a21", "a1"], &[("a1", "b1")], &shape, t)
            .unwrap_err();
        assert!(e.contains("Outside your lock: a1, the edge a1 b1. Your lock covers a2 and its descendants, for rearranging"), "{e}");
        // the bridge took a lock under a placeholder and hands it to the agent
        let l = locks
            .take(req("pending:1", Job::Placement, "nodes", &["c"]), &shape, t)
            .unwrap();
        assert!(locks.may_write("p2", &["c"], &[], &shape, t).is_err());
        locks.update(&l.id, Some("p2"), t).unwrap();
        locks.may_write("p2", &["c"], &[], &shape, t).unwrap();
        assert_eq!(locks.release_holder("p2").as_deref(), Some(l.id.as_str()));
        assert!(locks.may_write("p2", &["c"], &[], &shape, t).is_err());
    }
}
