//! The HTTP API of docs/contracts.md, section 2, against a throwaway br workspace.
mod common;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::process::{Command, Stdio};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use beads_graph::dev::{Dev, file_under};
use beads_graph::serve::{LayoutStore, Timing, router, router_with};
use beads_graph::tracker::{Graph, Tracker, repo_label};
use common::{Workspace, create, workspace};
use http_body_util::BodyExt;
use tower::ServiceExt;

fn app(ws: &Workspace) -> Router {
    router(ws.tracker.clone(), store(ws), None).unwrap()
}

fn store(ws: &Workspace) -> LayoutStore {
    LayoutStore::new(ws.dir.path().join("state"))
}

async fn send(app: &Router, req: Request<Body>) -> (StatusCode, Vec<u8>) {
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let body = res.into_body().collect().await.unwrap().to_bytes().to_vec();
    (status, body)
}

/// Reads the event stream until `want` shows up
async fn expect_frame(body: &mut Body, want: &str) {
    let mut seen = String::new();
    tokio::time::timeout(Duration::from_secs(10), async {
        while !seen.contains(want) {
            let frame = body.frame().await.expect("stream ended").unwrap();
            if let Ok(data) = frame.into_data() {
                seen.push_str(&String::from_utf8_lossy(&data));
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("no {want:?}; got {seen:?}"));
}

async fn get(app: &Router, uri: &str) -> (StatusCode, Vec<u8>) {
    send(app, Request::get(uri).body(Body::empty()).unwrap()).await
}

async fn put_json(app: &Router, uri: &str, body: &str) -> StatusCode {
    let req = Request::put(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    send(app, req).await.0
}

async fn post_json(app: &Router, uri: &str, body: serde_json::Value) -> (StatusCode, Vec<u8>) {
    let req = Request::post(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    send(app, req).await
}

#[tokio::test(flavor = "multi_thread")]
async fn graph_whole_and_by_repo() {
    let ws = workspace();
    let t = &ws.tracker;
    let epic = create(t, "plan", |i| i.labels = vec![repo_label("o/x")]);
    let a = create(t, "a", |i| i.parent = Some(epic.clone()));
    create(t, "elsewhere", |i| i.labels = vec![repo_label("o/y")]);
    let app = app(&ws);

    let (status, body) = get(&app, "/api/graph").await;
    assert_eq!(status, StatusCode::OK);
    let whole: Graph = serde_json::from_slice(&body).unwrap();
    assert_eq!(whole, t.graph().unwrap());
    assert_eq!(whole.nodes.len(), 3);

    let (status, body) = get(&app, "/api/graph?repo=o%2Fx").await;
    assert_eq!(status, StatusCode::OK);
    let part: Graph = serde_json::from_slice(&body).unwrap();
    assert_eq!(part, whole.for_repo("o/x"));
    let mut ids: Vec<_> = part.nodes.iter().map(|n| n.id.clone()).collect();
    ids.sort();
    let mut want = vec![epic, a];
    want.sort();
    assert_eq!(ids, want);

    let (_, body) = get(&app, "/api/graph?repo=o/none").await;
    let none: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(none, serde_json::json!({"nodes": [], "edges": []}));
}

#[tokio::test(flavor = "multi_thread")]
async fn camera_is_stored_per_view_across_restarts() {
    let ws = workspace();
    let app = app(&ws);
    // none stored yet: the view zooms to fit
    let (status, _) = get(&app, "/api/camera?view=everything").await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let all = serde_json::json!({"x": 12.5, "y": -3.0, "zoom": 0.25});
    let repo = serde_json::json!({"x": 1.0, "y": 2.0, "zoom": 1.5});
    assert_eq!(
        put_json(&app, "/api/camera?view=everything", &all.to_string()).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        put_json(
            &app,
            "/api/camera?view=repo%3Aandsens%2Fbeads-graph",
            &repo.to_string()
        )
        .await,
        StatusCode::NO_CONTENT
    );
    // replacing the layout leaves the cameras alone
    put_json(&app, "/api/layout", r#"{"positions": {}}"#).await;

    // a fresh server on the same files: a restart
    let again = self::app(&ws);
    for (view, want) in [
        ("everything", &all),
        ("repo%3Aandsens%2Fbeads-graph", &repo),
    ] {
        let (status, body) = get(&again, &format!("/api/camera?view={view}")).await;
        assert_eq!(status, StatusCode::OK, "{view}");
        assert_eq!(
            &serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            want,
            "{view}"
        );
    }

    for (uri, body) in [
        ("/api/camera", all.to_string()),
        ("/api/camera?view=", all.to_string()),
        (
            "/api/camera?view=everything",
            r#"{"x": 0, "y": 0, "zoom": 0}"#.to_string(),
        ),
        (
            "/api/camera?view=everything",
            r#"{"x": "left", "y": 0, "zoom": 1}"#.to_string(),
        ),
    ] {
        let status = put_json(&again, uri, &body).await;
        assert!(status.is_client_error(), "{uri} {body} got {status}");
    }
    let (_, body) = get(&again, "/api/camera?view=everything").await;
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        all,
        "a rejected PUT changed the camera"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn layout_is_stored_across_restarts() {
    let ws = workspace();
    let app = app(&ws);
    let (status, body) = get(&app, "/api/layout").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({"positions": {}})
    );

    let layout = serde_json::json!({"positions": {
        "t-1": {"x": 1.5, "y": -2.0, "pinned": true},
        "t-2": {"x": 0.0, "y": 3.25, "pinned": false},
    }});
    assert_eq!(
        put_json(&app, "/api/layout", &layout.to_string()).await,
        StatusCode::NO_CONTENT
    );
    // a fresh server on the same file: a restart
    let again = self::app(&ws);
    let (_, body) = get(&again, "/api/layout").await;
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        layout
    );

    // PUT replaces, it doesn't merge
    let smaller = serde_json::json!({"positions": {"t-3": {"x": 1.0, "y": 1.0, "pinned": false}}});
    put_json(&again, "/api/layout", &smaller.to_string()).await;
    let (_, body) = get(&again, "/api/layout").await;
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        smaller
    );

    let bad = put_json(
        &again,
        "/api/layout",
        r#"{"positions": {"t-1": {"x": "left"}}}"#,
    )
    .await;
    assert!(bad.is_client_error(), "a malformed layout got {bad}");
    let (_, body) = get(&again, "/api/layout").await;
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        smaller,
        "a rejected PUT changed the layout"
    );
}

/// The graph files sit in the repository beside the br store, the cameras in the state of the machine; the files of
/// before aim-fal.62 move over once (aim-fal.62)
#[test]
fn graph_files_in_the_repo() {
    use std::path::Path;
    let state = tempfile::tempdir().unwrap();
    // SAFETY: the only test in this binary that reads or writes the environment
    unsafe { std::env::set_var("XDG_STATE_HOME", state.path()) };
    let a = LayoutStore::for_workspace(Path::new("/w/a/.beads")).unwrap();
    let b = LayoutStore::for_workspace(Path::new("/w/b/.beads")).unwrap();
    assert_eq!(a.path(), Path::new("/w/a/.beads/graph/layout.json"));
    assert_eq!(a.icons_path(), Path::new("/w/a/.beads/graph/icons.json"));
    assert_eq!(
        a.cameras_path(),
        state
            .path()
            .join("beads-graph/%2Fw%2Fa%2F.beads.cameras.json")
    );
    assert_ne!(a.cameras_path(), b.cameras_path());

    // the old files, keyed by the absolute path of the store
    let repo = tempfile::tempdir().unwrap();
    let beads = repo.path().join(".beads");
    std::fs::create_dir_all(&beads).unwrap();
    let name = beads
        .canonicalize()
        .unwrap()
        .to_string_lossy()
        .replace('%', "%25")
        .replace('/', "%2F");
    let old = |suffix: &str| state.path().join(format!("beads-graph/{name}{suffix}"));
    std::fs::create_dir_all(state.path().join("beads-graph")).unwrap();
    std::fs::write(
        old(".json"),
        r#"{"positions":{"t-b":{"x":3.0,"y":4.0,"pinned":true},"t-a":{"x":1.5,"y":-2.0,"pinned":true}},"routes":{}}"#,
    )
    .unwrap();
    std::fs::write(old(".icons.json"), r#"{"icons":{"t-a":"<svg/>"}}"#).unwrap();
    std::fs::write(old(".placement.json"), r#"{"auto":false}"#).unwrap();
    std::fs::write(old(".sections.json"), r#"{"sections":[{"id":"x"}]}"#).unwrap();
    std::fs::write(
        old(".cameras.json"),
        r#"{"everything":{"x":0,"y":0,"zoom":1}}"#,
    )
    .unwrap();
    // a graph file already in the repo stays as it is
    std::fs::create_dir_all(beads.join("graph")).unwrap();
    std::fs::write(beads.join("graph/sections.json"), "{\"sections\":[]}\n").unwrap();

    let s = LayoutStore::for_workspace(&beads).unwrap();
    let read = |f: &str| std::fs::read_to_string(beads.join("graph").join(f)).unwrap();
    assert_eq!(
        read("layout.json"),
        r#"{
  "positions": {
    "t-a": {"pinned":true,"x":1.5,"y":-2.0},
    "t-b": {"pinned":true,"x":3.0,"y":4.0}
  },
  "routes": {}
}
"#
    );
    assert_eq!(
        read("icons.json"),
        "{\n  \"icons\": {\n    \"t-a\": \"<svg/>\"\n  }\n}\n"
    );
    assert_eq!(read("placement.json"), "{\n  \"auto\": false\n}\n");
    assert_eq!(read("sections.json"), "{\"sections\":[]}\n");
    assert!(
        !beads.join("graph/cameras.json").exists(),
        "cameras stay on the machine"
    );
    assert!(old(".json").exists(), "the old file stays as a backup");
    assert_eq!(s.cameras_path(), old(".cameras.json"));

    // once: a later start leaves the repo files as they are
    std::fs::write(old(".placement.json"), r#"{"auto":true}"#).unwrap();
    LayoutStore::for_workspace(&beads).unwrap();
    assert_eq!(read("placement.json"), "{\n  \"auto\": false\n}\n");
}

/// The graph files are written for git: one entry per line, keys sorted, deeper levels on the line of their entry
#[test]
fn stable_json_one_entry_per_line() {
    let v = serde_json::json!({
        "sections": [{"ids": ["a", "b"], "id": "p/core"}, {"id": "q"}],
        "routes": {"a b": [{"x": 1.0, "y": 2.0}]},
        "empty": {},
        "n": 1
    });
    assert_eq!(
        String::from_utf8(beads_graph::serve::stable_json(&v).unwrap()).unwrap(),
        r#"{
  "empty": {},
  "n": 1,
  "routes": {
    "a b": [{"x":1.0,"y":2.0}]
  },
  "sections": [
    {"id":"p/core","ids":["a","b"]},
    {"id":"q"}
  ]
}
"#
    );
}

/// A graph file changed under the core (a commit pulled from another machine) reaches the views as an event to fetch
/// it whole; the core reads the new content (aim-fal.62)
#[tokio::test(flavor = "multi_thread")]
async fn graph_file_changed_outside() {
    let ws = workspace();
    let app = app(&ws);
    let mut body = events(&app).await;
    let dir = ws.dir.path().join("state");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("layout.json"),
        r#"{"positions":{"t-x":{"x":7.0,"y":8.0,"pinned":true}}}"#,
    )
    .unwrap();
    expect_frame(&mut body, "event: layout\ndata:\n\n").await;
    assert_eq!(layout_of(&app).await["positions"]["t-x"]["x"], 7.0);
    std::fs::write(dir.join("icons.json"), r#"{"icons":{}}"#).unwrap();
    expect_frame(&mut body, "event: icons\ndata:\n\n").await;
    std::fs::write(dir.join("sections.json"), r#"{"sections":[]}"#).unwrap();
    expect_frame(&mut body, "event: sections\ndata:\n\n").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn view_is_embedded() {
    let ws = workspace();
    let app = app(&ws);
    let res = app
        .clone()
        .oneshot(
            Request::get("/?scope=repo&repo=o/x")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()[header::CONTENT_TYPE], "text/html");
    let body = res.into_body().collect().await.unwrap().to_bytes();
    let html = String::from_utf8_lossy(&body);
    assert!(html.contains("app.js"), "{html}");

    for asset in ["/app.js", "/style.css"] {
        let (status, body) = get(&app, asset).await;
        assert_eq!(status, StatusCode::OK, "{asset}");
        assert!(!body.is_empty(), "{asset}");
    }
    assert_eq!(get(&app, "/nope.js").await.0, StatusCode::NOT_FOUND);
}

#[tokio::test(flavor = "multi_thread")]
async fn events_after_a_write() {
    let ws = workspace();
    let app = app(&ws);
    let res = app
        .clone()
        .oneshot(Request::get("/api/events").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()[header::CONTENT_TYPE], "text/event-stream");
    let mut body = res.into_body();

    // mtime granularity: let the clock move past the init write
    tokio::time::sleep(Duration::from_millis(20)).await;
    let tracker = ws.tracker.clone();
    tokio::task::spawn_blocking(move || create(&tracker, "x", |_| {}))
        .await
        .unwrap();

    expect_frame(&mut body, "event: graph\ndata:\n\n").await;
}

/// A web dir whose build (a shell line standing in for npm and esbuild) copies static/ and src/ into dist/, and fails
/// when a source says "bad"
fn web_dir() -> (tempfile::TempDir, Dev) {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("src")).unwrap();
    std::fs::create_dir_all(dir.path().join("static")).unwrap();
    std::fs::write(dir.path().join("static/index.html"), "<p>dev view</p>").unwrap();
    std::fs::write(dir.path().join("src/main.ts"), "one").unwrap();
    let dev = Dev {
        web_dir: dir.path().to_path_buf(),
        build: [
            "sh",
            "-c",
            "! grep -q bad src/* && rm -rf dist && mkdir dist && cp static/* dist/ && cat src/* > dist/app.js",
        ]
        .map(String::from)
        .into(),
        poll: Duration::from_millis(50),
        feedback_parent: None,
    };
    (dir, dev)
}

#[tokio::test(flavor = "multi_thread")]
async fn dev_serves_from_disk_and_reloads_after_a_rebuild() {
    let ws = workspace();
    let (web, dev) = web_dir();
    let app = router(ws.tracker.clone(), store(&ws), Some(dev)).unwrap();

    // built at start, served from disk
    let (status, body) = get(&app, "/").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"<p>dev view</p>");
    assert_eq!(get(&app, "/app.js").await.1, b"one");
    assert_eq!(get(&app, "/../Cargo.toml").await.0, StatusCode::NOT_FOUND);

    let res = app
        .clone()
        .oneshot(Request::get("/api/events").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let mut events = res.into_body();
    tokio::time::sleep(Duration::from_millis(20)).await;
    std::fs::write(web.path().join("src/main.ts"), "two").unwrap();
    expect_frame(&mut events, "event: reload\ndata:\n\n").await;
    assert_eq!(get(&app, "/app.js").await.1, b"two");

    // a failed rebuild sends nothing and leaves dist as it was; the next good one reloads again
    std::fs::write(web.path().join("src/main.ts"), "bad").unwrap();
    let quiet = tokio::time::timeout(Duration::from_millis(600), events.frame()).await;
    assert!(quiet.is_err(), "a frame after a failed build: {quiet:?}");
    assert_eq!(get(&app, "/app.js").await.1, b"two");
    std::fs::write(web.path().join("static/index.html"), "<p>three</p>").unwrap();
    std::fs::write(web.path().join("src/main.ts"), "three").unwrap();
    expect_frame(&mut events, "event: reload\ndata:\n\n").await;
    assert_eq!(get(&app, "/").await.1, b"<p>three</p>");
}

#[tokio::test(flavor = "multi_thread")]
async fn dev_fails_at_start_when_the_build_does() {
    let ws = workspace();
    let (_web, mut dev) = web_dir();
    dev.build = ["sh", "-c", "exit 3"].map(String::from).into();
    assert!(router(ws.tracker.clone(), store(&ws), Some(dev)).is_err());

    let (_web, mut dev) = web_dir();
    dev.web_dir = dev.web_dir.join("nope");
    assert!(router(ws.tracker.clone(), store(&ws), Some(dev)).is_err());
}

#[test]
fn dev_paths_stay_under_dist() {
    let root = std::path::Path::new("/d");
    assert_eq!(file_under(root, "a/b.js").unwrap(), root.join("a/b.js"));
    assert_eq!(file_under(root, "./x").unwrap(), root.join("x"));
    assert!(file_under(root, "a/../../etc/passwd").is_none());
    assert!(file_under(root, "..").is_none());
}

/// The binary as a bridge starts it: the URL on the first line of stdout, the API behind it.
#[test]
fn serve_prints_its_url_first() {
    let ws = workspace();
    let state = tempfile::tempdir().unwrap();
    let id = create(&ws.tracker, "x", |_| {});
    let mut child = Command::new(env!("CARGO_BIN_EXE_beads-graph"))
        .arg("serve")
        .arg("--db")
        .arg(ws.dir.path().join(".beads/beads.db"))
        .env("XDG_STATE_HOME", state.path())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let url = line
        .strip_prefix("listening ")
        .unwrap_or_else(|| panic!("first line: {line:?}"))
        .trim();
    let addr = url
        .strip_prefix("http://127.0.0.1:")
        .and_then(|rest| rest.strip_suffix('/'))
        .unwrap_or_else(|| panic!("not a loopback URL: {url}"));
    let port: u16 = addr.parse().unwrap();
    assert_ne!(port, 0);

    let mut conn = TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(
        conn,
        "GET /api/graph HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let mut res = String::new();
    conn.read_to_string(&mut res).unwrap();
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(res.starts_with("HTTP/1.1 200"), "{res}");
    assert!(res.contains(&format!("\"id\":\"{id}\"")), "{res}");
}

#[tokio::test(flavor = "multi_thread")]
async fn annotations_only_in_dev_mode() {
    let ws = workspace();
    let app = app(&ws);
    assert_eq!(
        get(&app, "/api/dev/annotations").await.0,
        StatusCode::NOT_FOUND
    );
    let note = serde_json::json!({"text": "t", "nodeId": null, "x": 0.0, "y": 0.0, "url": "u"});
    assert_eq!(
        post_json(&app, "/api/dev/annotations", note.clone())
            .await
            .0,
        StatusCode::NOT_FOUND
    );

    // dev mode without a feedback parent: dev mode shows, notes can't be filed
    let (_web, dev) = web_dir();
    let app = router(ws.tracker.clone(), store(&ws), Some(dev)).unwrap();
    let (status, body) = get(&app, "/api/dev/annotations").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({"annotations": []})
    );
    assert_eq!(
        post_json(&app, "/api/dev/annotations", note).await.0,
        StatusCode::CONFLICT
    );

    let (_web, mut dev) = web_dir();
    dev.feedback_parent = Some("t-nope".into());
    assert!(router(ws.tracker.clone(), store(&ws), Some(dev)).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn annotations_filed_as_issues_and_read_back() {
    let ws = workspace();
    let t = &ws.tracker;
    let idea = create(t, "idea", |i| i.labels = vec!["acct:private".into()]);
    let step = create(t, "step", |i| i.parent = Some(idea.clone()));
    let feedback = create(t, "view feedback", |_| {});
    let (_web, mut dev) = web_dir();
    dev.feedback_parent = Some(feedback.clone());
    let app = router(t.clone(), store(&ws), Some(dev)).unwrap();

    let url = format!("http://127.0.0.1:1/?scope=idea&id={idea}&focus={step}");
    let (status, body) = post_json(
        &app,
        "/api/dev/annotations",
        serde_json::json!({"text": "move this label left\nit hides the edge", "nodeId": step, "x": 12.5, "y": -3.0, "url": url}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let on_node = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (_, body) = post_json(
        &app,
        "/api/dev/annotations",
        serde_json::json!({"text": "empty corner", "nodeId": null, "x": 1.0, "y": 2.0, "url": "u"}),
    )
    .await;
    let in_space = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    let g = t.graph().unwrap();
    let issue = g.nodes.iter().find(|n| n.id == on_node).unwrap();
    assert_eq!(issue.parent.as_deref(), Some(feedback.as_str()));
    assert_eq!(issue.kind, "task");
    assert_eq!(issue.title, "move this label left …");
    assert_eq!(issue.labels, ["acct:private", "view-feedback"]);
    let description = issue.description.as_deref().unwrap();
    for want in [
        "move this label left\nit hides the edge",
        &format!("Node: {step}"),
        "At: 12.5, -3",
        &format!("View: {url}"),
    ] {
        assert!(
            description.contains(want),
            "{want:?} not in {description:?}"
        );
    }
    let spaced = g.nodes.iter().find(|n| n.id == in_space).unwrap();
    assert_eq!(spaced.labels, ["acct:shared", "view-feedback"]);

    let (status, body) = get(&app, "/api/dev/annotations").await;
    assert_eq!(status, StatusCode::OK);
    let mut got = serde_json::from_slice::<serde_json::Value>(&body).unwrap();
    let list = got["annotations"].as_array_mut().unwrap();
    list.sort_by_key(|n| n["id"].as_str().unwrap().to_string());
    let mut want = vec![
        serde_json::json!({"id": on_node, "text": "move this label left\nit hides the edge", "nodeId": step, "x": 12.5, "y": -3.0, "url": url}),
        serde_json::json!({"id": in_space, "text": "empty corner", "nodeId": null, "x": 1.0, "y": 2.0, "url": "u"}),
    ];
    want.sort_by_key(|n| n["id"].as_str().unwrap().to_string());
    assert_eq!(*list, want);

    // closed notes are done; empty text isn't a note
    let tracker = t.clone();
    let done = on_node.clone();
    tokio::task::spawn_blocking(move || tracker.close(&done, "fixed"))
        .await
        .unwrap()
        .unwrap();
    let (_, body) = get(&app, "/api/dev/annotations").await;
    let got = serde_json::from_slice::<serde_json::Value>(&body).unwrap();
    assert_eq!(got["annotations"].as_array().unwrap().len(), 1);
    assert_eq!(got["annotations"][0]["id"], in_space.as_str());
    let (status, _) = post_json(
        &app,
        "/api/dev/annotations",
        serde_json::json!({"text": "  ", "nodeId": null, "x": 0.0, "y": 0.0, "url": "u"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

async fn patch_json(app: &Router, uri: &str, body: serde_json::Value) -> StatusCode {
    let req = Request::patch(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    send(app, req).await.0
}

async fn events(app: &Router) -> Body {
    let res = app
        .clone()
        .oneshot(Request::get("/api/events").body(Body::empty()).unwrap())
        .await
        .unwrap();
    res.into_body()
}

async fn layout_of(app: &Router) -> serde_json::Value {
    let (_, body) = get(app, "/api/layout").await;
    serde_json::from_slice(&body).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn layout_patch_merges_and_is_announced() {
    let ws = workspace();
    let app = app(&ws);
    let start = serde_json::json!({"positions": {
        "t-1": {"x": 1.0, "y": 1.0, "pinned": false},
        "t-2": {"x": 2.0, "y": 2.0, "pinned": false},
    }});
    let mut ev = events(&app).await;
    put_json(&app, "/api/layout", &start.to_string()).await;
    expect_frame(&mut ev, r#"event: layout"#).await;

    let mut ev = events(&app).await;
    let status = patch_json(
        &app,
        "/api/layout",
        serde_json::json!({"positions": {"t-2": null, "t-3": {"x": 3.0, "y": -3.0, "pinned": true}}}),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    expect_frame(
        &mut ev,
        r#"event: layout
data: {"positions":{"t-2":null,"t-3":{"x":3.0,"y":-3.0,"pinned":true}}}"#,
    )
    .await;
    assert_eq!(
        layout_of(&app).await,
        serde_json::json!({"positions": {
            "t-1": {"x": 1.0, "y": 1.0, "pinned": false},
            "t-3": {"x": 3.0, "y": -3.0, "pinned": true},
        }})
    );
}

async fn mcp(app: &Router, method: &str, params: serde_json::Value) -> serde_json::Value {
    let (status, body) = post_json(
        app,
        "/mcp",
        serde_json::json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["id"], 1, "{v}");
    v
}

/// A tool call as the anonymous agent (`placer`), which holds a lock on everything for the writes (aim-fal.73)
async fn tool(app: &Router, name: &str, args: serde_json::Value) -> (bool, serde_json::Value) {
    if WRITES.contains(&name) {
        let (err, r) = raw_tool(
            app,
            "layout_lock",
            serde_json::json!({"scope": "everything"}),
        )
        .await;
        assert!(!err, "{r}");
    }
    raw_tool(app, name, args).await
}

/// The tools that write, which need a lock
const WRITES: &[&str] = &[
    "layout_place",
    "layout_move",
    "layout_arrange",
    "layout_route",
    "graph_icon_set",
    "layout_section_set",
];

async fn raw_tool(app: &Router, name: &str, args: serde_json::Value) -> (bool, serde_json::Value) {
    let v = mcp(
        app,
        "tools/call",
        serde_json::json!({"name": name, "arguments": args}),
    )
    .await;
    let r = &v["result"];
    (r["isError"] == true, r["structuredContent"].clone())
}

/// [`tool`] as the agent `agent` (`/mcp?agent=`)
async fn tool_as(
    app: &Router,
    agent: &str,
    name: &str,
    args: serde_json::Value,
) -> (bool, serde_json::Value) {
    let (status, body) = post_json(
        app,
        &format!("/mcp?agent={agent}"),
        serde_json::json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let r = &v["result"];
    (r["isError"] == true, r["structuredContent"].clone())
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp_handshake() {
    let ws = workspace();
    let app = app(&ws);
    let v = mcp(
        &app,
        "initialize",
        serde_json::json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}),
    )
    .await;
    assert_eq!(v["result"]["protocolVersion"], "2025-06-18");
    assert!(
        v["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("Compact comes first")
    );
    // compactness first, crossings a minor cost (aim-fal.86)
    assert!(
        v["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("never spread a layout out to remove them")
    );
    // how to link to a node: at the address the agent came in on, a placeholder for anything else
    assert!(
        v["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("(http://<this server's host:port>/?focus=aim-fal.5)")
    );
    for (host, link) in [
        (
            "127.0.0.1:8730",
            Some("(http://127.0.0.1:8730/?focus=aim-fal.5)"),
        ),
        (
            "localhost:4000",
            Some("(http://localhost:4000/?focus=aim-fal.5)"),
        ),
        ("evil.example:8730", None),
    ] {
        let req = Request::post("/mcp")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::HOST, host)
            .body(Body::from(
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#,
            ))
            .unwrap();
        let (status, body) = send(&app, req).await;
        assert_eq!(status, StatusCode::OK);
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let text = v["result"]["instructions"].as_str().unwrap();
        let link = link.unwrap_or("(http://<this server's host:port>/?focus=aim-fal.5)");
        assert!(text.contains(link), "{host}: {text}");
    }
    // a notification gets 202 and no body
    let (status, body) = post_json(
        &app,
        "/mcp",
        serde_json::json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert!(body.is_empty());
    let v = mcp(&app, "tools/list", serde_json::json!({})).await;
    let names: Vec<_> = v["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        names,
        [
            "layout_read",
            "layout_place",
            "layout_move",
            "layout_arrange",
            "layout_route",
            "layout_metrics",
            "layout_render",
            "graph_icon_set",
            "graph_archive",
            "layout_unplaced",
            "layout_lock",
            "graph_highlight"
        ]
    );
    // Claude Code cuts server instructions and the description of a tool loaded upfront at 4,096 characters
    // (CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH; code.claude.com/docs/en/mcp, "Tool search for MCP server authors").
    // The instructions stay well under it with the link added, each description under it with some room (aim-fal.61).
    let tools = v["result"]["tools"].as_array().unwrap();
    for t in tools {
        let d = t["description"].as_str().unwrap();
        let n = d.chars().count();
        assert!(n <= 3840, "{}: description of {n} characters", t["name"]);
    }
    for (name, hint) in [
        ("layout_read", "Projects."),
        ("layout_read", "How to rearrange a tree:"),
        ("layout_place", "Rules for every scheme:"),
        ("layout_place", "The checks:"),
        ("layout_place", "5. Keep it compact"),
        ("layout_place", "never spread a section out to remove one"),
        (
            "layout_route",
            "A plain crossing with another edge needs no route.",
        ),
        ("layout_metrics", "never a wide ring"),
        ("layout_route", "8. Edges are drawn straight"),
        ("layout_metrics", "11. Sections of mixed schemes."),
        ("layout_arrange", "A shortcut, if you want it"),
    ] {
        let t = tools.iter().find(|t| t["name"] == name).unwrap();
        assert!(
            t["description"].as_str().unwrap().contains(hint),
            "{name}: {hint}"
        );
    }
    let v = mcp(
        &app,
        "initialize",
        serde_json::json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}),
    )
    .await;
    let n = v["result"]["instructions"]
        .as_str()
        .unwrap()
        .chars()
        .count();
    assert!(n <= 3200, "instructions of {n} characters");

    let v = mcp(&app, "nope", serde_json::json!({})).await;
    assert_eq!(v["error"]["code"], -32601);

    // a page elsewhere doesn't get in through the browser
    let req = Request::post("/mcp")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ORIGIN, "https://evil.example")
        .body(Body::from(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#))
        .unwrap();
    assert_eq!(send(&app, req).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp_places_moves_and_reads() {
    let ws = workspace();
    let t = &ws.tracker;
    let epic = create(t, "plan", |i| i.kind = Some("epic".into()));
    let a = create(t, "a", |i| i.parent = Some(epic.clone()));
    let b = create(t, "b", |i| i.parent = Some(epic.clone()));
    let app = app(&ws);

    let mut ev = events(&app).await;
    let (err, r) = tool(
        &app,
        "layout_place",
        serde_json::json!({"positions": {epic.clone(): {"x": 0, "y": 0}, a.clone(): {"x": 100, "y": 0}, b.clone(): {"x": 105, "y": 0}}}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(r["placed"], 3);
    // a and b sit on top of each other
    assert_eq!(r["checks"]["overlaps"].as_array().unwrap().len(), 1, "{r}");
    expect_frame(
        &mut ev,
        &format!(r#""{a}":{{"x":100.0,"y":0.0,"pinned":true}}"#),
    )
    .await;

    let (err, r) = tool(
        &app,
        "layout_move",
        serde_json::json!({"ids": [b.clone()], "dx": -205, "dy": 0}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(r["moved"], 1);
    assert!(
        r["checks"]["overlaps"].as_array().unwrap().is_empty(),
        "{r}"
    );

    let (err, r) = tool(
        &app,
        "layout_move",
        serde_json::json!({"ids": [epic.clone()], "dx": 10, "dy": 10, "subtree": true}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(r["moved"], 3);
    assert_eq!(
        layout_of(&app).await["positions"][&b],
        serde_json::json!({"x": -90.0, "y": 10.0, "pinned": true})
    );

    let (err, r) = tool(
        &app,
        "layout_read",
        serde_json::json!({"around": epic.clone()}),
    )
    .await;
    assert!(!err, "{r}");
    let ids: Vec<_> = r["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids.len(), 3, "{r}");
    // the epic at the top of the tree: a box 92 wide
    assert_eq!(r["nodes"][0]["width"], 92.0);
    assert!(r["nodes"][0]["height"].as_f64().unwrap() >= 15.5);

    let (err, r) = tool(
        &app,
        "layout_read",
        serde_json::json!({"subtree": a.clone()}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(r["nodes"].as_array().unwrap().len(), 1, "{r}");
    let (err, r) = tool(
        &app,
        "layout_read",
        serde_json::json!({"subtree": epic.clone()}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(r["nodes"].as_array().unwrap().len(), 3, "{r}");

    // the agent's mistakes come back as tool errors, and change nothing
    let (err, r) = tool(
        &app,
        "layout_place",
        serde_json::json!({"positions": {"t-nope": {"x": 0, "y": 0}}}),
    )
    .await;
    assert!(err);
    assert!(r["error"].as_str().unwrap().contains("t-nope"), "{r}");
    let (err, _) = tool(&app, "layout_read", serde_json::json!({})).await;
    assert!(err);
}

/// layout_read pages a scope of any size (aim-fal.69): together the pages hold every node, edge and check once
#[tokio::test(flavor = "multi_thread")]
async fn mcp_reads_in_pages() {
    let ws = workspace();
    let t = &ws.tracker;
    let epic = create(t, "plan", |i| i.kind = Some("epic".into()));
    let kids: Vec<String> = (0..5)
        .map(|n| create(t, &format!("k{n}"), |i| i.parent = Some(epic.clone())))
        .collect();
    t.add_edge(&kids[1], &kids[0], Some("blocks")).unwrap();
    t.add_edge(&kids[4], &kids[3], Some("blocks")).unwrap();
    let app = app(&ws);
    // k0 and k4 overlap; the others sit apart
    let mut positions = serde_json::Map::new();
    for (n, id) in kids.iter().enumerate() {
        let x = if n == 4 { 10.0 } else { n as f64 * 200.0 };
        positions.insert(id.clone(), serde_json::json!({"x": x, "y": 0}));
    }
    let (err, r) = tool(
        &app,
        "layout_place",
        serde_json::json!({"positions": positions}),
    )
    .await;
    assert!(!err, "{r}");

    let (err, whole) = tool(
        &app,
        "layout_read",
        serde_json::json!({"subtree": epic.clone()}),
    )
    .await;
    assert!(!err, "{whole}");
    assert!(
        whole.get("page").is_none(),
        "one page needs no paging: {whole}"
    );
    assert_eq!(
        whole["checks"]["overlaps"].as_array().unwrap().len(),
        1,
        "{whole}"
    );

    let mut nodes = Vec::new();
    let mut edges = Vec::new();
    let mut overlaps = 0;
    let mut offset = serde_json::json!(0);
    let mut pages = 0;
    loop {
        let (err, r) = tool(
            &app,
            "layout_read",
            serde_json::json!({"subtree": epic.clone(), "limit": 2, "offset": offset}),
        )
        .await;
        assert!(!err, "{r}");
        pages += 1;
        assert_eq!(r["page"]["total"], 6, "{r}");
        assert_eq!(r["bounds"], whole["bounds"], "{r}");
        for n in r["nodes"].as_array().unwrap() {
            nodes.push(n["id"].as_str().unwrap().to_string());
        }
        for e in r["edges"].as_array().unwrap() {
            edges.push(format!(
                "{} {}",
                e["from"].as_str().unwrap(),
                e["to"].as_str().unwrap()
            ));
        }
        overlaps += r["checks"]["overlaps"].as_array().unwrap().len();
        match r["page"].get("next") {
            Some(n) => {
                assert_eq!(
                    r["page"]["remaining"].as_u64().unwrap(),
                    6 - n.as_u64().unwrap()
                );
                offset = n.clone();
            }
            None => {
                assert_eq!(r["page"]["remaining"], 0, "{r}");
                break;
            }
        }
    }
    assert_eq!(pages, 3);
    let mut want: Vec<String> = whole["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(nodes, want, "every node once, in order");
    let mut want_edges: Vec<String> = whole["edges"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            format!(
                "{} {}",
                e["from"].as_str().unwrap(),
                e["to"].as_str().unwrap()
            )
        })
        .collect();
    edges.sort();
    want_edges.sort();
    assert_eq!(edges, want_edges, "every edge once");
    assert_eq!(overlaps, 1, "the overlap once");
    want.clear();

    let (err, r) = tool(
        &app,
        "layout_read",
        serde_json::json!({"subtree": epic.clone(), "limit": 151}),
    )
    .await;
    assert!(err, "{r}");
    assert!(r["error"].as_str().unwrap().contains("limit"), "{r}");
    let (err, r) = tool(
        &app,
        "layout_render",
        serde_json::json!({"subtree": epic.clone(), "offset": 2}),
    )
    .await;
    assert!(err, "render takes no offset: {r}");
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp_arranges() {
    let ws = workspace();
    let t = &ws.tracker;
    let epic = create(t, "plan", |i| i.kind = Some("epic".into()));
    let a = create(t, "a", |i| i.parent = Some(epic.clone()));
    let b = create(t, "b", |i| i.parent = Some(epic.clone()));
    let c = create(t, "c", |i| i.parent = Some(epic.clone()));
    t.add_edge(&b, &a, Some("blocks")).unwrap();
    t.add_edge(&c, &b, Some("blocks")).unwrap();
    let app = app(&ws);

    // a preview: positions and checks, nothing written
    let (err, r) = tool(
        &app,
        "layout_arrange",
        serde_json::json!({"pattern": "timeline", "children": epic.clone(), "at": {"x": 0, "y": 0}}),
    )
    .await;
    assert!(!err, "{r}");
    let x = |r: &serde_json::Value, id: &str| r["positions"][id]["x"].as_f64().unwrap();
    assert!(x(&r, &a) < x(&r, &b) && x(&r, &b) < x(&r, &c), "{r}");
    assert!(
        r["checks"]["overlaps"].as_array().unwrap().is_empty(),
        "{r}"
    );
    assert!(r.get("placed").is_none());
    let (_, read) = tool(&app, "layout_read", serde_json::json!({"ids": [a.clone()]})).await;
    assert!(
        read["nodes"][0]["pinned"] != true,
        "a preview writes nothing: {read}"
    );

    // place: true writes them
    let (err, r) = tool(
        &app,
        "layout_arrange",
        serde_json::json!({"pattern": "timeline", "ids": [c.clone(), a.clone(), b.clone()], "at": {"x": 0, "y": 0}, "place": true}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(r["placed"], 3);
    let (_, read) = tool(&app, "layout_read", serde_json::json!({"ids": [a.clone()]})).await;
    assert_eq!(read["nodes"][0]["x"].as_f64().unwrap(), x(&r, &a), "{read}");

    // the project root isn't drawn: refused
    let (err, r) = tool(
        &app,
        "layout_arrange",
        serde_json::json!({"pattern": "cluster", "ids": [epic.clone(), a.clone()]}),
    )
    .await;
    assert!(err, "{r}");
    let (err, r) = tool(
        &app,
        "layout_arrange",
        serde_json::json!({"pattern": "zigzag", "ids": [a.clone()]}),
    )
    .await;
    assert!(
        err && r["error"].as_str().unwrap().contains("pattern"),
        "{r}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp_routes_edges() {
    let ws = workspace();
    let t = &ws.tracker;
    let epic = create(t, "plan", |i| i.kind = Some("epic".into()));
    let a = create(t, "a", |i| i.parent = Some(epic.clone()));
    let b = create(t, "b", |i| i.parent = Some(epic.clone()));
    let c = create(t, "c", |i| i.parent = Some(epic.clone()));
    t.add_edge(&b, &a, Some("blocks")).unwrap();
    let app = app(&ws);
    let (err, r) = tool(
        &app,
        "layout_place",
        serde_json::json!({"positions": {epic.clone(): {"x": 0, "y": 0}, a.clone(): {"x": 100, "y": 0}, b.clone(): {"x": 0, "y": 100}, c.clone(): {"x": -500, "y": -500}}}),
    )
    .await;
    assert!(!err, "{r}");

    // a parent link runs from the child; the reverse key is refused with a hint
    let mut ev = events(&app).await;
    let key = format!("{a} {epic}");
    let (err, r) = tool(
        &app,
        "layout_route",
        serde_json::json!({"routes": {key.clone(): [{"x": 100, "y": -50}, {"x": 0, "y": -50}]}}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(
        (r["routed"].as_u64(), r["cleared"].as_u64()),
        (Some(1), Some(0)),
        "{r}"
    );
    expect_frame(
        &mut ev,
        &format!(r#""routes":{{"{key}":[{{"x":100.0,"y":-50.0}},{{"x":0.0,"y":-50.0}}]}}"#),
    )
    .await;
    let (err, r) = tool(
        &app,
        "layout_route",
        serde_json::json!({"routes": {format!("{epic} {a}"): [{"x": 1, "y": 1}]}}),
    )
    .await;
    assert!(err);
    assert!(
        r["error"].as_str().unwrap().contains("the edge runs"),
        "{r}"
    );

    // read lists the waypoints with the edge
    let (_, r) = tool(&app, "layout_read", serde_json::json!({"ids": [a.clone()]})).await;
    let e = r["edges"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["from"] == a.as_str())
        .unwrap();
    assert_eq!(
        e["waypoints"],
        serde_json::json!([{"x": 100.0, "y": -50.0}, {"x": 0.0, "y": -50.0}])
    );

    // both ends move together: the route moves along
    let (err, r) = tool(
        &app,
        "layout_move",
        serde_json::json!({"ids": [epic.clone()], "dx": 10, "dy": 20, "subtree": true}),
    )
    .await;
    assert!(!err, "{r}");
    assert!(r.get("unrouted").is_none(), "{r}");
    assert_eq!(
        layout_of(&app).await["routes"][&key],
        serde_json::json!([{"x": 110.0, "y": -30.0}, {"x": 10.0, "y": -30.0}])
    );

    // one end moves on its own: the route is dropped and named
    let (err, r) = tool(
        &app,
        "layout_move",
        serde_json::json!({"ids": [a.clone()], "dx": 5, "dy": 0}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(r["unrouted"], serde_json::json!([key.clone()]), "{r}");
    assert!(layout_of(&app).await.get("routes").is_none());

    // a node placed onto a route makes it stale: dropped and named (aim-fal.84); one placed elsewhere leaves it be
    let blocks = format!("{b} {a}");
    let (err, r) = tool(
        &app,
        "layout_route",
        serde_json::json!({"routes": {blocks.clone(): [{"x": 10, "y": 200}, {"x": 300, "y": 200}, {"x": 300, "y": 20}]}}),
    )
    .await;
    assert!(!err, "{r}");
    let (err, r) = tool(
        &app,
        "layout_place",
        serde_json::json!({"positions": {c.clone(): {"x": -600, "y": -500}}}),
    )
    .await;
    assert!(!err, "{r}");
    assert!(r.get("unrouted").is_none(), "{r}");
    let (err, r) = tool(
        &app,
        "layout_place",
        serde_json::json!({"positions": {c.clone(): {"x": 300, "y": 110}}}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(r["unrouted"], serde_json::json!([blocks.clone()]), "{r}");
    assert!(layout_of(&app).await.get("routes").is_none());

    // an empty list clears a route
    tool(
        &app,
        "layout_route",
        serde_json::json!({"routes": {key.clone(): [{"x": 0, "y": 0}]}}),
    )
    .await;
    let (err, r) = tool(
        &app,
        "layout_route",
        serde_json::json!({"routes": {key.clone(): []}}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(r["cleared"], 1);
    assert!(layout_of(&app).await.get("routes").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp_metrics_and_render() {
    let ws = workspace();
    let t = &ws.tracker;
    let epic = create(t, "plan", |i| i.kind = Some("epic".into()));
    let a = create(t, "a", |i| i.parent = Some(epic.clone()));
    let b = create(t, "b", |i| i.parent = Some(epic.clone()));
    let app = app(&ws);
    tool(
        &app,
        "layout_place",
        serde_json::json!({"positions": {epic.clone(): {"x": 0, "y": 0}, a.clone(): {"x": 100, "y": 0}, b.clone(): {"x": 105, "y": 0}}}),
    )
    .await;

    let v = mcp(
        &app,
        "tools/call",
        serde_json::json!({"name": "layout_metrics", "arguments": {"around": epic.clone()}}),
    )
    .await;
    let text = v["result"]["content"][0]["text"].as_str().unwrap();
    assert!(text.starts_with("nodes 3\n"), "{text}");
    assert!(text.contains("overlaps 1\n"), "{text}");
    assert!(text.contains("crossings 0\n"), "{text}");

    let v = mcp(&app, "tools/call", serde_json::json!({"name": "layout_render", "arguments": {"around": epic.clone(), "size": 300}})).await;
    let content = &v["result"]["content"];
    assert_eq!(content[0]["type"], "image", "{v}");
    assert_eq!(content[0]["mimeType"], "image/png");
    let data = content[0]["data"].as_str().unwrap();
    // PNG signature, base64: iVBORw0KGgo
    assert!(
        data.starts_with("iVBORw0KGgo"),
        "{}",
        &data[..20.min(data.len())]
    );
    assert!(content[1]["text"].as_str().unwrap().contains("1 overlaps"));

    let v = mcp(&app, "tools/call", serde_json::json!({"name": "layout_render", "arguments": {"around": epic.clone(), "size": 5000}})).await;
    assert_eq!(v["result"]["isError"], true, "{v}");
}

#[tokio::test(flavor = "multi_thread")]
async fn new_nodes_land_beside_their_parent_and_are_announced() {
    let ws = workspace();
    let t = &ws.tracker;
    let epic = create(t, "plan", |i| i.kind = Some("epic".into()));
    let fast = Timing {
        quiet: Duration::from_millis(300),
        max_wait: Duration::from_secs(2),
        repeat: Duration::from_secs(60),
        ..Timing::default()
    };
    let app = router_with(ws.tracker.clone(), store(&ws), None, fast).unwrap();
    // the epic was there before the core: placed at the start, on an island of its own, and announced
    let mut ev = events(&app).await;
    expect_frame(
        &mut ev,
        &format!("event: placement\ndata: {{\"ids\":[\"{epic}\"]}}"),
    )
    .await;
    tool(
        &app,
        "layout_place",
        serde_json::json!({"positions": {epic.clone(): {"x": 500, "y": 500}}}),
    )
    .await;
    let (_, body) = get(&app, "/api/placement").await;
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap()["unplaced"],
        serde_json::json!([])
    );

    // a child filed with br lands beside its parent at once, and is announced once the burst is quiet
    let mut ev = events(&app).await;
    tokio::time::sleep(Duration::from_millis(20)).await;
    let tracker = ws.tracker.clone();
    let parent = epic.clone();
    let child =
        tokio::task::spawn_blocking(move || create(&tracker, "child", |i| i.parent = Some(parent)))
            .await
            .unwrap();
    expect_frame(&mut ev, r#""auto":true"#).await;
    let p = layout_of(&app).await["positions"][&child].clone();
    assert_eq!(p["auto"], true, "{p}");
    let d = (p["x"].as_f64().unwrap() - 500.0).hypot(p["y"].as_f64().unwrap() - 500.0);
    assert!(d < 120.0, "{d} from the parent: {p}");
    expect_frame(
        &mut ev,
        &format!("event: placement\ndata: {{\"ids\":[\"{child}\"]}}"),
    )
    .await;

    let (err, r) = tool(&app, "layout_unplaced", serde_json::json!({})).await;
    assert!(!err);
    assert_eq!(r["unplaced"][0]["id"], child.as_str(), "{r}");
    assert_eq!(r["unplaced"][0]["parent"], epic.as_str(), "{r}");
    // moving it, even by nothing, places it
    tool(
        &app,
        "layout_move",
        serde_json::json!({"ids": [child.clone()], "dx": 0, "dy": 0}),
    )
    .await;
    let (_, body) = get(&app, "/api/placement").await;
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap()["unplaced"],
        serde_json::json!([])
    );
}

#[test]
fn repo_from_a_remote() {
    use beads_graph::serve::repo_from_remote;
    for (url, want) in [
        (
            "git@github.com:andsens/agent-beads.git",
            Some("andsens/agent-beads"),
        ),
        (
            "https://github.com/andsens/beads-graph",
            Some("andsens/beads-graph"),
        ),
        (
            "ssh://git@github.com/andsens/beads-graph.git\n",
            Some("andsens/beads-graph"),
        ),
        ("https://x-token-auth:t@github.com/o/n/", Some("o/n")),
        ("https://github.com/only", None),
        ("", None),
    ] {
        assert_eq!(repo_from_remote(url).as_deref(), want, "{url}");
    }
}

#[test]
fn origin_from_the_git_config() {
    use beads_graph::serve::origin_url;
    let d = tempfile::tempdir().unwrap();
    let repo = d.path().join("r");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    std::fs::write(
        repo.join(".git/config"),
        "[core]\n\turl = nope\n[remote \"upstream\"]\n\turl = git@x:a/b\n[remote \"origin\"]\n\turl = git@github.com:o/n.git\n",
    )
    .unwrap();
    assert_eq!(origin_url(&repo).as_deref(), Some("git@github.com:o/n.git"));
    // a worktree: .git is a file, the config lives in the common dir
    let wt = d.path().join("wt");
    std::fs::create_dir_all(repo.join(".git/worktrees/wt")).unwrap();
    std::fs::write(repo.join(".git/worktrees/wt/commondir"), "../..\n").unwrap();
    std::fs::create_dir_all(&wt).unwrap();
    std::fs::write(
        wt.join(".git"),
        format!("gitdir: {}\n", repo.join(".git/worktrees/wt").display()),
    )
    .unwrap();
    assert_eq!(origin_url(&wt).as_deref(), Some("git@github.com:o/n.git"));
    assert_eq!(origin_url(d.path()), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn comments_read_and_filed_through_br() {
    let ws = workspace();
    let t = &ws.tracker;
    let a = create(t, "a", |_| {});
    let b = create(t, "b", |_| {});
    t.add_edge(&b, &a, None).unwrap();
    let app = app(&ws);

    let (status, body) = get(&app, "/api/graph").await;
    assert_eq!(status, StatusCode::OK);
    let g: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let blocked = |id: &str| {
        g["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["id"] == id)
            .unwrap()
            .get("blocked")
            .cloned()
    };
    assert_eq!(blocked(&b), Some(serde_json::json!(true)));
    assert_eq!(blocked(&a), None, "blocked is left out when false");

    let (status, body) = get(&app, &format!("/api/comments?id={b}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({"comments": []})
    );

    let (status, body) = post_json(
        &app,
        "/api/comments",
        serde_json::json!({"id": b, "text": "hold on", "steering": true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let c: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        (
            c["text"].as_str(),
            c["steering"].as_bool(),
            c["author"].as_str()
        ),
        (Some("hold on"), Some(true), Some("me"))
    );
    post_json(
        &app,
        "/api/comments",
        serde_json::json!({"id": b, "text": "plain"}),
    )
    .await;

    let (_, body) = get(&app, &format!("/api/comments?id={b}")).await;
    let list = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["comments"].clone();
    assert_eq!(list.as_array().unwrap().len(), 2);
    assert_eq!(list[0]["steering"], serde_json::json!(true));
    assert!(
        list[1].get("steering").is_none(),
        "steering is left out when false: {list}"
    );
    assert!(list[0]["createdAt"].as_str().unwrap().contains('T'));

    assert_eq!(get(&app, "/api/comments").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        get(&app, "/api/comments?id=t-nope").await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        post_json(
            &app,
            "/api/comments",
            serde_json::json!({"id": "t-nope", "text": "x"})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        post_json(
            &app,
            "/api/comments",
            serde_json::json!({"id": b, "text": " "})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn open_decisions_answered_through_br() {
    let ws = workspace();
    let t = &ws.tracker;
    let open = create(t, "Layout is manual", |i| {
        i.kind = Some("decision".into());
        i.labels = vec!["open-decision".into(), "acct:shared".into()];
    });
    let settled = create(t, "settled", |i| i.kind = Some("decision".into()));
    let task = create(t, "task", |i| i.labels = vec!["open-decision".into()]);
    let app = app(&ws);

    let answer = "b) keep it manual\n\nagents place nodes";
    let (status, body) = post_json(
        &app,
        "/api/decisions/answer",
        serde_json::json!({"id": open, "text": answer}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let c: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let filed = answer;
    assert_eq!(
        (c["text"].as_str(), c["author"].as_str()),
        (Some(filed), Some("me"))
    );
    assert!(c.get("steering").is_none());

    let g = t.graph().unwrap();
    let node = g.nodes.iter().find(|n| n.id == open).unwrap();
    assert_eq!(
        node.labels,
        ["acct:shared"],
        "the open-decision label stayed"
    );
    assert_eq!(node.status, "open", "an answer doesn't close the decision");
    let comments = t.comments(&open).unwrap();
    assert_eq!(comments.len(), 1);
    assert_eq!(comments[0].text, filed);

    // answered once: no longer open
    let again = post_json(
        &app,
        "/api/decisions/answer",
        serde_json::json!({"id": open, "text": "x"}),
    )
    .await
    .0;
    assert_eq!(again, StatusCode::CONFLICT);
    for id in [&settled, &task] {
        let status = post_json(
            &app,
            "/api/decisions/answer",
            serde_json::json!({"id": id, "text": "x"}),
        )
        .await
        .0;
        assert_eq!(status, StatusCode::CONFLICT, "{id}");
        assert!(t.comments(id).unwrap().is_empty());
    }
    assert_eq!(
        post_json(
            &app,
            "/api/decisions/answer",
            serde_json::json!({"id": "t-nope", "text": "x"})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        post_json(
            &app,
            "/api/decisions/answer",
            serde_json::json!({"id": open, "text": "  "})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    // the tracker refuses on its own too
    assert!(t.answer_decision(&task, "x").is_err());
    assert!(t.answer_decision(&settled, "x").is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn without_automatic_placement_new_nodes_wait_aside() {
    let ws = workspace();
    let t = &ws.tracker;
    let epic = create(t, "plan", |i| i.kind = Some("epic".into()));
    let app = router(ws.tracker.clone(), store(&ws), None).unwrap();
    tool(
        &app,
        "layout_place",
        serde_json::json!({"positions": {epic.clone(): {"x": 500, "y": 500}}}),
    )
    .await;
    let (_, body) = get(&app, "/api/placement").await;
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap()["auto"],
        true
    );
    assert_eq!(
        put_json(&app, "/api/placement", r#"{"auto": false}"#).await,
        StatusCode::NO_CONTENT
    );
    let (_, body) = get(&app, "/api/placement").await;
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap()["auto"],
        false
    );

    let mut ev = events(&app).await;
    tokio::time::sleep(Duration::from_millis(20)).await;
    let tracker = ws.tracker.clone();
    let parent = epic.clone();
    let child =
        tokio::task::spawn_blocking(move || create(&tracker, "child", |i| i.parent = Some(parent)))
            .await
            .unwrap();
    expect_frame(&mut ev, r#""auto":true"#).await;
    let p = layout_of(&app).await["positions"][&child].clone();
    // the to-be-placed area: right of the rightmost placed node, level with the topmost
    assert_eq!(
        (p["x"].as_f64().unwrap(), p["y"].as_f64().unwrap()),
        (800.0, 500.0),
        "{p}"
    );
    assert_eq!(p["auto"], true);
}

/// The data of the next `event: attention` on the stream
async fn next_attention(body: &mut Body) -> serde_json::Value {
    next_event(body, "attention").await
}

async fn next_event(body: &mut Body, name: &str) -> serde_json::Value {
    let mut seen = String::new();
    let head = format!("event: {name}\ndata: ");
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(at) = seen.find(&head) {
                let rest = &seen[at + head.len()..];
                if let Some(end) = rest.find('\n') {
                    return serde_json::from_str(&rest[..end]).unwrap();
                }
            }
            let frame = body.frame().await.expect("stream ended").unwrap();
            if let Ok(data) = frame.into_data() {
                seen.push_str(&String::from_utf8_lossy(&data));
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("no event: {name}; got {seen:?}"))
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp_calls_send_attention() {
    let ws = workspace();
    let t = &ws.tracker;
    let a = create(t, "a", |_| {});
    let b = create(t, "b", |_| {});
    let app = app(&ws);
    let mut both = vec![a.clone(), b.clone()];
    both.sort();

    // a place names the calling agent from the URL and covers what it placed (under its lock, aim-fal.73)
    let (err, r) = tool_as(
        &app,
        "agent-7",
        "layout_lock",
        serde_json::json!({"scope": "everything"}),
    )
    .await;
    assert!(!err, "{r}");
    let mut ev = events(&app).await;
    let (status, body) = post_json(
        &app,
        "/mcp?agent=agent-7",
        serde_json::json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "layout_place",
            "arguments": {"positions": {a.clone(): {"x": 0, "y": 0}, b.clone(): {"x": 100, "y": 50}}}}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    assert_eq!(
        next_attention(&mut ev).await,
        // the outlines of the two boxes (60 by 15.5, aim-fal.25)
        serde_json::json!({"agent": "agent-7", "tool": "layout_place", "box": {"x0": -30.0, "y0": -7.75, "x1": 130.0, "y1": 57.75},
            "ids": both, "moving": true})
    );
    let (err, r) = tool_as(
        &app,
        "agent-7",
        "layout_lock",
        serde_json::json!({"release": true}),
    )
    .await;
    assert!(!err, "{r}");

    // without one it's "placer"; a move covers where the node was and where it went
    let mut ev = events(&app).await;
    let (err, r) = tool(
        &app,
        "layout_move",
        serde_json::json!({"ids": [b.clone()], "dx": 20, "dy": 0}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(
        next_attention(&mut ev).await,
        serde_json::json!({"agent": "placer", "tool": "layout_move", "box": {"x0": 70.0, "y0": 42.25, "x1": 150.0, "y1": 57.75},
            "ids": [b], "moving": true})
    );

    // a read of a region looks at the region and the outline of what it found; no "moving"
    let mut ev = events(&app).await;
    let (err, r) = tool(
        &app,
        "layout_read",
        serde_json::json!({"region": {"x0": -10, "y0": -10, "x1": 10, "y1": 10}}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(
        next_attention(&mut ev).await,
        serde_json::json!({"agent": "placer", "tool": "layout_read", "box": {"x0": -30.0, "y0": -10.0, "x1": 30.0, "y1": 10.0},
            "ids": [a]})
    );

    // layout_unplaced names nothing: no frame (the next one on the stream is the metrics call's)
    let mut ev = events(&app).await;
    tool(&app, "layout_unplaced", serde_json::json!({})).await;
    let r = mcp(
        &app,
        "tools/call",
        serde_json::json!({"name": "layout_metrics", "arguments": {"ids": [a.clone()]}}),
    )
    .await;
    assert_eq!(r["result"]["isError"], false, "{r}");
    assert_eq!(next_attention(&mut ev).await["tool"], "layout_metrics");
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp_highlight_sends_and_keeps_it() {
    let ws = workspace();
    let t = &ws.tracker;
    let a = create(t, "a", |_| {});
    let b = create(t, "b", |_| {});
    let app = app(&ws);
    let (err, r) = tool(
        &app,
        "layout_place",
        serde_json::json!({"positions": {a.clone(): {"x": 0, "y": 0}, b.clone(): {"x": 100, "y": 50}}}),
    )
    .await;
    assert!(!err, "{r}");

    // nodes and a region: the box covers both; the label is cut at 20 characters
    let mut ev = events(&app).await;
    let (status, body) = post_json(
        &app,
        "/mcp?agent=orch",
        serde_json::json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "graph_highlight",
            "arguments": {"ids": [a.clone(), b.clone(), a.clone()], "region": {"x0": 50, "y0": -20, "x1": -10, "y1": 10},
                "label": "  these   three nodes and more ", "from": "Orchestrator"}}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let r: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(r["result"]["isError"], false, "{r}");
    let want_box = serde_json::json!({"x0": -30.0, "y0": -20.0, "x1": 130.0, "y1": 57.75});
    assert_eq!(
        next_event(&mut ev, "highlight").await,
        serde_json::json!({"id": "h1", "agent": "orch", "box": want_box, "ids": [a.clone(), b.clone()],
            "label": "these three nodes an…", "from": "Orchestrator", "seconds": 30})
    );

    // a second one of the same agent stays beside the first
    let (err, r) = tool_as(
        &app,
        "orch",
        "graph_highlight",
        serde_json::json!({"ids": [b.clone()]}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(next_event(&mut ev, "highlight").await["id"], "h2");

    // a view that opens later gets both from /api/highlights, oldest first
    let (status, body) = get(&app, "/api/highlights").await;
    assert_eq!(status, StatusCode::OK);
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["highlights"].as_array().unwrap().len(), 2, "{v}");
    assert_eq!(v["highlights"][0]["id"], "h1");
    assert_eq!(v["highlights"][0]["agent"], "orch");
    assert_eq!(v["highlights"][0]["box"], want_box);
    // nobody was active yet: both hold, with all their seconds
    assert_eq!(v["highlights"][0]["seconds"], 30);
    assert_eq!(v["highlights"][0]["held"], true);
    // and how long ago each came, in whole seconds: just now
    assert_eq!(v["highlights"][0]["age"], 0, "{v}");
    assert_eq!(v["highlights"][1]["id"], "h2");

    // a view reports activity: they count down; the log pointed at: they hold again
    let countdown = |run: bool| {
        post_json(
            &app,
            "/api/highlights/countdown",
            serde_json::json!({ "run": run }),
        )
    };
    assert_eq!(countdown(true).await.0, StatusCode::NO_CONTENT);
    let (_, body) = get(&app, "/api/highlights").await;
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert!(v["highlights"][0].get("held").is_none(), "{v}");
    assert!(v["highlights"][0]["seconds"].as_u64().unwrap() <= 30);
    assert_eq!(countdown(false).await.0, StatusCode::NO_CONTENT);
    let (_, body) = get(&app, "/api/highlights").await;
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["highlights"][1]["held"], true, "{v}");

    // mistakes: nothing named, an unknown ID
    for args in [
        serde_json::json!({}),
        serde_json::json!({"ids": ["nope-1"]}),
    ] {
        let (err, r) = tool(&app, "graph_highlight", args).await;
        assert!(err, "{r}");
    }

    // a view drops one for every view; again, it is gone
    let delete = |uri: &str| Request::delete(uri).body(Body::empty()).unwrap();
    assert_eq!(
        send(&app, delete("/api/highlights/h1")).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        next_event(&mut ev, "highlight").await,
        serde_json::json!({"clear": ["h1"]})
    );
    assert_eq!(
        send(&app, delete("/api/highlights/h1")).await.0,
        StatusCode::NOT_FOUND
    );
    let (_, body) = get(&app, "/api/highlights").await;
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["highlights"].as_array().unwrap().len(), 1, "{v}");

    // clear drops every one of the agent, and only those
    let (err, _) = tool_as(
        &app,
        "other",
        "graph_highlight",
        serde_json::json!({"ids": [a.clone()]}),
    )
    .await;
    assert!(!err);
    assert_eq!(next_event(&mut ev, "highlight").await["id"], "h3");
    let (err, r) = tool_as(
        &app,
        "orch",
        "graph_highlight",
        serde_json::json!({"ids": [a.clone()]}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(next_event(&mut ev, "highlight").await["id"], "h4");
    let (err, r) = tool_as(
        &app,
        "orch",
        "graph_highlight",
        serde_json::json!({"ids": [b.clone()]}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(next_event(&mut ev, "highlight").await["id"], "h5");

    // clear with IDs drops those of the agent; another agent's ID stays and comes back as missing
    let (err, r) = tool_as(
        &app,
        "orch",
        "graph_highlight",
        serde_json::json!({"clear": ["h5", "h3"]}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(
        next_event(&mut ev, "highlight").await,
        serde_json::json!({"clear": ["h5"]})
    );
    assert_eq!(r, serde_json::json!({"cleared": ["h5"], "missing": ["h3"]}));
    let (status, body) = post_json(
        &app,
        "/mcp?agent=orch",
        serde_json::json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "graph_highlight",
            "arguments": {"clear": true}}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    assert_eq!(
        next_event(&mut ev, "highlight").await,
        serde_json::json!({"clear": ["h2", "h4"]})
    );
    let (_, body) = get(&app, "/api/highlights").await;
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["highlights"].as_array().unwrap().len(), 1, "{v}");
    assert_eq!(v["highlights"][0]["id"], "h3");

    // Clear all drops the rest, for every view
    assert_eq!(
        send(&app, delete("/api/highlights")).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        next_event(&mut ev, "highlight").await,
        serde_json::json!({"clear": ["h3"]})
    );
    let (_, body) = get(&app, "/api/highlights").await;
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({"highlights": []})
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "section tools are off while section frames are on hold (aim-fal.44)"]
async fn mcp_sets_and_clears_sections() {
    let ws = workspace();
    let t = &ws.tracker;
    let epic = create(t, "plan", |i| i.kind = Some("epic".into()));
    let a = create(t, "a", |i| i.parent = Some(epic.clone()));
    let b = create(t, "b", |i| i.parent = Some(epic.clone()));
    let app = app(&ws);

    let (status, body) = get(&app, "/api/sections").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({"sections": []})
    );

    let mut ev = events(&app).await;
    let (err, r) = tool(
        &app,
        "layout_section_set",
        serde_json::json!({"id": "p/core", "label": "Core", "scheme": "spine", "ids": [a.clone(), b.clone(), a.clone()]}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(
        r["sections"],
        serde_json::json!([{"id": "p/core", "label": "Core", "scheme": "spine", "nodes": 2}])
    );
    expect_frame(
        &mut ev,
        &format!(
            r#"event: sections
data: {{"sections":[{{"id":"p/core","label":"Core","scheme":"spine","ids":["{a}","{b}"]}}]}}"#
        ),
    )
    .await;

    // stored beside the layout, and a PUT of the layout leaves it
    assert_eq!(
        put_json(&app, "/api/layout", r#"{"positions":{}}"#).await,
        StatusCode::NO_CONTENT
    );
    let (_, body) = get(&app, "/api/sections").await;
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["sections"][0]["ids"], serde_json::json!([a, b]));
    assert!(ws.dir.path().join("state/sections.json").exists());

    // the same id replaces; a read names the sections of its nodes
    let (err, _) = tool(
        &app,
        "layout_section_set",
        serde_json::json!({"id": "p/core", "label": "Core work", "scheme": "timeline", "ids": [b.clone()]}),
    )
    .await;
    assert!(!err);
    let (err, r) = tool(&app, "layout_read", serde_json::json!({"ids": [b.clone()]})).await;
    assert!(!err, "{r}");
    assert_eq!(
        r["sections"],
        serde_json::json!([{"id": "p/core", "label": "Core work", "scheme": "timeline", "ids": [b]}])
    );
    let (_, r) = tool(&app, "layout_read", serde_json::json!({"ids": [a.clone()]})).await;
    assert_eq!(r["sections"], serde_json::json!([]));

    // mistakes change nothing
    let (err, r) = tool(
        &app,
        "layout_section_set",
        serde_json::json!({"id": "x", "label": "X", "scheme": "s", "ids": ["nope-1"]}),
    )
    .await;
    assert!(err, "{r}");
    let (err, _) = tool(
        &app,
        "layout_section_set",
        serde_json::json!({"id": " ", "label": "X", "scheme": "s", "ids": [a.clone()]}),
    )
    .await;
    assert!(err);

    let mut ev = events(&app).await;
    let (err, r) = tool(
        &app,
        "layout_section_clear",
        serde_json::json!({"ids": ["p/core", "p/gone"]}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(r["cleared"], serde_json::json!(["p/core"]));
    assert_eq!(r["missing"], serde_json::json!(["p/gone"]));
    expect_frame(&mut ev, "event: sections\ndata: {\"sections\":[]}").await;
}

#[tokio::test]
async fn bases_push_their_neighbours_and_carry_icons() {
    let ws = workspace();
    let t = &ws.tracker;
    let a = create(t, "project a", |i| i.kind = Some("epic".into()));
    let a1 = create(t, "a one", |i| i.parent = Some(a.clone()));
    let a2 = create(t, "a two", |i| i.parent = Some(a.clone()));
    let b = create(t, "project b", |i| i.kind = Some("epic".into()));
    let b1 = create(t, "b one", |i| i.parent = Some(b.clone()));
    let app = app(&ws);

    let (err, r) = tool(
        &app,
        "layout_place",
        serde_json::json!({"positions": {
            a.clone(): {"x": 0, "y": 0}, a1.clone(): {"x": 0, "y": 0}, a2.clone(): {"x": 0, "y": 40},
            b.clone(): {"x": 300, "y": 0}, b1.clone(): {"x": 300, "y": 0}
        }}),
    )
    .await;
    assert!(!err, "{r}");
    // the roots are bases: no overlap with their own nodes
    assert!(
        r["checks"]["overlaps"].as_array().unwrap().is_empty(),
        "{r}"
    );
    let (status, body) = get(&app, "/api/bases").await;
    assert_eq!(status, StatusCode::OK);
    let bases: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let list = bases["bases"].as_array().unwrap();
    let mut ids: Vec<&str> = list.iter().map(|b| b["id"].as_str().unwrap()).collect();
    ids.sort();
    let mut want = [a.as_str(), b.as_str()];
    want.sort();
    assert_eq!(ids, want);
    let base_a = list.iter().find(|x| x["id"] == a.as_str()).unwrap();
    assert!(base_a["outline"].as_array().unwrap().len() > 8);
    assert_eq!(base_a["nodes"], 2);

    // a grows into b: b moves right, whole, and the answer says so
    let mut ev = events(&app).await;
    let (err, r) = tool(
        &app,
        "layout_place",
        serde_json::json!({"positions": {a2.clone(): {"x": 200, "y": 0}}}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(r["pushed"][0]["id"], b.as_str(), "{r}");
    assert_eq!(r["pushed"][0]["nodes"], 2, "{r}");
    let dx = r["pushed"][0]["dx"].as_f64().unwrap();
    assert!(dx > 0.0, "{r}");
    expect_frame(&mut ev, &format!(r#""{b1}":{{"x":{:.1}"#, 300.0 + dx)).await;
    let l = layout_of(&app).await;
    assert_eq!(l["positions"][&b]["x"].as_f64().unwrap(), 300.0 + dx);
    assert_eq!(l["positions"][&a1]["x"].as_f64().unwrap(), 0.0);

    // icons: only for ideas, only clean SVG
    let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="20" fill="#3a7"/></svg>"##;
    let (err, r) = tool(
        &app,
        "graph_icon_set",
        serde_json::json!({"id": a1.clone(), "svg": svg}),
    )
    .await;
    assert!(err, "{r}");
    let (err, r) = tool(&app, "graph_icon_set", serde_json::json!({"id": a.clone(), "svg": "<svg viewBox=\"0 0 1 1\" onload=\"x()\"></svg>"})).await;
    assert!(err, "{r}");
    let (err, r) = tool(&app, "graph_icon_set", serde_json::json!({"id": a.clone(), "svg": "<svg viewBox=\"0 0 1 1\"><use href=\"http://x/y\"/></svg>"})).await;
    assert!(err, "{r}");
    let (err, r) = tool(
        &app,
        "graph_icon_set",
        serde_json::json!({"id": a.clone(), "svg": svg, "color": "red"}),
    )
    .await;
    assert!(err, "{r}");
    let (err, r) = tool(
        &app,
        "graph_icon_set",
        serde_json::json!({"id": a.clone(), "svg": svg, "color": "#2a9d8f", "accent": "amber"}),
    )
    .await;
    assert!(err, "{r}");
    let (err, r) = tool(
        &app,
        "graph_icon_set",
        serde_json::json!({"id": a.clone(), "svg": svg, "color": "#2A9D8F", "accent": "#E9A23B"}),
    )
    .await;
    assert!(!err, "{r}");
    expect_frame(
        &mut ev,
        &format!(
            r#"event: icons
data: {{"id":"{a}"}}"#
        ),
    )
    .await;
    let (_, body) = get(&app, "/api/icons").await;
    let icons: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(icons["icons"][&a], svg);
    assert_eq!(icons["colors"][&a], "#2a9d8f");
    assert_eq!(icons["accents"][&a], "#e9a23b");
    assert_eq!(icons["missing"], serde_json::json!([b]));
    // Set again without an accent (as icons drawn before it): the accent goes, the icon and colour stay
    let (err, r) = tool(
        &app,
        "graph_icon_set",
        serde_json::json!({"id": a.clone(), "svg": svg, "color": "#2a9d8f"}),
    )
    .await;
    assert!(!err, "{r}");
    let (_, body) = get(&app, "/api/icons").await;
    let icons: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(icons["colors"][&a], "#2a9d8f");
    assert!(icons["accents"].get(&a).is_none(), "{icons}");
}

/// The layout as positions only, for comparing stores
async fn positions_of(s: &LayoutStore) -> serde_json::Value {
    serde_json::to_value(s.load().await.unwrap()).unwrap()["positions"].clone()
}

fn git(dir: &std::path::Path, args: &[&str]) {
    let ok = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap()
        .success();
    assert!(ok, "git {args:?}");
}

/// A crash after the new content went to its temporary file and before the rename leaves the old file whole, and the
/// next start reads it (aim-fal.68)
#[tokio::test(flavor = "multi_thread")]
async fn a_crash_between_write_and_rename_keeps_the_old_file() {
    let dir = tempfile::tempdir().unwrap();
    let s = LayoutStore::new(dir.path().to_path_buf());
    let layout = serde_json::json!({"positions": {"t-1": {"x": 1.0, "y": 2.0, "pinned": true}}});
    s.store(&serde_json::from_value(layout.clone()).unwrap())
        .await
        .unwrap();
    let before = std::fs::read(s.path()).unwrap();

    // the crash: the temporary file written (here half of it), the rename never done
    let tmp = beads_graph::serve::write_temp(&s.path(), &before[..before.len() / 2]).unwrap();
    assert_ne!(tmp, s.path());
    assert_eq!(
        tmp.parent(),
        s.path().parent(),
        "beside the file, for a rename on one file system"
    );
    assert_eq!(std::fs::read(s.path()).unwrap(), before);

    let again = LayoutStore::new(dir.path().to_path_buf());
    assert_eq!(positions_of(&again).await, layout["positions"]);
    // and the next write goes through beside the leftover
    again
        .patch(
            &serde_json::from_value(
                serde_json::json!({"positions": {"t-2": {"x": 3.0, "y": 4.0, "pinned": true}}}),
            )
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        positions_of(&LayoutStore::new(dir.path().to_path_buf())).await["t-2"]["x"],
        3.0
    );
}

/// A layout file that is empty at the start (a crash before its data reached the disk) comes back from the newest
/// version in git that parses, or else from the old backup; the start says so and the core serves it (aim-fal.68)
#[tokio::test(flavor = "multi_thread")]
async fn an_empty_file_at_start_keeps_the_layout() {
    let repo = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let beads = repo.path().join(".beads");
    let graph = beads.join("graph");
    std::fs::create_dir_all(&graph).unwrap();
    let good = r#"{"positions":{"t-1":{"x":1.0,"y":2.0,"pinned":true}}}"#;
    git(repo.path(), &["init", "-q"]);
    std::fs::write(graph.join("layout.json"), good).unwrap();
    git(repo.path(), &["add", "-A"]);
    git(repo.path(), &["commit", "-qm", "good"]);
    // a broken version committed on top (the commit unit took the empty file): skipped for the good one below
    std::fs::write(graph.join("layout.json"), "").unwrap();
    git(repo.path(), &["commit", "-qam", "empty"]);

    let s = LayoutStore::open(&beads, state.path());
    assert_eq!(positions_of(&s).await["t-1"]["x"], 1.0);
    assert!(
        std::fs::read_to_string(graph.join("layout.json"))
            .unwrap()
            .contains("\"t-1\""),
        "the file is repaired"
    );

    // without git: the backup of before aim-fal.62
    let plain = tempfile::tempdir().unwrap();
    let beads = plain.path().join(".beads");
    std::fs::create_dir_all(beads.join("graph")).unwrap();
    std::fs::write(beads.join("graph/layout.json"), "").unwrap();
    let name = beads
        .canonicalize()
        .unwrap()
        .to_string_lossy()
        .replace('%', "%25")
        .replace('/', "%2F");
    std::fs::write(state.path().join(format!("{name}.json")), good).unwrap();
    let s = LayoutStore::open(&beads, state.path());
    assert_eq!(positions_of(&s).await["t-1"]["y"], 2.0);

    // no good copy anywhere: the file stays, reading it fails, nothing writes the default over it
    let bare = tempfile::tempdir().unwrap();
    let beads = bare.path().join(".beads");
    std::fs::create_dir_all(beads.join("graph")).unwrap();
    std::fs::write(beads.join("graph/layout.json"), "{\"positions\":{\"t-").unwrap();
    let s = LayoutStore::open(&beads, state.path());
    assert!(s.load().await.is_err());
    assert!(s.patch(&Default::default()).await.is_err());
    assert_eq!(
        std::fs::read_to_string(beads.join("graph/layout.json")).unwrap(),
        "{\"positions\":{\"t-"
    );
}

/// A layout file that turns empty or broken under a running core never replaces what the core had: the API keeps
/// answering the last good copy (placement too), and the next change writes that copy with the change (aim-fal.68)
#[tokio::test(flavor = "multi_thread")]
async fn a_broken_file_while_running_keeps_the_last_good_copy() {
    let ws = workspace();
    let app = app(&ws);
    let layout = serde_json::json!({"positions": {"t-1": {"x": 1.0, "y": 2.0, "pinned": true}}});
    put_json(&app, "/api/layout", &layout.to_string()).await;
    let path = ws.dir.path().join("state/layout.json");
    for broken in ["", "{\"positions\":{\"t-1\":{\"x\":1"] {
        std::fs::write(&path, broken).unwrap();
        let (status, body) = get(&app, "/api/layout").await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            layout
        );
        let (status, body) = get(&app, "/api/placement").await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            broken,
            "the read writes nothing"
        );
    }
    assert_eq!(
        patch_json(
            &app,
            "/api/layout",
            serde_json::json!({"positions": {"t-2": {"x": 5.0, "y": 6.0, "pinned": true}}})
        )
        .await,
        StatusCode::NO_CONTENT
    );
    let on_disk: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(on_disk["positions"]["t-1"]["x"], 1.0);
    assert_eq!(on_disk["positions"]["t-2"]["x"], 5.0);
}

/// The poll for changes from outside doesn't take a file that is empty or half written: it waits until the file
/// parses, then reports it once (aim-fal.68)
#[tokio::test(flavor = "multi_thread")]
async fn the_poll_skips_an_empty_file() {
    use beads_graph::serve::GraphFile;
    let dir = tempfile::tempdir().unwrap();
    let s = LayoutStore::new(dir.path().to_path_buf());
    let layout = serde_json::json!({"positions": {"t-1": {"x": 1.0, "y": 2.0, "pinned": true}}});
    s.store(&serde_json::from_value(layout.clone()).unwrap())
        .await
        .unwrap();
    assert!(s.changed().is_empty(), "the core's own write is no change");

    std::fs::write(s.path(), "").unwrap();
    assert!(s.changed().is_empty(), "an empty file is no change");
    assert!(s.changed().is_empty(), "nor on the next look");
    assert_eq!(positions_of(&s).await, layout["positions"]);
    std::fs::write(s.path(), r#"{"positions":{"t-1":{"x":1"#).unwrap();
    assert!(s.changed().is_empty(), "a half-written file is no change");

    std::fs::write(
        s.path(),
        r#"{"positions":{"t-1":{"x":9.0,"y":2.0,"pinned":true}}}"#,
    )
    .unwrap();
    assert_eq!(s.changed(), vec![GraphFile::Layout]);
    assert!(s.changed().is_empty(), "reported once");
    assert_eq!(positions_of(&s).await["t-1"]["x"], 9.0);
}

async fn delete(app: &Router, uri: &str) -> StatusCode {
    send(app, Request::delete(uri).body(Body::empty()).unwrap())
        .await
        .0
}

async fn patch_body(
    app: &Router,
    uri: &str,
    body: serde_json::Value,
) -> (StatusCode, serde_json::Value) {
    let req = Request::patch(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let (status, body) = send(app, req).await;
    (
        status,
        serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null),
    )
}

async fn locks_of(app: &Router) -> Vec<serde_json::Value> {
    let (status, body) = get(app, "/api/locks").await;
    assert_eq!(status, StatusCode::OK);
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    v["locks"].as_array().unwrap().clone()
}

/// The next `event: locks` whose list has `n` locks
async fn locks_event(body: &mut Body, n: usize) -> Vec<serde_json::Value> {
    loop {
        let v = next_event(body, "locks").await;
        let list = v["locks"].as_array().unwrap().clone();
        if list.len() == n {
            return list;
        }
    }
}

/// Scope locks (aim-fal.73): taken by the bridge over HTTP and handed to the agent, taken by an agent with
/// layout_lock; overlaps refused with who holds what; writes only inside the own lock; released, and the scope is free
#[tokio::test(flavor = "multi_thread")]
async fn locks_refuse_overlaps_and_writes_outside() {
    let ws = workspace();
    let t = &ws.tracker;
    let epic = create(t, "plan", |i| i.kind = Some("epic".into()));
    let c1 = create(t, "one", |i| i.parent = Some(epic.clone()));
    let c2 = create(t, "two", |i| i.parent = Some(epic.clone()));
    let other = create(t, "other", |_| {});
    let app = app(&ws);
    let mut ev = events(&app).await;

    // the bridge takes a lock before the placer has an ID, then hands it on
    let (status, body) = post_json(
        &app,
        "/api/locks",
        serde_json::json!({"holder": "pending:1", "name": "Placer (plan)", "job": "rearrange", "scope": format!("idea:{epic}")}),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let l: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        (l["id"].as_str(), l["scope"].as_str()),
        (Some("l1"), Some(format!("idea:{epic}").as_str()))
    );
    let (status, l) = patch_body(&app, "/api/locks/l1", serde_json::json!({"holder": "p1"})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(l["holder"], "p1");
    // the event lists it with the box round its nodes (placed beside each other by the core)
    let list = locks_event(&mut ev, 1).await;
    assert_eq!(
        (
            list[0]["holder"].as_str(),
            list[0]["name"].as_str(),
            list[0]["job"].as_str()
        ),
        (Some("p1"), Some("Placer (plan)"), Some("rearrange"))
    );
    assert!(list[0]["box"]["x1"].as_f64().is_some(), "{}", list[0]);

    // a placement of c1 and other overlaps it at c1: refused, saying who holds what; other alone is free
    let (status, body) = post_json(
        &app,
        "/api/locks",
        serde_json::json!({"holder": "p2", "job": "placement", "scope": "nodes", "ids": [c1.clone(), other.clone()]}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["ids"], serde_json::json!([c1.clone()]));
    assert_eq!(v["conflicts"][0]["id"], "l1");
    assert!(
        v["error"]
            .as_str()
            .unwrap()
            .contains("Placer (plan) (agent p1) has held"),
        "{v}"
    );
    let (status, _) = post_json(
        &app,
        "/api/locks",
        serde_json::json!({"holder": "p2", "job": "placement", "scope": "nodes", "ids": [other.clone()]}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(locks_of(&app).await.len(), 2);

    // p1 writes inside its scope; outside it is refused and nothing moves
    let (err, r) = tool_as(&app, "p1", "layout_place", serde_json::json!({"positions": {c1.clone(): {"x": 0, "y": 0}, c2.clone(): {"x": 80, "y": 0}}})).await;
    assert!(!err, "{r}");
    let before = layout_of(&app).await["positions"][&other].clone();
    let (err, r) = tool_as(
        &app,
        "p1",
        "layout_place",
        serde_json::json!({"positions": {other.clone(): {"x": 500, "y": 500}}}),
    )
    .await;
    assert!(err);
    assert!(
        r["error"]
            .as_str()
            .unwrap()
            .contains(&format!("Outside your lock: {other}")),
        "{r}"
    );
    assert_eq!(layout_of(&app).await["positions"][&other], before);
    let (err, r) = tool_as(
        &app,
        "p1",
        "layout_move",
        serde_json::json!({"ids": [other.clone()], "dx": 5, "dy": 0}),
    )
    .await;
    assert!(err, "{r}");
    // an edge needs one end in the scope
    let (err, r) = tool_as(
        &app,
        "p1",
        "layout_route",
        serde_json::json!({"routes": {format!("{c1} {epic}"): [{"x": 10, "y": -30}]}}),
    )
    .await;
    assert!(!err, "{r}");
    // an agent without a lock is refused, and told how to take one
    let (err, r) = tool_as(
        &app,
        "p3",
        "layout_place",
        serde_json::json!({"positions": {c2.clone(): {"x": 0, "y": 90}}}),
    )
    .await;
    assert!(err);
    assert!(r["error"].as_str().unwrap().contains("layout_lock"), "{r}");
    // reads need no lock
    let (err, r) = tool_as(
        &app,
        "p3",
        "layout_read",
        serde_json::json!({"ids": [c2.clone()]}),
    )
    .await;
    assert!(!err, "{r}");
    // layout_lock on a held scope is refused with who holds it
    let (err, r) = tool_as(
        &app,
        "p3",
        "layout_lock",
        serde_json::json!({"scope": format!("idea:{epic}")}),
    )
    .await;
    assert!(err);
    assert!(
        r["error"].as_str().unwrap().contains("Placer (plan)"),
        "{r}"
    );

    // released (the bridge saw the job end): the event drops it and the scope is free
    assert_eq!(delete(&app, "/api/locks/l1").await, StatusCode::NO_CONTENT);
    assert_eq!(delete(&app, "/api/locks/l1").await, StatusCode::NOT_FOUND);
    let list = locks_event(&mut ev, 1).await;
    assert_eq!(list[0]["holder"], "p2");
    let (err, r) = tool_as(
        &app,
        "p3",
        "layout_lock",
        serde_json::json!({"scope": format!("idea:{epic}")}),
    )
    .await;
    assert!(!err, "{r}");
    let (err, r) = tool_as(
        &app,
        "p3",
        "layout_place",
        serde_json::json!({"positions": {c2.clone(): {"x": 0, "y": 90}}}),
    )
    .await;
    assert!(!err, "{r}");
    let (err, r) = tool_as(
        &app,
        "p3",
        "layout_lock",
        serde_json::json!({"release": true}),
    )
    .await;
    assert!(!err, "{r}");
    assert_eq!(r["released"], "l3");
    // a bad scope is a bad request
    let (status, _) = post_json(
        &app,
        "/api/locks",
        serde_json::json!({"holder": "p9", "job": "rearrange", "scope": "idea:nope-1"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        patch_body(&app, "/api/locks/l99", serde_json::json!({}))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
}

/// A lock runs out after its lease without a call of its holder; each call renews it, and so does the bridge's PATCH
#[tokio::test(flavor = "multi_thread")]
async fn locks_run_out_unless_renewed() {
    let ws = workspace();
    let t = &ws.tracker;
    let a = create(t, "a", |_| {});
    let short = Timing {
        lease: Duration::from_millis(1200),
        ..Timing::default()
    };
    let app = router_with(ws.tracker.clone(), store(&ws), None, short).unwrap();
    let mut ev = events(&app).await;
    let (err, r) = tool_as(
        &app,
        "p1",
        "layout_lock",
        serde_json::json!({"scope": "nodes", "ids": [a.clone()]}),
    )
    .await;
    assert!(!err, "{r}");
    locks_event(&mut ev, 1).await;
    // calls 0.7 s apart keep it past its first lease
    for _ in 0..3 {
        tokio::time::sleep(Duration::from_millis(700)).await;
        let (err, r) = tool_as(
            &app,
            "p1",
            "layout_read",
            serde_json::json!({"ids": [a.clone()]}),
        )
        .await;
        assert!(!err, "{r}");
    }
    assert_eq!(locks_of(&app).await.len(), 1);
    // and the bridge's renewal too
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(
        patch_body(&app, "/api/locks/l1", serde_json::json!({}))
            .await
            .0,
        StatusCode::OK
    );
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(locks_of(&app).await.len(), 1);
    // without calls it runs out: the event says so, and the holder's next write tells why
    locks_event(&mut ev, 0).await;
    assert!(locks_of(&app).await.is_empty());
    let (err, r) = tool_as(
        &app,
        "p1",
        "layout_place",
        serde_json::json!({"positions": {a.clone(): {"x": 0, "y": 0}}}),
    )
    .await;
    assert!(err);
    assert!(r["error"].as_str().unwrap().contains("ran out"), "{r}");
    assert_eq!(
        patch_body(&app, "/api/locks/l1", serde_json::json!({}))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn rename_and_state_by_hand_through_br() {
    let ws = workspace();
    let t = &ws.tracker;
    let a = create(t, "a", |_| {});
    let b = create(t, "b", |_| {});
    t.add_edge(&b, &a, None).unwrap();
    let app = app(&ws);
    let node = |g: &serde_json::Value, id: &str| {
        g["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["id"] == id)
            .unwrap()
            .clone()
    };
    let graph = || async {
        let (_, body) = get(&app, "/api/graph").await;
        serde_json::from_slice::<serde_json::Value>(&body).unwrap()
    };

    let (status, _) = post_json(
        &app,
        "/api/issues/title",
        serde_json::json!({"id": a, "title": " Upload retries "}),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(node(&graph().await, &a)["title"], "Upload retries");
    let (status, _) = post_json(
        &app,
        "/api/issues/title",
        serde_json::json!({"id": a, "title": "  "}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = post_json(
        &app,
        "/api/issues/title",
        serde_json::json!({"id": "t-nope", "title": "x"}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) = post_json(
        &app,
        "/api/issues/title",
        serde_json::json!({"id": a, "title": "x".repeat(501)}),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "{}",
        String::from_utf8_lossy(&body)
    );

    let (status, body) = get(&app, &format!("/api/issues/status?id={b}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({"status": "open", "targets": ["blocked", "deferred"], "close": true, "reopen": false, "blockers": [a]})
    );
    let (status, body) = post_json(
        &app,
        "/api/issues/status",
        serde_json::json!({"id": b, "status": "in_progress"}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(
        String::from_utf8_lossy(&body).contains(&a),
        "{}",
        String::from_utf8_lossy(&body)
    );
    let (status, _) = post_json(
        &app,
        "/api/issues/status",
        serde_json::json!({"id": a, "status": "closed"}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "closed through status");

    let (status, _) = post_json(
        &app,
        "/api/issues/close",
        serde_json::json!({"id": a, "reason": " "}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "closed without a reason");
    let (status, _) = post_json(
        &app,
        "/api/issues/close",
        serde_json::json!({"id": b, "reason": "early"}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "closed a blocked issue");
    let (status, _) = post_json(
        &app,
        "/api/issues/close",
        serde_json::json!({"id": a, "reason": "done"}),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(node(&graph().await, &a)["status"], "closed");
    let (_, body) = get(&app, &format!("/api/issues/status?id={a}")).await;
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({"status": "closed", "targets": [], "close": false, "reopen": true})
    );

    let (status, _) = post_json(&app, "/api/issues/reopen", serde_json::json!({"id": b})).await;
    assert_eq!(status, StatusCode::CONFLICT, "reopened an open issue");
    let (status, _) = post_json(&app, "/api/issues/reopen", serde_json::json!({"id": a})).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(node(&graph().await, &a)["status"], "open");
}

#[tokio::test(flavor = "multi_thread")]
async fn archive_tool_archives_a_subtree_as_the_agent() {
    let ws = workspace();
    let t = &ws.tracker;
    let epic = create(t, "epic", |_| {});
    let a = create(t, "a", |i| i.parent = Some(epic.clone()));
    t.close(&a, "done").unwrap();
    let app = app(&ws);
    let (err, r) = raw_tool(&app, "graph_archive", serde_json::json!({"id": epic, "dryRun": true})).await;
    assert!(!err, "{r}");
    assert_eq!(r["open"], serde_json::json!([epic]));
    assert_eq!(r["archived"], false);
    assert!(t.graph().unwrap().nodes.iter().all(|n| !n.archived()), "a dry run wrote");
    // no lock needed: it writes no layout
    let (err, r) = raw_tool(&app, "graph_archive", serde_json::json!({"id": epic})).await;
    assert!(!err, "{r}");
    assert_eq!(r["ids"], serde_json::json!([epic, a]));
    assert!(t.graph().unwrap().nodes.iter().all(|n| n.archived()));
    // archived: no longer in the graph the tools see
    let (err, r) = raw_tool(&app, "graph_archive", serde_json::json!({"id": a})).await;
    assert!(err, "{r}");
}

#[tokio::test(flavor = "multi_thread")]
async fn archive_takes_the_subtree_off_the_graph_and_back() {
    let ws = workspace();
    let t = &ws.tracker;
    let epic = create(t, "epic", |_| {});
    let a = create(t, "a", |i| i.parent = Some(epic.clone()));
    let b = create(t, "b", |i| i.parent = Some(epic.clone()));
    let other = create(t, "other", |_| {});
    t.add_edge(&other, &a, Some("related")).unwrap();
    t.close(&a, "done").unwrap();
    let app = app(&ws);
    let mut positions = serde_json::Map::new();
    for (id, x, y) in [(&epic, 0.0, 0.0), (&a, 100.0, 0.0), (&b, 200.0, 0.0), (&other, 0.0, 500.0)] {
        positions.insert(id.clone(), serde_json::json!({"x": x, "y": y, "pinned": true}));
    }
    let layout = serde_json::json!({ "positions": positions });
    assert_eq!(put_json(&app, "/api/layout", &layout.to_string()).await, StatusCode::NO_CONTENT);
    let ids = |body: &[u8], key: &str| -> Vec<String> {
        let v: serde_json::Value = serde_json::from_slice(body).unwrap();
        let mut ids: Vec<String> = v[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n.get("id").unwrap_or(n).as_str().unwrap().to_string())
            .collect();
        ids.sort();
        ids
    };
    let mut tree = vec![epic.clone(), a.clone(), b.clone()];
    tree.sort();

    let (status, _) = post_json(&app, "/api/archive", serde_json::json!({"id": "t-nope"})).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // a dry run says what it would take, and which of it is still open
    let (status, body) =
        post_json(&app, "/api/archive", serde_json::json!({"id": epic, "dryRun": true})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ids(&body, "ids"), tree);
    let mut open = vec![epic.clone(), b.clone()];
    open.sort();
    assert_eq!(ids(&body, "open"), open);
    let (_, body) = get(&app, "/api/archive").await;
    assert!(ids(&body, "nodes").is_empty(), "a dry run wrote");

    let (status, _) = post_json(&app, "/api/archive", serde_json::json!({"id": epic})).await;
    assert_eq!(status, StatusCode::OK);
    let (_, body) = get(&app, "/api/graph").await;
    assert_eq!(ids(&body, "nodes"), [other.clone()]);
    let g: Graph = serde_json::from_slice(&body).unwrap();
    assert!(g.edges.is_empty(), "an edge to an archived issue stayed");
    let (_, body) = get(&app, "/api/archive").await;
    assert_eq!(ids(&body, "nodes"), tree);
    let archive: Graph = serde_json::from_slice(&body).unwrap();
    assert_eq!(archive.edges.len(), 2, "the parent edges inside the archive");
    // the side panel still reads an archived issue
    let (status, _) = get(&app, &format!("/api/comments?id={a}")).await;
    assert_eq!(status, StatusCode::OK);
    // archived issues keep their positions
    let (_, body) = get(&app, "/api/layout").await;
    let stored: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(stored["positions"][&b]["x"], 200.0);

    let (status, _) = post_json(
        &app,
        "/api/archive",
        serde_json::json!({"id": epic, "archived": false}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, body) = get(&app, "/api/graph").await;
    let mut all = tree.clone();
    all.push(other.clone());
    all.sort();
    assert_eq!(ids(&body, "nodes"), all);
    assert!(t.graph().unwrap().nodes.iter().all(|n| !n.archived()));
    // back without their old positions: placed again like new issues (beside the parent, auto), the rest untouched
    let (_, body) = get(&app, "/api/layout").await;
    let stored: serde_json::Value = serde_json::from_slice(&body).unwrap();
    for id in &tree {
        let p = &stored["positions"][id];
        assert!(p.is_null() || p["auto"] == true, "{id} kept its position: {p}");
    }
    assert_eq!(stored["positions"][&other]["y"], 500.0);
}
