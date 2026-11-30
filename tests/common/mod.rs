//! A throwaway br workspace, initialised through br's own init, shared by the integration tests.
#![allow(dead_code)] // each test crate uses a part
use std::time::Duration;

use beads_graph::br::{BrTracker, Options};
use beads_graph::tracker::{NewIssue, Tracker};
use beads_rust::cli::OutputFormat;
use beads_rust::output::OutputContext;

pub struct Workspace {
    pub dir: tempfile::TempDir,
    pub jsonl: std::path::PathBuf,
    pub tracker: BrTracker,
}

pub fn workspace() -> Workspace {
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
        user_actor: Some("me".into()),
        poll: Duration::from_millis(50),
    })
    .unwrap();
    Workspace {
        jsonl: beads.join("issues.jsonl"),
        dir,
        tracker,
    }
}

pub fn create(t: &BrTracker, title: &str, f: impl FnOnce(&mut NewIssue)) -> String {
    let mut issue = NewIssue {
        title: title.into(),
        ..NewIssue::default()
    };
    f(&mut issue);
    t.create(&issue).unwrap()
}
