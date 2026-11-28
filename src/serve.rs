//! The core HTTP API of docs/contracts.md, section 2: the embedded view, the graph, its changes as server-sent events,
//! and the view's layout.
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use axum::Json;
use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::{StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, broadcast};
use tokio_stream::StreamExt;
use tokio_stream::wrappers::{BroadcastStream, IntervalStream};

use crate::tracker::{Graph, Tracker};

/// The view, built by `npm run build` in web/ and embedded at compile time
#[derive(rust_embed::Embed)]
#[folder = "web/dist"]
struct View;

/// One node's place in the view: layout units, the idea at the origin
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Position {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub pinned: bool,
}

/// The body of `GET` and `PUT /api/layout`
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Layout {
    #[serde(default)]
    pub positions: BTreeMap<String, Position>,
}

/// The view's positions for one graph, in a file of their own. Not the tracker's data: the tracker never sees them.
#[derive(Debug)]
pub struct LayoutStore {
    path: PathBuf,
    lock: Mutex<()>,
}

impl LayoutStore {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            lock: Mutex::new(()),
        }
    }

    /// The file for the graph whose br workspace is `beads_dir`, under `$XDG_STATE_HOME/beads-graph/` (default
    /// `~/.local/state/beads-graph/`). The name is the workspace's canonical path with `%` and `/` percent-encoded,
    /// so it stays readable, stable across versions and distinct per workspace.
    pub fn for_workspace(beads_dir: &Path) -> Result<Self> {
        let dir = state_home()?.join("beads-graph");
        let canonical = beads_dir
            .canonicalize()
            .unwrap_or_else(|_| beads_dir.to_path_buf());
        let name = canonical
            .to_string_lossy()
            .replace('%', "%25")
            .replace('/', "%2F");
        Ok(Self::new(dir.join(format!("{name}.json"))))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// The stored layout; none stored yet is an empty one
    pub async fn load(&self) -> Result<Layout> {
        let _guard = self.lock.lock().await;
        match tokio::fs::read(&self.path).await {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .with_context(|| format!("reading {}", self.path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Layout::default()),
            Err(e) => Err(e).with_context(|| format!("reading {}", self.path.display())),
        }
    }

    /// Replaces the stored layout: written to a temporary file beside it and renamed over it, so a reader never
    /// sees half a file
    pub async fn store(&self, layout: &Layout) -> Result<()> {
        let _guard = self.lock.lock().await;
        let dir = self.path.parent().context("layout path has no directory")?;
        tokio::fs::create_dir_all(dir)
            .await
            .with_context(|| format!("creating {}", dir.display()))?;
        let tmp = self.path.with_extension("json.tmp");
        tokio::fs::write(&tmp, serde_json::to_vec(layout)?)
            .await
            .with_context(|| format!("writing {}", tmp.display()))?;
        tokio::fs::rename(&tmp, &self.path)
            .await
            .with_context(|| format!("writing {}", self.path.display()))?;
        Ok(())
    }
}

fn state_home() -> Result<PathBuf> {
    if let Some(dir) = std::env::var_os("XDG_STATE_HOME").map(PathBuf::from)
        && dir.is_absolute()
    {
        return Ok(dir);
    }
    let home = std::env::var_os("HOME").context("neither XDG_STATE_HOME nor HOME is set")?;
    Ok(PathBuf::from(home).join(".local/state"))
}

struct AppState<T> {
    tracker: T,
    layout: LayoutStore,
    changes: broadcast::Sender<()>,
}

/// The API's router over a tracker. Starts one watcher on the tracker's changes and fans them out to every
/// `/api/events` client; the watcher ends with the router.
pub fn router<T>(tracker: T, layout: LayoutStore) -> Result<Router>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let (changes, _) = broadcast::channel(16);
    let rx = tracker.changes()?;
    let weak = changes.downgrade();
    // The tracker's receiver is blocking; a thread forwards it until the router (the only strong sender) is gone
    std::thread::Builder::new()
        .name("beads-graph-events".into())
        .spawn(move || {
            while rx.recv().is_ok() {
                let Some(tx) = weak.upgrade() else { return };
                // no subscribers is fine: nobody is watching right now
                let _ = tx.send(());
            }
        })?;

    let state = Arc::new(AppState {
        tracker,
        layout,
        changes,
    });
    Ok(Router::new()
        .route("/api/graph", get(graph::<T>))
        .route("/api/events", get(events::<T>))
        .route("/api/layout", get(get_layout::<T>).put(put_layout::<T>))
        .fallback(get(view))
        .with_state(state))
}

/// Binds 127.0.0.1 on `port` (0: one the OS picks) and serves until the process ends. Prints `listening <url>` as the
/// first line on stdout once the socket accepts connections.
pub async fn serve<T>(tracker: T, layout: LayoutStore, port: u16) -> Result<()>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let app = router(tracker, layout)?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .with_context(|| format!("listening on 127.0.0.1:{port}"))?;
    let addr = listener.local_addr()?;
    {
        use std::io::Write;
        let mut out = std::io::stdout().lock();
        writeln!(out, "listening http://{addr}/")?;
        out.flush()?;
    }
    axum::serve(listener, app).await?;
    Ok(())
}

struct ApiError(anyhow::Error);

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        Self(e)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        eprintln!("beads-graph: {:#}", self.0);
        (StatusCode::INTERNAL_SERVER_ERROR, format!("{:#}\n", self.0)).into_response()
    }
}

#[derive(Deserialize)]
struct GraphQuery {
    repo: Option<String>,
}

async fn graph<T>(
    State(s): State<Arc<AppState<T>>>,
    Query(q): Query<GraphQuery>,
) -> Result<Json<Graph>, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    // br blocks (and runs on a big-stack thread of its own inside); keep it off the async workers
    let tracker = s.tracker.clone();
    let mut g = tokio::task::spawn_blocking(move || tracker.graph())
        .await
        .context("reading the graph")??;
    if let Some(repo) = q.repo.filter(|r| !r.is_empty()) {
        g = g.for_repo(&repo);
    }
    Ok(Json(g))
}

/// Written out by hand: axum's `Event` drops an empty `data:` line, and EventSource dispatches no event without one
const GRAPH_EVENT: &str = "event: graph\ndata:\n\n";
/// A comment now and then, so proxies and the client see the connection alive
const KEEP_ALIVE: &str = ":\n\n";

async fn events<T>(State(s): State<Arc<AppState<T>>>) -> Response {
    // A lagged receiver missed changes but still only needs to know there was one
    let changes = BroadcastStream::new(s.changes.subscribe()).map(|_| GRAPH_EVENT);
    let mut ticks = tokio::time::interval(Duration::from_secs(15));
    ticks.reset(); // the first tick would fire at once
    let keep_alive = IntervalStream::new(ticks).map(|_| KEEP_ALIVE);
    let stream = changes
        .merge(keep_alive)
        .map(|frame| Ok::<_, Infallible>(Bytes::from_static(frame.as_bytes())));
    (
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        Body::from_stream(stream),
    )
        .into_response()
}

async fn get_layout<T>(State(s): State<Arc<AppState<T>>>) -> Result<Json<Layout>, ApiError> {
    Ok(Json(s.layout.load().await?))
}

async fn put_layout<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(layout): Json<Layout>,
) -> Result<StatusCode, ApiError> {
    s.layout.store(&layout).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn view(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    match View::get(path) {
        Some(file) => (
            [
                (header::CONTENT_TYPE, file.metadata.mimetype().to_string()),
                (header::CACHE_CONTROL, "no-cache".to_string()),
            ],
            file.data,
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}
