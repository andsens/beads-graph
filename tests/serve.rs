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
use beads_graph::serve::{LayoutStore, router};
use beads_graph::tracker::{Graph, Tracker, repo_label};
use common::{Workspace, create, workspace};
use http_body_util::BodyExt;
use tower::ServiceExt;

fn app(ws: &Workspace) -> Router {
    router(ws.tracker.clone(), store(ws), None).unwrap()
}

fn store(ws: &Workspace) -> LayoutStore {
    LayoutStore::new(ws.dir.path().join("state/layout.json"))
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

#[test]
fn layout_file_per_workspace() {
    let state = tempfile::tempdir().unwrap();
    // SAFETY: the only test in this binary that reads or writes the environment
    unsafe { std::env::set_var("XDG_STATE_HOME", state.path()) };
    let a = LayoutStore::for_workspace(std::path::Path::new("/w/a/.beads")).unwrap();
    let b = LayoutStore::for_workspace(std::path::Path::new("/w/b/.beads")).unwrap();
    assert_eq!(
        a.path(),
        state.path().join("beads-graph/%2Fw%2Fa%2F.beads.json")
    );
    assert_ne!(a.path(), b.path());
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
