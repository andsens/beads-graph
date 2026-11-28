//! The br tracker against a throwaway workspace, initialised through br's own init.
use std::time::Duration;

use beads_graph::br::{BrTracker, Options};
use beads_graph::tracker::{Edge, Graph, NewIssue, Node, Tracker, repo_label};
use beads_rust::cli::OutputFormat;
use beads_rust::output::OutputContext;

struct Workspace {
    _dir: tempfile::TempDir,
    jsonl: std::path::PathBuf,
    tracker: BrTracker,
}

fn workspace() -> Workspace {
    let dir = tempfile::tempdir().unwrap();
    // br's init, like every call into br, needs more stack than a test thread has
    let root = dir.path().to_path_buf();
    std::thread::Builder::new()
        .stack_size(32 << 20)
        .spawn(move || {
            let ctx = OutputContext::from_output_format(OutputFormat::Text, true, true);
            beads_rust::cli::commands::init::execute(Some("t".into()), false, Some(&root), &ctx)
        })
        .unwrap()
        .join()
        .unwrap()
        .unwrap();
    let beads = dir.path().join(".beads");
    let tracker = BrTracker::open(Options {
        db: Some(beads.join("beads.db")),
        actor: Some("test".into()),
        poll: Duration::from_millis(50),
    })
    .unwrap();
    Workspace {
        jsonl: beads.join("issues.jsonl"),
        _dir: dir,
        tracker,
    }
}

fn create(t: &BrTracker, title: &str, f: impl FnOnce(&mut NewIssue)) -> String {
    let mut issue = NewIssue {
        title: title.into(),
        ..NewIssue::default()
    };
    f(&mut issue);
    t.create(&issue).unwrap()
}

fn node<'a>(g: &'a Graph, id: &str) -> &'a Node {
    g.nodes
        .iter()
        .find(|n| n.id == id)
        .unwrap_or_else(|| panic!("{id} not in {g:?}"))
}

fn edge(from: &str, to: &str, kind: &str) -> Edge {
    Edge {
        from: from.into(),
        to: to.into(),
        kind: kind.into(),
    }
}

#[test]
fn graph() {
    let ws = workspace();
    let t = &ws.tracker;
    let epic = create(t, "plan", |i| {
        i.kind = Some("epic".into());
        i.labels = vec![repo_label("andsens/x")];
    });
    let a = create(t, "step a", |i| i.parent = Some(epic.clone()));
    let b = create(t, "step b", |i| {
        i.parent = Some(epic.clone());
        i.description = Some("the second step".into());
    });
    let other = create(t, "elsewhere", |i| i.labels = vec![repo_label("andsens/y")]);
    t.add_edge(&b, &a, None).unwrap();
    t.add_edge(&other, &a, Some("related")).unwrap();

    let g = t.graph().unwrap();
    assert_eq!(g.nodes.len(), 4);
    let nb = node(&g, &b);
    assert_eq!(nb.parent.as_deref(), Some(epic.as_str()));
    assert_eq!(nb.description.as_deref(), Some("the second step"));
    assert!(!nb.ready, "step b is blocked: {nb:?}");
    assert!(node(&g, &a).ready);
    assert_eq!(node(&g, &epic).kind, "epic");
    assert_eq!(node(&g, &epic).labels, [repo_label("andsens/x")]);
    for want in [
        edge(&b, &a, "blocks"),
        edge(&other, &a, "related"),
        edge(&a, &epic, "parent-child"),
    ] {
        assert!(
            g.edges.contains(&want),
            "{want:?} missing from {:?}",
            g.edges
        );
    }

    let sub = g.for_repo("andsens/x");
    let mut ids: Vec<_> = sub.nodes.iter().map(|n| n.id.clone()).collect();
    ids.sort();
    let mut want = vec![a.clone(), b.clone(), epic.clone()];
    want.sort();
    assert_eq!(ids, want);
    assert!(sub.edges.iter().all(|e| e.from != other && e.to != other));

    // every write reached the JSONL
    let jsonl = std::fs::read_to_string(&ws.jsonl).unwrap();
    assert_eq!(jsonl.lines().count(), 4, "{jsonl}");

    t.close(&a, "done").unwrap();
    let g = t.graph().unwrap();
    assert_eq!(node(&g, &a).status, "closed");
    assert!(
        node(&g, &b).ready,
        "step b not ready after its blocker closed"
    );
    assert!(
        std::fs::read_to_string(&ws.jsonl)
            .unwrap()
            .contains("\"closed\"")
    );
}

#[test]
fn writes_go_through_br_rules() {
    let ws = workspace();
    let t = &ws.tracker;
    let a = create(t, "a", |_| {});
    let b = create(t, "b", |_| {});
    t.add_edge(&b, &a, None).unwrap();
    assert!(t.add_edge(&a, &b, None).is_err(), "a cycle got through");
    assert!(
        t.add_edge(&a, "t-nope", None).is_err(),
        "an edge to a missing issue got through"
    );
    assert!(
        t.set_status(&b, "in_progress").is_err(),
        "started blocked work"
    );
    assert!(
        t.set_status(&a, "closed").is_err(),
        "closed through set_status"
    );
    assert!(t.close(&b, "early").is_err(), "closed a blocked issue");
    t.set_status(&a, "in_progress").unwrap();
    assert_eq!(node(&t.graph().unwrap(), &a).status, "in_progress");
}

#[test]
fn changes() {
    let ws = workspace();
    let rx = ws.tracker.changes().unwrap();
    // mtime granularity: let the clock move past the init write
    std::thread::sleep(Duration::from_millis(20));
    create(&ws.tracker, "x", |_| {});
    rx.recv_timeout(Duration::from_secs(10))
        .expect("no change seen after a write");
}

#[test]
fn json_shape() {
    let ws = workspace();
    let empty = serde_json::to_value(ws.tracker.graph().unwrap()).unwrap();
    assert_eq!(empty, serde_json::json!({"nodes": null, "edges": null}));
    let a = create(&ws.tracker, "a", |_| {});
    let v = serde_json::to_value(ws.tracker.graph().unwrap()).unwrap();
    assert_eq!(
        v,
        serde_json::json!({
            "nodes": [{"id": a, "title": "a", "type": "task", "status": "open", "priority": 2, "ready": true}],
            "edges": null,
        })
    );
}
