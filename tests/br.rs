//! The br tracker against a throwaway workspace.
mod common;

use std::time::Duration;

use beads_graph::tracker::{Edge, Graph, Node, Suggest, Tracker, repo_label};
use common::{create, workspace};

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

/// aim-fal.87: the `suggest` object in an issue's agent_context, set as `br update --agent-context` sets it
#[test]
fn suggestion_from_agent_context() {
    let ws = workspace();
    let t = &ws.tracker;
    let with = create(t, "with", |_| {});
    let without = create(t, "without", |_| {});
    let db = ws.dir.path().join(".beads/beads.db");
    let id = with.clone();
    std::thread::Builder::new()
        .stack_size(32 << 20)
        .spawn(move || {
            let mut storage = beads_rust::storage::SqliteStorage::open(&db).unwrap();
            let update = beads_rust::storage::IssueUpdate {
                agent_context: Some(Some(r#"{"keep":true,"suggest":{"model":"claude/claude-haiku-5-5","effort":"low"}}"#.into())),
                ..Default::default()
            };
            storage.update_issue(&id, &update, "test").unwrap();
        })
        .unwrap()
        .join()
        .unwrap();
    let g = t.graph().unwrap();
    assert_eq!(
        node(&g, &with).suggest,
        Some(Suggest { model: Some("claude/claude-haiku-5-5".into()), effort: Some("low".into()) })
    );
    assert_eq!(node(&g, &without).suggest, None);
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
        i.acceptance = Some("- [ ] one\n- [x] two".into());
    });
    let other = create(t, "elsewhere", |i| i.labels = vec![repo_label("andsens/y")]);
    t.add_edge(&b, &a, None).unwrap();
    t.add_edge(&other, &a, Some("related")).unwrap();

    let g = t.graph().unwrap();
    assert_eq!(g.nodes.len(), 4);
    let nb = node(&g, &b);
    assert_eq!(nb.parent.as_deref(), Some(epic.as_str()));
    assert_eq!(nb.description.as_deref(), Some("the second step"));
    assert_eq!(nb.acceptance.as_deref(), Some("- [ ] one\n- [x] two"));
    assert_eq!(
        node(&g, &a).acceptance,
        None,
        "acceptance is left out when empty"
    );
    assert!(!nb.ready, "step b is blocked: {nb:?}");
    assert!(nb.blocked, "step b not in br's blocked set: {nb:?}");
    assert!(node(&g, &a).ready);
    assert!(!node(&g, &a).blocked);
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
    assert!(!node(&g, &b).blocked);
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
    assert_eq!(empty, serde_json::json!({"nodes": [], "edges": []}));
    let a = create(&ws.tracker, "a", |_| {});
    let v = serde_json::to_value(ws.tracker.graph().unwrap()).unwrap();
    assert_eq!(
        v,
        serde_json::json!({
            "nodes": [{"id": a, "title": "a", "type": "task", "status": "open", "priority": 2, "ready": true}],
            "edges": [],
        })
    );
}

#[test]
fn comments_through_br() {
    let ws = workspace();
    let t = &ws.tracker;
    let a = create(t, "a", |_| {});
    assert!(t.comments(&a).unwrap().is_empty());
    let plain = t.add_comment(&a, "a note", false).unwrap();
    assert_eq!(
        (plain.author.as_str(), plain.text.as_str(), plain.steering),
        ("me", "a note", false)
    );
    let held = t.add_comment(&a, "  stop after the tests  ", true).unwrap();
    assert!(held.steering);
    assert_eq!(held.text, "stop after the tests");
    let list = t.comments(&a).unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].text, "a note");
    assert!(list[1].steering);
    assert!(
        t.add_comment(&a, "  ", false).is_err(),
        "an empty comment got through"
    );
    assert!(t.add_comment("t-nope", "x", false).is_err());
    assert!(t.comments("t-nope").is_err());
    // br stores the marker, so `br show` tells an agent the message was held back
    let jsonl = std::fs::read_to_string(&ws.jsonl).unwrap();
    assert!(
        jsonl.contains("Steering held back while the node is blocked: stop after the tests"),
        "{jsonl}"
    );
}

/// The actors of an issue's events, newest first, read through br's storage.
fn actors(ws: &common::Workspace, id: &str) -> Vec<String> {
    let beads = ws.dir.path().join(".beads");
    let id = id.to_string();
    std::thread::Builder::new()
        .stack_size(32 << 20)
        .spawn(move || {
            let mut cli = beads_rust::config::CliOverrides::default();
            cli.db = Some(beads.join("beads.db"));
            let res = beads_rust::config::open_storage_with_cli(&beads, &cli).unwrap();
            res.storage
                .get_events(&id, 0)
                .unwrap()
                .into_iter()
                .map(|e| e.actor)
                .collect::<Vec<_>>()
        })
        .unwrap()
        .join()
        .unwrap()
}

#[test]
fn hand_writes_rename_close_and_reopen_as_the_user() {
    let ws = workspace();
    let t = &ws.tracker;
    let a = create(t, "a", |_| {});

    t.set_title(&a, "  Upload retries  ").unwrap();
    assert_eq!(node(&t.graph().unwrap(), &a).title, "Upload retries");
    assert!(
        t.set_title(&a, "   ").is_err(),
        "an empty title got through"
    );
    assert!(
        t.set_title(&a, &"x".repeat(501)).is_err(),
        "a title past br's limit got through"
    );
    // longer than the filing rule's 40 is the view's hint, not a refusal
    t.set_title(&a, &"y".repeat(60)).unwrap();
    assert!(t.set_title("t-nope", "x").is_err());

    let o = t.status_options(&a).unwrap();
    assert_eq!(o.status, "open");
    assert_eq!(o.targets, ["in_progress", "blocked", "deferred"]);
    assert!(o.close && !o.reopen);

    t.set_status(&a, "deferred").unwrap();
    assert_eq!(node(&t.graph().unwrap(), &a).status, "deferred");
    t.set_status(&a, "open").unwrap();

    assert!(t.reopen(&a, "").is_err(), "reopened an open issue");
    t.close(&a, "done").unwrap();
    let o = t.status_options(&a).unwrap();
    assert_eq!(o.status, "closed");
    assert!(o.targets.is_empty() && !o.close && o.reopen);
    assert!(
        t.set_status(&a, "open").is_err(),
        "a closed issue changed status without a reopen"
    );
    t.reopen(&a, "not done after all").unwrap();
    assert_eq!(node(&t.graph().unwrap(), &a).status, "open");
    assert!(
        std::fs::read_to_string(&ws.jsonl)
            .unwrap()
            .contains("Upload retries")
            || std::fs::read_to_string(&ws.jsonl)
                .unwrap()
                .contains(&"y".repeat(60))
    );

    // the hand writes carry the user's actor, the create the configured one
    let who = actors(&ws, &a);
    assert_eq!(who.last().map(String::as_str), Some("test"), "{who:?}");
    assert!(who[..who.len() - 1].iter().all(|w| w == "me"), "{who:?}");
    assert!(who.len() >= 7, "{who:?}");
}

#[test]
fn status_options_leave_out_starting_blocked_work() {
    let ws = workspace();
    let t = &ws.tracker;
    let a = create(t, "a", |_| {});
    let b = create(t, "b", |_| {});
    t.add_edge(&b, &a, None).unwrap();
    let o = t.status_options(&b).unwrap();
    assert!(!o.targets.iter().any(|s| s == "in_progress"), "{o:?}");
    assert_eq!(o.blockers, [a.as_str()]);
    t.set_status(&a, "in_progress").unwrap();
    let o = t.status_options(&a).unwrap();
    assert_eq!(o.targets, ["open", "blocked", "deferred"]);
}
