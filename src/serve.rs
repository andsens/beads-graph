//! The core HTTP API of docs/contracts.md, section 2: the embedded view, the graph, its changes as server-sent events,
//! the view's layout, and the layout's MCP server (section 6).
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
use axum::http::{Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, Notify, broadcast};
use tokio_stream::StreamExt;
use tokio_stream::wrappers::{BroadcastStream, IntervalStream};

use crate::annotations::{self, NewNote, Note};
use crate::dev::{self, Dev};
use crate::tracker::{Comment, Graph, OPEN_DECISION, Tracker};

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
    /// The core chose this spot by its simple rule (beside the parent); the node counts as unplaced until an agent or
    /// a drag places it
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub auto: bool,
}

/// A bend point of an edge route (aim-fal.23), in layout units
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Waypoint {
    pub x: f64,
    pub y: f64,
}

impl Waypoint {
    pub fn is_valid(&self) -> bool {
        self.x.is_finite() && self.y.is_finite()
    }
}

/// The key of an edge in [`Layout::routes`]: its two ends as in graph JSON, `from` first
pub fn route_key(from: &str, to: &str) -> String {
    format!("{from} {to}")
}

/// The body of `GET` and `PUT /api/layout`
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Layout {
    #[serde(default)]
    pub positions: BTreeMap<String, Position>,
    /// Edge routes (aim-fal.23): [`route_key`] to the waypoints between the two ends, in order from `from`. An edge
    /// without one is drawn straight. Routes of edges that left the graph stay, and nobody reads them.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub routes: BTreeMap<String, Vec<Waypoint>>,
}

/// A change to the layout, as `PATCH /api/layout` takes it and `event: layout` sends it: positions and routes set,
/// or dropped (`None`); what isn't named stays
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct LayoutChange {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub positions: BTreeMap<String, Option<Position>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub routes: BTreeMap<String, Option<Vec<Waypoint>>>,
}

impl LayoutChange {
    pub fn positions(positions: BTreeMap<String, Option<Position>>) -> Self {
        Self {
            positions,
            ..Self::default()
        }
    }

    pub fn is_empty(&self) -> bool {
        self.positions.is_empty() && self.routes.is_empty()
    }

    pub fn is_valid(&self) -> bool {
        self.positions.values().flatten().all(Position::is_valid)
            && self
                .routes
                .values()
                .flatten()
                .flatten()
                .all(Waypoint::is_valid)
    }

    /// The routes this change drops that it wasn't asked to: an end moved on its own (see [`Layout::apply`])
    pub fn unrouted(&self, asked: &LayoutChange) -> Vec<String> {
        self.routes
            .iter()
            .filter(|(k, r)| r.is_none() && !asked.routes.contains_key(*k))
            .map(|(k, _)| k.clone())
            .collect()
    }
}

impl Layout {
    /// Applies `change` and answers what changed, with what follows from it for the routes (aim-fal.23, decided
    /// 2026-11-29): a route whose ends both move by the same offset moves along; one whose end moves on its own,
    /// or is dropped, is dropped. Routes the change names are set as given, after that.
    pub fn apply(&mut self, change: &LayoutChange) -> LayoutChange {
        let mut out = change.clone();
        let delta = |id: &str| -> Option<Option<(f64, f64)>> {
            let new = change.positions.get(id)?;
            let old = self.positions.get(id);
            Some(match (old, new) {
                (Some(o), Some(n)) => Some((n.x - o.x, n.y - o.y)),
                _ => None,
            })
        };
        for (key, via) in &self.routes {
            if change.routes.contains_key(key) {
                continue;
            }
            let Some((from, to)) = key.split_once(' ') else {
                continue;
            };
            let (df, dt) = (delta(from), delta(to));
            let follow = match (df, dt) {
                (None, None) => continue,
                (Some(Some(a)), Some(Some(b)))
                    if (a.0 - b.0).abs() < 1e-6 && (a.1 - b.1).abs() < 1e-6 =>
                {
                    Some(a)
                }
                // an end that stays put: unchanged position named again
                (Some(Some(a)), None) | (None, Some(Some(a))) if a.0 == 0.0 && a.1 == 0.0 => {
                    continue;
                }
                _ => None,
            };
            let moved = follow.map(|(dx, dy)| {
                via.iter()
                    .map(|w| Waypoint {
                        x: w.x + dx,
                        y: w.y + dy,
                    })
                    .collect()
            });
            if moved.as_ref() != Some(via) {
                out.routes.insert(key.clone(), moved);
            }
        }
        for (id, p) in &out.positions {
            match p {
                Some(p) => self.positions.insert(id.clone(), *p),
                None => self.positions.remove(id),
            };
        }
        for (key, via) in &out.routes {
            match via {
                Some(v) if !v.is_empty() => self.routes.insert(key.clone(), v.clone()),
                _ => self.routes.remove(key),
            };
        }
        out
    }
}

/// A section of the layout (aim-fal.44): nodes a placer laid out together by one scheme. The view draws a frame
/// around them with the label at its top edge.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Section {
    /// The name the placer gave it, unique in the graph
    pub id: String,
    pub label: String,
    /// The placement scheme the section follows (the catalogue in the description of the MCP tool layout_metrics)
    pub scheme: String,
    pub ids: Vec<String>,
}

/// The body of `GET /api/sections` and of `event: sections`, and the sections file
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Sections {
    #[serde(default)]
    pub sections: Vec<Section>,
}

/// The project icons (aim-fal.46): root ID to its SVG, as the icons file holds them
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Icons {
    #[serde(default)]
    pub icons: BTreeMap<String, String>,
    /// The base colour chosen with each icon, `#rrggbb` (Anders, 2026-11-29: the icon model picks it)
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub colors: BTreeMap<String, String>,
    /// The accent colour chosen with the base colour, `#rrggbb` (Anders, 2026-11-30: "Could we have it decide on
    /// base and accent color?!"); icons set before it have none
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub accents: BTreeMap<String, String>,
}

/// The body of `GET` and `PUT /api/camera`: the layout point at the centre of the canvas, and CSS pixels per layout
/// unit
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Camera {
    pub x: f64,
    pub y: f64,
    pub zoom: f64,
}

impl Position {
    pub fn is_valid(&self) -> bool {
        self.x.is_finite() && self.y.is_finite()
    }
}

impl Camera {
    fn is_valid(&self) -> bool {
        self.x.is_finite() && self.y.is_finite() && self.zoom.is_finite() && self.zoom > 0.0
    }
}

/// The files that describe one graph (aim-fal.62): layout, icons, placement mode and sections. They live in the
/// repository beside the br store (`.beads/graph/`), so they travel with the issues between machines; the cameras
/// stay on the machine, under `$XDG_STATE_HOME`. Not the tracker's data: the tracker never sees them.
#[derive(Debug)]
pub struct LayoutStore {
    /// The directory of the graph files
    dir: PathBuf,
    /// The cameras file, apart: one per machine
    cameras: PathBuf,
    lock: Mutex<()>,
    /// The directory of the graph's workspace (the one holding `.beads`), where a placer runs
    workspace: Option<PathBuf>,
    /// The modification time of each graph file as the core last wrote or saw it, so [`changed`](Self::changed)
    /// tells a change from outside (a commit pulled from another machine) from the core's own writes
    seen: std::sync::Mutex<BTreeMap<GraphFile, Option<std::time::SystemTime>>>,
    /// The last content of each file (graph files and cameras) that parsed, as read or written (aim-fal.68): what
    /// the core serves and builds on while the file on disk is empty or broken
    good: std::sync::Mutex<BTreeMap<PathBuf, Vec<u8>>>,
    /// The file and modification time of the last broken read reported, so a broken file is logged once and not on
    /// every request
    reported: std::sync::Mutex<BTreeMap<PathBuf, Option<std::time::SystemTime>>>,
}

/// One of the graph files in the repository
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum GraphFile {
    Layout,
    Icons,
    Placement,
    Sections,
}

impl GraphFile {
    pub const ALL: [GraphFile; 4] = [Self::Layout, Self::Icons, Self::Placement, Self::Sections];

    /// The file name in the graph directory
    pub fn name(self) -> &'static str {
        match self {
            Self::Layout => "layout.json",
            Self::Icons => "icons.json",
            Self::Placement => "placement.json",
            Self::Sections => "sections.json",
        }
    }

    /// The suffix of the file before aim-fal.62, after the encoded path under `$XDG_STATE_HOME/beads-graph/`
    fn old_suffix(self) -> &'static str {
        match self {
            Self::Layout => ".json",
            Self::Icons => ".icons.json",
            Self::Placement => ".placement.json",
            Self::Sections => ".sections.json",
        }
    }
}

impl LayoutStore {
    /// A store with the graph files in `dir` and the cameras there too (`cameras.json`), as tests want it
    pub fn new(dir: PathBuf) -> Self {
        let store = Self {
            cameras: dir.join("cameras.json"),
            dir,
            lock: Mutex::new(()),
            workspace: None,
            seen: std::sync::Mutex::default(),
            good: std::sync::Mutex::default(),
            reported: std::sync::Mutex::default(),
        };
        store.note_files();
        store
    }

    /// The store for the br workspace whose store is `beads_dir`: the graph files in `<beads_dir>/graph/`, the
    /// cameras under `$XDG_STATE_HOME/beads-graph/` (default `~/.local/state/beads-graph/`) in a file named by the
    /// canonical path of `beads_dir` with `%` and `/` percent-encoded, `<name>.cameras.json`. Moves the graph files
    /// of before aim-fal.62 over once (see [`migrate`](Self::migrate)).
    pub fn for_workspace(beads_dir: &Path) -> Result<Self> {
        Ok(Self::open(beads_dir, &state_home()?.join("beads-graph")))
    }

    /// [`for_workspace`](Self::for_workspace) with the state directory given (`$XDG_STATE_HOME/beads-graph` there).
    /// Also repairs a graph file that is empty or broken at the start from the newest good copy (see
    /// [`recover`](Self::recover)).
    pub fn open(beads_dir: &Path, state: &Path) -> Self {
        let canonical = beads_dir
            .canonicalize()
            .unwrap_or_else(|_| beads_dir.to_path_buf());
        let name = canonical
            .to_string_lossy()
            .replace('%', "%25")
            .replace('/', "%2F");
        let store = Self {
            workspace: canonical.parent().map(Path::to_path_buf),
            cameras: state.join(format!("{name}.cameras.json")),
            ..Self::new(beads_dir.join("graph"))
        };
        store.migrate(&state.join(&name));
        store.recover(&state.join(&name));
        store.note_files();
        store
    }

    /// Repairs each graph file that exists but is empty or doesn't parse (a crash before its data reached the disk,
    /// aim-fal.68) from the newest good copy: the newest version committed to git that parses, else the backup of
    /// before aim-fal.62 (`<old>.json`, …). Says so on stderr either way. A file with no good copy anywhere stays as
    /// it is: reading it fails, and nothing writes over it but a whole new layout (`PUT /api/layout`).
    fn recover(&self, old: &Path) {
        // temporary files a crash left behind (see `write_temp`); a minute old, so not another core's write
        for entry in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let stale = entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|t| t.elapsed().is_ok_and(|age| age > Duration::from_secs(60)));
            if name.starts_with('.') && name.ends_with(".tmp") && stale {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        for file in GraphFile::ALL {
            let path = self.file(file);
            let Ok(bytes) = std::fs::read(&path) else {
                continue;
            };
            if serde_json::from_slice::<serde_json::Value>(&bytes).is_ok() {
                continue;
            }
            eprintln!(
                "beads-graph: WARNING: {} is broken at the start ({} bytes); looking for a good copy",
                path.display(),
                bytes.len()
            );
            let mut from = old.as_os_str().to_owned();
            from.push(file.old_suffix());
            let backup = PathBuf::from(from);
            let found = git_versions(&self.dir, file.name())
                .chain(
                    std::fs::read(&backup)
                        .ok()
                        .map(|b| (format!("the old backup {}", backup.display()), b)),
                )
                .find_map(|(source, bytes)| {
                    let v = serde_json::from_slice::<serde_json::Value>(&bytes).ok()?;
                    Some((source, stable_json(&v).ok()?))
                });
            match found {
                Some((source, bytes)) => match write_atomic_sync(&path, &bytes) {
                    Ok(()) => {
                        eprintln!(
                            "beads-graph: WARNING: restored {} from {source}; changes made since are lost",
                            path.display()
                        );
                        self.good.lock().unwrap().insert(path, bytes);
                    }
                    Err(e) => eprintln!(
                        "beads-graph: ERROR: restoring {} from {source}: {e:#}",
                        path.display()
                    ),
                },
                None => eprintln!(
                    "beads-graph: ERROR: {} is broken and no good copy was found (git, old backup); left as it is",
                    path.display()
                ),
            }
        }
    }

    /// Copies each graph file from where the core kept it before aim-fal.62 (`<old>.json`, `<old>.icons.json`, …)
    /// into the graph directory, where that file is missing there and the old one exists, written stably. The old
    /// files stay as a backup. A file that won't copy is reported and left.
    fn migrate(&self, old: &Path) {
        for file in GraphFile::ALL {
            let mut from = old.as_os_str().to_owned();
            from.push(file.old_suffix());
            let from = PathBuf::from(from);
            let to = self.file(file);
            if to.exists() || !from.exists() {
                continue;
            }
            let moved = std::fs::read(&from)
                .map_err(anyhow::Error::from)
                .and_then(|bytes| {
                    let bytes = match serde_json::from_slice::<serde_json::Value>(&bytes) {
                        Ok(v) => stable_json(&v)?,
                        Err(_) => bytes,
                    };
                    write_atomic_sync(&to, &bytes)
                });
            match moved {
                Ok(()) => eprintln!(
                    "beads-graph: copied {} to {} (the old file stays as a backup)",
                    from.display(),
                    to.display()
                ),
                Err(e) => eprintln!(
                    "beads-graph: copying {} to {}: {e:#}",
                    from.display(),
                    to.display()
                ),
            }
        }
    }

    /// The directory of the graph files
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The path of one graph file
    pub fn file(&self, file: GraphFile) -> PathBuf {
        self.dir.join(file.name())
    }

    /// The layout file: positions and routes
    pub fn path(&self) -> PathBuf {
        self.file(GraphFile::Layout)
    }

    /// Reads a graph file; a missing one is the default
    async fn read<V: Default + serde::de::DeserializeOwned>(&self, file: GraphFile) -> Result<V> {
        self.read_guarded(&self.file(file)).await
    }

    /// Reads `path`, a missing file as the default (aim-fal.68). A file that is empty or doesn't parse, or one gone
    /// after the core had it, never replaces what the core had: the last content that parsed stands in, and the
    /// broken file is reported loudly once. Only with nothing good to stand in is it an error.
    async fn read_guarded<V: Default + serde::de::DeserializeOwned>(
        &self,
        path: &Path,
    ) -> Result<V> {
        let problem = match tokio::fs::read(path).await {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(v) => {
                    self.good.lock().unwrap().insert(path.to_path_buf(), bytes);
                    return Ok(v);
                }
                Err(e) if bytes.is_empty() => anyhow::anyhow!("the file is empty ({e})"),
                Err(e) => anyhow::Error::from(e),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if !self.good.lock().unwrap().contains_key(path) {
                    return Ok(V::default());
                }
                anyhow::anyhow!("the file is gone")
            }
            Err(e) => anyhow::Error::from(e),
        };
        let good = self.good.lock().unwrap().get(path).cloned();
        let standin = good.and_then(|bytes| serde_json::from_slice(&bytes).ok());
        let mtime = mtime(path);
        if self
            .reported
            .lock()
            .unwrap()
            .insert(path.to_path_buf(), mtime)
            != Some(mtime)
        {
            eprintln!(
                "beads-graph: WARNING: reading {}: {problem:#}; {}",
                path.display(),
                if standin.is_some() {
                    "serving the last good copy from memory, the file stays as it is until the next change"
                } else {
                    "no good copy in memory"
                }
            );
        }
        standin.ok_or_else(|| problem.context(format!("reading {}", path.display())))
    }

    /// Writes a graph file stably and atomically, and notes its new modification time as the core's own
    async fn write(&self, file: GraphFile, value: &impl Serialize) -> Result<()> {
        let path = self.file(file);
        let bytes = stable_json(value)?;
        write_atomic(&path, &bytes).await?;
        let mtime = mtime(&path);
        self.seen.lock().unwrap().insert(file, mtime);
        self.good.lock().unwrap().insert(path, bytes);
        Ok(())
    }

    /// Notes the graph files as they are now, for [`changed`](Self::changed)
    fn note_files(&self) {
        let mut seen = self.seen.lock().unwrap();
        for file in GraphFile::ALL {
            seen.insert(file, mtime(&self.file(file)));
        }
    }

    /// The graph files that changed since the store was made or the last call, by other hands than the core's (a
    /// commit pulled into the repository, an edit). A changed file that is empty or doesn't parse (half written)
    /// doesn't count until a read of it parses (aim-fal.68): asked again, it is looked at again.
    pub fn changed(&self) -> Vec<GraphFile> {
        let mut seen = self.seen.lock().unwrap();
        GraphFile::ALL
            .into_iter()
            .filter(|&file| {
                let path = self.file(file);
                let now = mtime(&path);
                if seen.get(&file) == Some(&now) {
                    return false;
                }
                let whole = match std::fs::read(&path) {
                    Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes).is_ok(),
                    Err(e) => e.kind() == std::io::ErrorKind::NotFound,
                };
                if whole {
                    seen.insert(file, now);
                } else if self.reported.lock().unwrap().insert(path.clone(), now) != Some(now) {
                    eprintln!(
                        "beads-graph: WARNING: {} changed outside the core and is empty or broken; waiting for it to parse",
                        path.display()
                    );
                }
                whole
            })
            .collect()
    }

    /// The stored layout; none stored yet is an empty one
    pub async fn load(&self) -> Result<Layout> {
        let _guard = self.lock.lock().await;
        self.read(GraphFile::Layout).await
    }

    /// Replaces the stored layout
    pub async fn store(&self, layout: &Layout) -> Result<()> {
        let _guard = self.lock.lock().await;
        self.write(GraphFile::Layout, layout).await
    }

    /// Merges `change` into the stored layout in one read-modify-write: a position or route sets that node's or
    /// edge's, `None` drops it, what isn't named stays (routes follow their ends, [`Layout::apply`]). Answers the
    /// layout as stored after the change, and the change with what followed from it.
    pub async fn patch(&self, change: &LayoutChange) -> Result<(Layout, LayoutChange)> {
        self.update(|_| change.clone()).await
    }

    /// Like [`patch`](Self::patch), with the change worked out from the stored layout under the same lock, so no
    /// other write comes in between.
    pub async fn update(
        &self,
        f: impl FnOnce(&Layout) -> LayoutChange,
    ) -> Result<(Layout, LayoutChange)> {
        let _guard = self.lock.lock().await;
        let mut layout: Layout = self.read(GraphFile::Layout).await?;
        let change = f(&layout);
        if change.is_empty() {
            return Ok((layout, change));
        }
        let change = layout.apply(&change);
        self.write(GraphFile::Layout, &layout).await?;
        Ok((layout, change))
    }

    /// The cameras of this graph's views, per machine: under `$XDG_STATE_HOME` for a workspace, apart from the
    /// layout so `PUT /api/layout` leaves them be
    pub fn cameras_path(&self) -> PathBuf {
        self.cameras.clone()
    }

    /// The sections of this graph (`sections.json` in the graph directory), apart from the layout so `PUT
    /// /api/layout` leaves them be
    pub fn sections_path(&self) -> PathBuf {
        self.file(GraphFile::Sections)
    }

    /// The stored sections; none stored yet is none
    pub async fn sections(&self) -> Result<Sections> {
        let _guard = self.lock.lock().await;
        self.read(GraphFile::Sections).await
    }

    /// Changes the stored sections by `f` in one read-modify-write; written only when `f` answers true. Answers the
    /// sections after the change.
    pub async fn update_sections(&self, f: impl FnOnce(&mut Sections) -> bool) -> Result<Sections> {
        let _guard = self.lock.lock().await;
        let mut sections: Sections = self.read(GraphFile::Sections).await?;
        if f(&mut sections) {
            self.write(GraphFile::Sections, &sections).await?;
        }
        Ok(sections)
    }

    /// The project icons of this graph (aim-fal.46), `icons.json` in the graph directory
    pub fn icons_path(&self) -> PathBuf {
        self.file(GraphFile::Icons)
    }

    /// The stored icons, root ID to SVG; none stored yet is none
    pub async fn icons(&self) -> Result<Icons> {
        let _guard = self.lock.lock().await;
        self.read(GraphFile::Icons).await
    }

    /// Sets the icon of `id`, its base colour and its accent colour (`None` for the SVG drops all three; a colour of
    /// `None` drops that colour); answers whether anything changed
    pub async fn store_icon(
        &self,
        id: &str,
        svg: Option<String>,
        color: Option<String>,
        accent: Option<String>,
    ) -> Result<bool> {
        let _guard = self.lock.lock().await;
        let mut icons: Icons = self.read(GraphFile::Icons).await?;
        let put = |map: &mut BTreeMap<String, String>, value: Option<String>| match value {
            Some(v) => map.insert(id.to_string(), v.clone()).as_ref() != Some(&v),
            None => map.remove(id).is_some(),
        };
        let changed = match svg {
            Some(svg) => {
                let a = put(&mut icons.icons, Some(svg));
                let b = put(&mut icons.colors, color);
                let c = put(&mut icons.accents, accent);
                a || b || c
            }
            None => {
                let a = put(&mut icons.icons, None);
                let b = put(&mut icons.colors, None);
                let c = put(&mut icons.accents, None);
                a || b || c
            }
        };
        if changed {
            self.write(GraphFile::Icons, &icons).await?;
        }
        Ok(changed)
    }

    /// The placement mode of this graph, `placement.json` in the graph directory
    pub fn placement_path(&self) -> PathBuf {
        self.file(GraphFile::Placement)
    }

    /// Whether new nodes go beside their parent for a placer to place (true, also when never set) or to the
    /// to-be-placed area for a Reorder (false)
    pub async fn auto_place(&self) -> Result<bool> {
        let _guard = self.lock.lock().await;
        Ok(self
            .read::<Option<PlacementMode>>(GraphFile::Placement)
            .await?
            .is_none_or(|m| m.auto))
    }

    pub async fn store_auto_place(&self, auto: bool) -> Result<()> {
        let _guard = self.lock.lock().await;
        self.write(GraphFile::Placement, &PlacementMode { auto })
            .await
    }

    /// The cameras; a broken file stands in with the last good copy, and with none (broken at the start) is no cameras:
    /// views start at their default camera, which is all a camera is worth (aim-fal.68)
    async fn read_cameras(&self) -> Result<BTreeMap<String, Camera>> {
        Ok(self.read_guarded(&self.cameras).await.unwrap_or_default())
    }

    /// Where `view` was left; none stored yet is `None`
    pub async fn camera(&self, view: &str) -> Result<Option<Camera>> {
        let _guard = self.lock.lock().await;
        Ok(self.read_cameras().await?.get(view).copied())
    }

    /// Stores the camera of `view`, leaving the other views' cameras as they are
    pub async fn store_camera(&self, view: &str, camera: Camera) -> Result<()> {
        let _guard = self.lock.lock().await;
        let mut cameras = self.read_cameras().await?;
        cameras.insert(view.to_string(), camera);
        let bytes = serde_json::to_vec(&cameras)?;
        write_atomic(&self.cameras, &bytes).await?;
        self.good
            .lock()
            .unwrap()
            .insert(self.cameras.clone(), bytes);
        Ok(())
    }
}

fn mtime(path: &Path) -> Option<std::time::SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// The body of `PUT /api/placement`, and the placement file
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
struct PlacementMode {
    auto: bool,
}

/// JSON for a file in git (aim-fal.62): keys sorted, the top two levels spread one entry per line, everything deeper
/// on the line of its entry, and a newline at the end. A moved node or a new icon changes one line, and changes to
/// different entries rarely meet in a merge.
pub fn stable_json(value: &impl Serialize) -> Result<Vec<u8>> {
    fn write(out: &mut String, v: &serde_json::Value, depth: usize, indent: usize) {
        use serde_json::Value;
        let pad = |out: &mut String, n: usize| out.extend(std::iter::repeat_n("  ", n));
        match v {
            Value::Object(map) if depth < 2 && !map.is_empty() => {
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort();
                out.push_str("{\n");
                for (i, k) in keys.iter().enumerate() {
                    pad(out, indent + 1);
                    out.push_str(&serde_json::to_string(k).expect("a key serialises"));
                    out.push_str(": ");
                    write(out, &map[k.as_str()], depth + 1, indent + 1);
                    out.push_str(if i + 1 < keys.len() { ",\n" } else { "\n" });
                }
                pad(out, indent);
                out.push('}');
            }
            Value::Array(items) if depth < 2 && !items.is_empty() => {
                out.push_str("[\n");
                for (i, item) in items.iter().enumerate() {
                    pad(out, indent + 1);
                    write(out, item, depth + 1, indent + 1);
                    out.push_str(if i + 1 < items.len() { ",\n" } else { "\n" });
                }
                pad(out, indent);
                out.push(']');
            }
            _ => out.push_str(&compact_sorted(v)),
        }
    }
    fn compact_sorted(v: &serde_json::Value) -> String {
        use serde_json::Value;
        match v {
            Value::Object(map) => {
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort();
                let inner: Vec<String> = keys
                    .iter()
                    .map(|k| {
                        format!(
                            "{}:{}",
                            serde_json::to_string(k).expect("a key serialises"),
                            compact_sorted(&map[k.as_str()])
                        )
                    })
                    .collect();
                format!("{{{}}}", inner.join(","))
            }
            Value::Array(items) => {
                let inner: Vec<String> = items.iter().map(compact_sorted).collect();
                format!("[{}]", inner.join(","))
            }
            _ => serde_json::to_string(v).expect("a value serialises"),
        }
    }
    let value = serde_json::to_value(value)?;
    let mut out = String::new();
    write(&mut out, &value, 0, 0);
    out.push('\n');
    Ok(out.into_bytes())
}

/// Writes to a temporary file beside `path` and renames it over `path`, so a reader never sees half a file, and a
/// crash at any point leaves either the old file or the new one, whole (aim-fal.68)
async fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let (path, bytes) = (path.to_path_buf(), bytes.to_vec());
    tokio::task::spawn_blocking(move || write_atomic_sync(&path, &bytes)).await?
}

pub(crate) fn write_atomic_sync(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = write_temp(path, bytes)?;
    let renamed =
        std::fs::rename(&tmp, path).with_context(|| format!("writing {}", path.display()));
    if renamed.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    renamed?;
    // the rename itself reaches the disk only with the directory
    let dir = path.parent().context("graph file path has no directory")?;
    std::fs::File::open(dir)
        .and_then(|d| d.sync_all())
        .with_context(|| format!("syncing {}", dir.display()))
}

/// The first half of [`write_atomic_sync`]: `bytes` in a new temporary file beside `path`, on the disk (synced) before
/// it answers its name. The name is `.<file>.<pid>.<n>.tmp`, apart for every write, so two writers (two cores on one
/// store) never write into each other's file. Public for the test of a crash between the write and the rename.
pub fn write_temp(path: &Path, bytes: &[u8]) -> Result<PathBuf> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let dir = path.parent().context("graph file path has no directory")?;
    std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    let name = path
        .file_name()
        .context("graph file path has no name")?
        .to_string_lossy();
    let tmp = dir.join(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    ));
    let written = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .and_then(|mut f| {
            f.write_all(bytes)?;
            f.sync_all()
        })
        .with_context(|| format!("writing {}", tmp.display()));
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written.map(|()| tmp)
}

/// The versions of the file `name` in `dir` that git has, newest first, each with where it came from: up to the
/// last 20 commits that changed it, in the repository `dir` is in, each read when asked for. None without git or a
/// repository.
fn git_versions(dir: &Path, name: &str) -> impl Iterator<Item = (String, Vec<u8>)> {
    let dir = dir.to_path_buf();
    let git = move |args: &[&str]| {
        std::process::Command::new("git")
            .arg("-C")
            .arg(&dir)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| o.stdout)
    };
    let log = git(&["log", "-n", "20", "--format=%h %cI", "--", name]).unwrap_or_default();
    let name = name.to_string();
    String::from_utf8_lossy(&log)
        .lines()
        .map(str::to_string)
        .collect::<Vec<_>>()
        .into_iter()
        .filter_map(move |line| {
            let (hash, date) = line.split_once(' ')?;
            let bytes = git(&["show", &format!("{hash}:./{name}")])?;
            Some((format!("git commit {hash} ({date})"), bytes))
        })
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

pub(crate) struct AppState<T> {
    pub(crate) tracker: T,
    pub(crate) layout: LayoutStore,
    /// SSE frames for every `/api/events` client
    frames: broadcast::Sender<Bytes>,
    /// The directory the view comes from in dev mode; the embedded copy otherwise
    dist: Option<PathBuf>,
    /// Dev mode: where the marker tool's notes go
    feedback_parent: Option<String>,
    /// What agents highlight for the user (`graph_highlight`), by number, oldest first, each until it runs out or is
    /// dropped: in memory only, for views that open after the event. An agent may have several (Anders, aim-fal.47).
    /// A highlight holds until a view reports the user active (`POST /api/highlights/countdown`); only then it counts
    /// down (Anders, aim-fal.47: "It should. Mousing over the log should pause the countdown")
    highlights: std::sync::Mutex<Highlights>,
    /// The scope locks of the jobs that write the layout (aim-fal.73, crate::locks): in memory only
    pub(crate) locks: std::sync::Mutex<crate::locks::Locks>,
    /// Wakes the loop that sends `event: locks`: a lock changed, or the layout or graph did while locks hold
    locks_dirty: Arc<Notify>,
}

#[derive(Default)]
struct Highlights {
    /// The number of the last highlight; its ID is `h<number>`
    last: u64,
    all: BTreeMap<u64, Highlight>,
}

/// One highlight: who made it, the data of its `event: highlight` without `seconds`, its countdown, and when it came
struct Highlight {
    agent: String,
    data: serde_json::Value,
    left: Countdown,
    came: std::time::Instant,
}

/// Where the countdown of a highlight is
#[derive(Clone, Copy)]
enum Countdown {
    /// Held, with this much left: it came while nobody was active, or a view paused it
    Held(Duration),
    /// Counting down: it runs out then
    Until(std::time::Instant),
}

impl Highlight {
    fn showing(&self, now: std::time::Instant) -> bool {
        match self.left {
            Countdown::Held(_) => true,
            Countdown::Until(t) => t > now,
        }
    }
}

/// Which highlights a clear drops
pub(crate) enum Clear<'a> {
    /// Every one of this agent (its `graph_highlight` with `clear: true`)
    Agent(&'a str),
    /// Those of this agent with these IDs (its `graph_highlight` with `clear: [<id>, …]`)
    AgentIds(&'a str, &'a [String]),
    /// The one with this ID (`DELETE /api/highlights/{id}`)
    Id(&'a str),
    /// Every one (`DELETE /api/highlights`)
    All,
}

/// When the core announces unplaced nodes (`event: placement`): once new ones have stopped turning up for `quiet`,
/// at most `max_wait` after the first of a batch, and again every `repeat` while some stay unplaced
#[derive(Debug, Clone, Copy)]
pub struct Timing {
    pub quiet: Duration,
    pub max_wait: Duration,
    pub repeat: Duration,
    /// How long a scope lock holds without a renewal (aim-fal.73)
    pub lease: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            quiet: Duration::from_secs(20),
            max_wait: Duration::from_secs(120),
            repeat: Duration::from_secs(15 * 60),
            lease: crate::locks::LEASE,
        }
    }
}

/// The API's router over a tracker. Starts one watcher on the tracker's changes and fans them out to every
/// `/api/events` client; the watcher ends with the router. With `dev`, builds the view once, serves it from disk and
/// sends a reload after every rebuild.
pub fn router<T>(tracker: T, layout: LayoutStore, dev: Option<Dev>) -> Result<Router>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    router_with(tracker, layout, dev, Timing::default())
}

/// [`router`] with the placement announcements timed by `timing`. Must run inside a tokio runtime: it starts the
/// task that places new nodes beside their parent and announces them.
pub fn router_with<T>(
    tracker: T,
    layout: LayoutStore,
    dev: Option<Dev>,
    timing: Timing,
) -> Result<Router>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let (frames, _) = broadcast::channel(16);
    let rx = tracker.changes()?;
    let weak = frames.downgrade();
    let graph_changed = Arc::new(Notify::new());
    let changed = graph_changed.clone();
    let locks_dirty = Arc::new(Notify::new());
    let locks_graph = locks_dirty.clone();
    // The tracker's receiver is blocking; a thread forwards it until the router (the only strong sender) is gone
    std::thread::Builder::new()
        .name("beads-graph-events".into())
        .spawn(move || {
            while rx.recv().is_ok() {
                let Some(tx) = weak.upgrade() else { return };
                // no subscribers is fine: nobody is watching right now
                let _ = tx.send(Bytes::from_static(GRAPH_EVENT.as_bytes()));
                changed.notify_one();
                // a lock's nodes follow the graph: its frame may change
                locks_graph.notify_one();
            }
        })?;
    if let Some(parent) = dev.as_ref().and_then(|d| d.feedback_parent.as_deref()) {
        let g = tracker.graph()?;
        if !g.nodes.iter().any(|n| n.id == parent) {
            anyhow::bail!("--feedback-parent {parent}: no such issue");
        }
    }
    if let Some(dev) = &dev {
        let weak = frames.downgrade();
        dev.watch(move || {
            let Some(tx) = weak.upgrade() else {
                return false;
            };
            let _ = tx.send(Bytes::from_static(RELOAD_EVENT.as_bytes()));
            true
        })?;
    }

    let state = Arc::new(AppState {
        tracker,
        layout,
        frames,
        dist: dev.as_ref().map(|d| d.dist()),
        feedback_parent: dev.as_ref().and_then(|d| d.feedback_parent.clone()),
        highlights: std::sync::Mutex::default(),
        locks: std::sync::Mutex::new(crate::locks::Locks::new(timing.lease)),
        locks_dirty: locks_dirty.clone(),
    });
    tokio::spawn(locks_loop(Arc::downgrade(&state), locks_dirty));
    tokio::spawn(placement_loop(
        Arc::downgrade(&state),
        graph_changed,
        timing,
    ));
    tokio::spawn(graph_files_loop(Arc::downgrade(&state)));
    let mut app = Router::new();
    if dev.is_some() {
        app = app.route(
            "/api/dev/annotations",
            get(get_annotations::<T>).post(post_annotation::<T>),
        );
    }
    Ok(app
        .route("/api/graph", get(graph::<T>))
        .route("/api/events", get(events::<T>))
        .route(
            "/api/layout",
            get(get_layout::<T>)
                .put(put_layout::<T>)
                .patch(patch_layout::<T>),
        )
        .route("/api/sections", get(get_sections::<T>))
        .route("/api/bases", get(get_bases::<T>))
        .route("/api/icons", get(get_icons::<T>))
        .route(
            "/api/highlights",
            get(get_highlights::<T>).delete(delete_highlights::<T>),
        )
        .route("/api/highlights/countdown", post(post_countdown::<T>))
        .route("/api/highlights/{id}", delete(delete_highlight::<T>))
        .route("/api/locks", get(get_locks::<T>).post(post_lock::<T>))
        .route(
            "/api/locks/{id}",
            axum::routing::patch(patch_lock::<T>).delete(delete_lock::<T>),
        )
        .route("/api/camera", get(get_camera::<T>).put(put_camera::<T>))
        .route(
            "/api/placement",
            get(get_placement::<T>).put(put_placement::<T>),
        )
        .route("/api/workspace", get(get_workspace::<T>))
        .route(
            "/api/comments",
            get(get_comments::<T>).post(post_comment::<T>),
        )
        .route("/api/decisions/answer", post(post_decision_answer::<T>))
        .route("/api/issues/title", post(post_title::<T>))
        .route(
            "/api/issues/status",
            get(get_status_options::<T>).post(post_status::<T>),
        )
        .route("/api/issues/close", post(post_close::<T>))
        .route("/api/issues/reopen", post(post_reopen::<T>))
        .route("/api/archive", get(get_archive::<T>).post(post_archive::<T>))
        .route("/mcp", post(crate::mcp::post::<T>).get(crate::mcp::get))
        .fallback(view::<T>)
        .with_state(state))
}

/// How often the core looks at the graph files for changes from outside, as br's watcher looks at issues.jsonl
const GRAPH_FILES_POLL: Duration = Duration::from_secs(1);

/// Watches the graph files in the repository (aim-fal.62) for changes the core didn't write, such as a commit from
/// another machine that the commit unit pulled, and tells the clients to fetch what changed whole. The core reads
/// the files on every request, so nothing else needs reloading. Ends once the router is gone.
async fn graph_files_loop<T>(state: std::sync::Weak<AppState<T>>) {
    let mut ticks = tokio::time::interval(GRAPH_FILES_POLL);
    loop {
        ticks.tick().await;
        let Some(s) = state.upgrade() else { return };
        for file in s.layout.changed() {
            let frame: &'static str = match file {
                GraphFile::Layout => "event: layout\ndata:\n\n",
                GraphFile::Icons => "event: icons\ndata:\n\n",
                GraphFile::Sections => "event: sections\ndata:\n\n",
                GraphFile::Placement => continue,
            };
            // no subscribers is fine: nobody is watching right now
            let _ = s.frames.send(Bytes::from_static(frame.as_bytes()));
        }
    }
}

/// Places new nodes beside their parent after every graph change (and once at the start, for nodes filed while the
/// core was down), and announces the unplaced ones by [`Timing`]. Ends once the router is gone.
async fn placement_loop<T>(
    state: std::sync::Weak<AppState<T>>,
    changed: Arc<Notify>,
    timing: Timing,
) where
    T: Tracker + Clone + Send + Sync + 'static,
{
    use tokio::time::{Instant, sleep_until};
    changed.notify_one();
    let mut batch: Option<(Instant, Instant)> = None; // first and latest new node of the batch
    let mut repeat_at: Option<Instant> = None;
    loop {
        let deadline = match (batch, repeat_at) {
            (Some((first, last)), _) => Some((last + timing.quiet).min(first + timing.max_wait)),
            (None, r) => r,
        };
        let wake = async {
            match deadline {
                Some(d) => sleep_until(d).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = changed.notified() => {
                let Some(s) = state.upgrade() else { return };
                match s.place_new().await {
                    Ok(n) if n > 0 => {
                        let now = Instant::now();
                        batch = Some((batch.map_or(now, |b| b.0), now));
                    }
                    Ok(_) => {}
                    Err(e) => eprintln!("beads-graph: placing new nodes: {e:#}"),
                }
            }
            _ = wake => {
                let Some(s) = state.upgrade() else { return };
                batch = None;
                repeat_at = match s.unplaced().await {
                    Ok(ids) if !ids.is_empty() => {
                        s.announce(&ids);
                        Some(Instant::now() + timing.repeat)
                    }
                    Ok(_) => None,
                    Err(e) => {
                        eprintln!("beads-graph: listing unplaced nodes: {e:#}");
                        Some(Instant::now() + timing.repeat)
                    }
                };
            }
        }
        // the router is gone: nobody to place for
        if state.strong_count() == 0 {
            return;
        }
    }
}

/// Binds 127.0.0.1 on `port` (0: one the OS picks) and serves until the process ends. Prints `listening <url>` as the
/// first line on stdout once the socket accepts connections.
pub async fn serve<T>(tracker: T, layout: LayoutStore, dev: Option<Dev>, port: u16) -> Result<()>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let app = router(tracker, layout, dev)?;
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
    let mut g = read_graph(&s.tracker).await?;
    if let Some(repo) = q.repo.filter(|r| !r.is_empty()) {
        g = g.for_repo(&repo);
    }
    Ok(Json(g))
}

/// Written out by hand: axum's `Event` drops an empty `data:` line, and EventSource dispatches no event without one
const GRAPH_EVENT: &str = "event: graph\ndata:\n\n";
/// Dev mode: the view was rebuilt
const RELOAD_EVENT: &str = "event: reload\ndata:\n\n";
/// A comment now and then, so proxies and the client see the connection alive
const KEEP_ALIVE: &str = ":\n\n";

/// The body of `event: layout`: the positions and routes that changed (`None`: dropped), or with `replace` the whole
/// layout. `positions` is always there (clients from before routes read it); `routes` only when one changed.
#[derive(Serialize)]
struct LayoutEvent<'a> {
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    replace: bool,
    positions: &'a BTreeMap<String, Option<Position>>,
    #[serde(skip_serializing_if = "routes_unchanged")]
    routes: &'a BTreeMap<String, Option<Vec<Waypoint>>>,
}

fn routes_unchanged(r: &&BTreeMap<String, Option<Vec<Waypoint>>>) -> bool {
    r.is_empty()
}

impl<T> AppState<T> {
    /// Tells every `/api/events` client what changed in the layout
    pub(crate) fn layout_changed(&self, change: &LayoutChange, replace: bool) {
        let data = serde_json::to_string(&LayoutEvent {
            replace,
            positions: &change.positions,
            routes: &change.routes,
        })
        .expect("positions serialise");
        // no subscribers is fine: nobody is watching right now
        let _ = self
            .frames
            .send(Bytes::from(format!("event: layout\ndata: {data}\n\n")));
        // the frame of a lock follows its nodes
        if !self.locks.lock().expect("locks lock").is_empty() {
            self.locks_dirty.notify_one();
        }
    }

    /// `event: icons`: the icon of `id` was set or dropped; clients fetch `GET /api/icons`
    pub(crate) fn icons_changed(&self, id: &str) {
        let data = serde_json::json!({ "id": id });
        let _ = self
            .frames
            .send(Bytes::from(format!("event: icons\ndata: {data}\n\n")));
    }

    /// `event: sections`: the sections as they are now, whole
    pub(crate) fn sections_changed(&self, sections: &Sections) {
        let data = serde_json::to_string(sections).expect("sections serialise");
        let _ = self
            .frames
            .send(Bytes::from(format!("event: sections\ndata: {data}\n\n")));
    }

    /// Puts the nodes without a stored position beside their parent (`auto`), and tells the clients. Answers how many.
    pub(crate) async fn place_new(&self) -> Result<usize>
    where
        T: Tracker + Clone + Send + Sync + 'static,
    {
        let graph = read_graph(&self.tracker).await?;
        let shape = crate::placement::Shape::new(&graph);
        let auto = self.layout.auto_place().await?;
        let (_, changes) = self
            .layout
            .update(|layout| {
                LayoutChange::positions(
                    if auto {
                        crate::placement::beside_parents(&shape, layout)
                    } else {
                        crate::placement::to_be_placed(&shape, layout)
                    }
                    .into_iter()
                    .map(|(id, p)| (id, Some(p)))
                    .collect(),
                )
            })
            .await?;
        if !changes.is_empty() {
            self.layout_changed(&changes, false);
        }
        Ok(changes.positions.len())
    }

    /// The nodes of the graph that are unplaced, in graph order
    pub(crate) async fn unplaced(&self) -> Result<Vec<String>>
    where
        T: Tracker + Clone + Send + Sync + 'static,
    {
        let graph = read_graph(&self.tracker).await?;
        let layout = self.layout.load().await?;
        Ok(graph
            .nodes
            .iter()
            .filter(|n| crate::placement::is_unplaced(&layout, &n.id))
            .map(|n| n.id.clone())
            .collect())
    }

    /// `event: attention`: where a layout MCP call looked (contract section 2); nobody watching is fine
    pub(crate) fn attention(&self, data: &serde_json::Value) {
        let _ = self
            .frames
            .send(Bytes::from(format!("event: attention\ndata: {data}\n\n")));
    }

    /// `event: highlight`: `agent` highlights `data` (its box, IDs, label) for `seconds` once a view reports the user
    /// active, beside the highlights it already has. Answers the new highlight's ID.
    pub(crate) fn highlight(
        &self,
        agent: &str,
        mut data: serde_json::Value,
        seconds: u64,
    ) -> String {
        let mut hs = self.highlights.lock().expect("highlights lock");
        let now = std::time::Instant::now();
        hs.all.retain(|_, h| h.showing(now));
        hs.last += 1;
        let n = hs.last;
        let id = format!("h{n}");
        data["id"] = serde_json::json!(id);
        data["agent"] = serde_json::json!(agent);
        hs.all.insert(
            n,
            Highlight {
                agent: agent.to_owned(),
                data: data.clone(),
                left: Countdown::Held(Duration::from_secs(seconds)),
                came: now,
            },
        );
        drop(hs);
        data["seconds"] = serde_json::json!(seconds);
        let _ = self
            .frames
            .send(Bytes::from(format!("event: highlight\ndata: {data}\n\n")));
        id
    }

    /// Drops the highlights `which` names that still show and sends `event: highlight` with their IDs in `clear`
    /// (nothing when none did). Answers those IDs.
    pub(crate) fn clear_highlights(&self, which: Clear<'_>) -> Vec<String> {
        let mut hs = self.highlights.lock().expect("highlights lock");
        let now = std::time::Instant::now();
        hs.all.retain(|_, h| h.showing(now));
        let is =
            |id: &str, n: u64| id.strip_prefix('h').and_then(|x| x.parse::<u64>().ok()) == Some(n);
        let mut gone = Vec::new();
        hs.all.retain(|n, h| {
            let hit = match which {
                Clear::Agent(a) => h.agent == a,
                Clear::AgentIds(a, ids) => h.agent == a && ids.iter().any(|id| is(id, *n)),
                Clear::Id(id) => is(id, *n),
                Clear::All => true,
            };
            if hit {
                gone.push(format!("h{n}"));
            }
            !hit
        });
        drop(hs);
        if !gone.is_empty() {
            let v = serde_json::json!({ "clear": gone });
            let _ = self
                .frames
                .send(Bytes::from(format!("event: highlight\ndata: {v}\n\n")));
        }
        gone
    }

    /// The highlights still showing, oldest first, each with the `seconds` it has left, `held` while its countdown
    /// waits, and its `age`, the seconds since it came
    fn highlights(&self) -> Vec<serde_json::Value> {
        let mut hs = self.highlights.lock().expect("highlights lock");
        let now = std::time::Instant::now();
        hs.all.retain(|_, h| h.showing(now));
        hs.all
            .values()
            .map(|h| {
                let mut v = h.data.clone();
                let (left, held) = match h.left {
                    Countdown::Held(d) => (d, true),
                    Countdown::Until(t) => (t - now, false),
                };
                v["seconds"] = serde_json::json!(left.as_secs_f64().ceil() as u64);
                v["age"] = serde_json::json!(now.duration_since(h.came).as_secs());
                if held {
                    v["held"] = serde_json::json!(true);
                }
                v
            })
            .collect()
    }

    /// A view reports the user active (`run`): every held highlight counts down from what it has left. Or the user
    /// points at the log (not `run`): every highlight counting down holds where it is.
    fn countdown(&self, run: bool) {
        let mut hs = self.highlights.lock().expect("highlights lock");
        let now = std::time::Instant::now();
        hs.all.retain(|_, h| h.showing(now));
        for h in hs.all.values_mut() {
            h.left = match (h.left, run) {
                (Countdown::Held(d), true) => Countdown::Until(now + d),
                (Countdown::Until(t), false) => Countdown::Held(t - now),
                (c, _) => c,
            };
        }
    }

    /// `event: placement`: these nodes wait for a placer
    fn announce(&self, ids: &[String]) {
        let data =
            serde_json::to_string(&serde_json::json!({ "ids": ids })).expect("IDs serialise");
        let _ = self
            .frames
            .send(Bytes::from(format!("event: placement\ndata: {data}\n\n")));
    }

    /// Merges `change` into the stored layout like [`patch_layout`](Self::patch_layout), and pushes the neighbours
    /// of every project whose base it changed out of the way, in the same write (aim-fal.46, crate::bases::push).
    /// Routes it leaves running through a node or base go too (aim-fal.84, crate::placement::stale_routes).
    /// Answers the layout after it, the change with what followed from it (the pushes among it), and what moved.
    pub(crate) async fn patch_layout_pushing(
        &self,
        shape: &crate::placement::Shape<'_>,
        change: &LayoutChange,
    ) -> Result<(Layout, LayoutChange, Vec<crate::bases::Pushed>)> {
        let mut pushed = Vec::new();
        let (layout, change) = self
            .layout
            .update(|before| {
                let mut after = before.clone();
                after.apply(change);
                let (moves, p) = crate::bases::push(shape, before, &after);
                pushed = p;
                let mut all = change.clone();
                for (id, pos) in moves {
                    all.positions.entry(id).or_insert(Some(pos));
                }
                // routes the write leaves running through nodes or bases go too, named in `unrouted` (aim-fal.84)
                let mut written = before.clone();
                written.apply(&all);
                for key in crate::placement::stale_routes(shape, before, &written, &all.routes) {
                    all.routes.insert(key, None);
                }
                all
            })
            .await?;
        if !change.is_empty() {
            self.layout_changed(&change, false);
        }
        Ok((layout, change, pushed))
    }

    /// Merges `change` into the stored layout and tells the clients. Answers the layout after it and the change
    /// with what followed from it (routes moved along or dropped).
    pub(crate) async fn patch_layout(
        &self,
        change: &LayoutChange,
    ) -> Result<(Layout, LayoutChange)> {
        let (layout, change) = self.layout.patch(change).await?;
        if !change.is_empty() {
            self.layout_changed(&change, false);
        }
        Ok((layout, change))
    }
}

impl<T> AppState<T>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    /// A lock changed: `event: locks` follows (contract section 2)
    pub(crate) fn locks_changed(&self) {
        self.locks_dirty.notify_one();
    }

    /// The MCP call of `agent` at `now` renews its lock, if it holds one
    pub(crate) fn locks_touch(&self, agent: &str) {
        self.locks
            .lock()
            .expect("locks lock")
            .renew_holder(agent, std::time::Instant::now());
    }

    /// Whether `agent` may write the nodes `ids` and the edges `edges` now (crate::locks::Locks::may_write)
    pub(crate) fn may_write(
        &self,
        agent: &str,
        shape: &crate::placement::Shape<'_>,
        ids: &[&str],
        edges: &[(&str, &str)],
    ) -> Result<(), String> {
        let mut locks = self.locks.lock().expect("locks lock");
        let had = !locks.is_empty();
        let r = locks.may_write(agent, ids, edges, shape, std::time::Instant::now());
        if had && locks.is_empty() {
            self.locks_dirty.notify_one();
        }
        r
    }

    /// Takes a lock (`POST /api/locks`, `layout_lock`) in the graph as `shape` has it
    pub(crate) fn take_lock(
        &self,
        req: crate::locks::Request,
        shape: &crate::placement::Shape<'_>,
    ) -> Result<crate::locks::Lock, crate::locks::Refused> {
        let r = self
            .locks
            .lock()
            .expect("locks lock")
            .take(req, shape, std::time::Instant::now());
        // a refusal may still have dropped locks that ran out
        self.locks_changed();
        r
    }

    /// The locks that hold, each with its `box`: the bounds of the outlines of the nodes it frames (the scope's
    /// members, for a set of nodes those named) that are placed, absent when none is
    pub(crate) async fn locks_json(&self) -> Result<serde_json::Value> {
        let now = std::time::Instant::now();
        let (list, lease) = {
            let mut locks = self.locks.lock().expect("locks lock");
            (locks.list(now), locks.lease())
        };
        let mut out = Vec::new();
        if !list.is_empty() {
            let graph = read_graph(&self.tracker).await?;
            let shape = crate::placement::Shape::new(&graph);
            let layout = self.layout.load().await?;
            for l in &list {
                let mut v = l.json(now);
                let framed = l.scope.framed(l.job, &shape);
                if let Some(b) = crate::placement::outline_bounds(&shape, &layout, &framed) {
                    v["box"] = serde_json::json!(b);
                }
                out.push(v);
            }
        }
        Ok(serde_json::json!({"locks": out, "lease": lease.as_secs()}))
    }
}

/// How long the locks loop waits after a change for more before it sends: a placer's burst of writes is one event
const LOCKS_SETTLE: Duration = Duration::from_millis(250);

/// Sends `event: locks` with every lock, whole, after each change: a lock taken, handed on, renewed past nothing,
/// released or run out, or its frame moved with the layout or the graph. Ages alone send nothing: the view counts them.
async fn locks_loop<T>(state: std::sync::Weak<AppState<T>>, dirty: Arc<Notify>)
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    use tokio::time::{Instant, sleep, sleep_until};
    let mut last = String::from("[]");
    loop {
        let expiry = {
            let Some(s) = state.upgrade() else { return };
            let next = s.locks.lock().expect("locks lock").next_expiry();
            next.map(|t| {
                let left = t.saturating_duration_since(std::time::Instant::now());
                Instant::now() + left + Duration::from_millis(10)
            })
        };
        let wake = async {
            match expiry {
                Some(d) => sleep_until(d).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = dirty.notified() => sleep(LOCKS_SETTLE).await,
            _ = wake => {}
        }
        let Some(s) = state.upgrade() else { return };
        match s.locks_json().await {
            Ok(v) => {
                // what the view draws, without the ages, which change every second
                let mut key = v["locks"].clone();
                for l in key.as_array_mut().into_iter().flatten() {
                    if let Some(o) = l.as_object_mut() {
                        o.remove("age");
                        o.remove("expires");
                    }
                }
                let key = key.to_string();
                if key != last {
                    last = key;
                    let _ = s
                        .frames
                        .send(Bytes::from(format!("event: locks\ndata: {v}\n\n")));
                }
            }
            Err(e) => eprintln!("beads-graph: listing locks: {e:#}"),
        }
        drop(s);
        if state.strong_count() == 0 {
            return;
        }
    }
}

/// The locks that hold (contract section 2)
async fn get_locks<T>(
    State(s): State<Arc<AppState<T>>>,
) -> Result<Json<serde_json::Value>, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    Ok(Json(s.locks_json().await?))
}

/// Takes a lock: `201` and the lock, `409` with the locks in the way, `400` for a request the core can't use
async fn post_lock<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(req): Json<crate::locks::Request>,
) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let graph = read_graph(&s.tracker).await?;
    let shape = crate::placement::Shape::new(&graph);
    Ok(match s.take_lock(req, &shape) {
        Ok(l) => (StatusCode::CREATED, Json(l.json(std::time::Instant::now()))).into_response(),
        Err(crate::locks::Refused::Bad(m)) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": m})),
        )
            .into_response(),
        Err(crate::locks::Refused::Overlap {
            message,
            conflicts,
            ids,
        }) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({"error": message, "conflicts": conflicts, "ids": ids})),
        )
            .into_response(),
    })
}

#[derive(Deserialize, Default)]
struct LockUpdate {
    #[serde(default)]
    holder: Option<String>,
}

/// Renews a lock, and with `holder` hands it to that agent: `200` and the lock, `404` when it doesn't hold
async fn patch_lock<T>(
    State(s): State<Arc<AppState<T>>>,
    axum::extract::Path(id): axum::extract::Path<String>,
    body: Option<Json<LockUpdate>>,
) -> Response
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let u = body.map(|Json(u)| u).unwrap_or_default();
    let now = std::time::Instant::now();
    let l = s
        .locks
        .lock()
        .expect("locks lock")
        .update(&id, u.holder.as_deref(), now);
    match l {
        Some(l) => {
            if u.holder.is_some() {
                s.locks_changed();
            }
            Json(l.json(now)).into_response()
        }
        None => {
            s.locks_changed();
            (StatusCode::NOT_FOUND, "no such lock\n").into_response()
        }
    }
}

/// Releases a lock: `204`, `404` when it doesn't hold
async fn delete_lock<T>(
    State(s): State<Arc<AppState<T>>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> StatusCode
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let gone = s.locks.lock().expect("locks lock").release(&id);
    s.locks_changed();
    if gone {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    }
}

async fn events<T>(State(s): State<Arc<AppState<T>>>) -> Response {
    // A lagged receiver missed frames. For the graph the view only needs to know there was a change; layout events
    // carry positions, so a miss means fetching the layout whole. In dev mode a reload stands in for whatever was
    // missed, since it refetches everything anyway.
    let lagged: &'static str = if s.dist.is_some() {
        RELOAD_EVENT
    } else {
        // a layout event without data: fetch the layout whole
        "event: graph\ndata:\n\nevent: layout\ndata:\n\nevent: sections\ndata:\n\nevent: icons\ndata:\n\nevent: locks\ndata:\n\n"
    };
    let changes = BroadcastStream::new(s.frames.subscribe())
        .map(move |frame| frame.unwrap_or_else(|_| Bytes::from_static(lagged.as_bytes())));
    let mut ticks = tokio::time::interval(Duration::from_secs(15));
    ticks.reset(); // the first tick would fire at once
    let keep_alive = IntervalStream::new(ticks).map(|_| Bytes::from_static(KEEP_ALIVE.as_bytes()));
    let stream = changes.merge(keep_alive).map(Ok::<_, Infallible>);
    (
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        Body::from_stream(stream),
    )
        .into_response()
}

/// br blocks (and runs on a big-stack thread of its own inside): keep it off the async workers
/// The graph without its archived issues (aim-fal.83.1): what everything but the archive works on.
pub(crate) async fn read_graph<T>(tracker: &T) -> Result<Graph>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    Ok(read_whole_graph(tracker).await?.live())
}

/// Every issue the tracker lists, archived ones included.
pub(crate) async fn read_whole_graph<T>(tracker: &T) -> Result<Graph>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let tracker = tracker.clone();
    tokio::task::spawn_blocking(move || tracker.graph())
        .await
        .context("reading the graph")?
}

#[derive(Serialize)]
struct Annotations {
    annotations: Vec<Note>,
}

/// Dev mode only (the route exists only then): the open notes. Without a feedback parent there are none, and the view
/// still learns that it runs in dev mode.
async fn get_annotations<T>(
    State(s): State<Arc<AppState<T>>>,
) -> Result<Json<Annotations>, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let annotations = match &s.feedback_parent {
        Some(parent) => annotations::notes(&read_graph(&s.tracker).await?, parent),
        None => Vec::new(),
    };
    Ok(Json(Annotations { annotations }))
}

async fn post_annotation<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(note): Json<NewNote>,
) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let Some(parent) = s.feedback_parent.clone() else {
        return Ok((
            StatusCode::CONFLICT,
            "no --feedback-parent: notes have nowhere to go\n",
        )
            .into_response());
    };
    if note.text.trim().is_empty() {
        return Ok((StatusCode::BAD_REQUEST, "text is required\n").into_response());
    }
    let graph = read_graph(&s.tracker).await?;
    let issue = note.issue(&graph, &parent);
    let tracker = s.tracker.clone();
    let id = tokio::task::spawn_blocking(move || tracker.create(&issue))
        .await
        .context("filing the note")??;
    eprintln!("beads-graph: note filed as {id}");
    Ok(Json(serde_json::json!({ "id": id })).into_response())
}

async fn get_layout<T>(State(s): State<Arc<AppState<T>>>) -> Result<Json<Layout>, ApiError> {
    Ok(Json(s.layout.load().await?))
}

async fn get_sections<T>(State(s): State<Arc<AppState<T>>>) -> Result<Json<Sections>, ApiError> {
    Ok(Json(s.layout.sections().await?))
}

/// `GET /api/bases`: the project bases as the layout has them now (aim-fal.46)
async fn get_bases<T>(
    State(s): State<Arc<AppState<T>>>,
) -> Result<Json<serde_json::Value>, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let graph = read_graph(&s.tracker).await?;
    let layout = s.layout.load().await?;
    let bases = tokio::task::spawn_blocking(move || {
        let shape = crate::placement::Shape::new(&graph);
        crate::bases::bases(&shape, &layout)
    })
    .await
    .context("working out the bases")?;
    Ok(Json(serde_json::json!({ "bases": bases })))
}

/// `GET /api/icons`: the stored project icons, and the projects without one, in graph order (aim-fal.46)
async fn get_icons<T>(
    State(s): State<Arc<AppState<T>>>,
) -> Result<Json<serde_json::Value>, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let graph = read_graph(&s.tracker).await?;
    let icons = s.layout.icons().await?;
    let shape = crate::placement::Shape::new(&graph);
    let missing: Vec<&str> = shape
        .ids()
        .filter(|id| shape.is_base(id) && !icons.icons.contains_key(*id))
        .collect();
    Ok(Json(
        serde_json::json!({ "icons": icons.icons, "colors": icons.colors, "accents": icons.accents, "missing": missing }),
    ))
}

async fn get_highlights<T>(State(s): State<Arc<AppState<T>>>) -> Json<serde_json::Value> {
    Json(serde_json::json!({ "highlights": s.highlights() }))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct CountdownBody {
    run: bool,
}

/// The user is active on a view (`run: true`): held highlights count down; or points at its log (`run: false`):
/// they hold (aim-fal.47)
async fn post_countdown<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(b): Json<CountdownBody>,
) -> StatusCode {
    s.countdown(b.run);
    StatusCode::NO_CONTENT
}

/// Drops every highlight, for every view (the log's "Clear all", aim-fal.47)
async fn delete_highlights<T>(State(s): State<Arc<AppState<T>>>) -> StatusCode {
    s.clear_highlights(Clear::All);
    StatusCode::NO_CONTENT
}

/// Drops one highlight, for every view (an "x" in the log, aim-fal.47); 404 when it no longer shows
async fn delete_highlight<T>(
    State(s): State<Arc<AppState<T>>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> StatusCode {
    if s.clear_highlights(Clear::Id(&id)).is_empty() {
        StatusCode::NOT_FOUND
    } else {
        StatusCode::NO_CONTENT
    }
}

async fn put_layout<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(layout): Json<Layout>,
) -> Result<Response, ApiError> {
    if !layout.positions.values().all(Position::is_valid)
        || !layout.routes.values().flatten().all(Waypoint::is_valid)
    {
        return Ok((StatusCode::BAD_REQUEST, "x and y must be finite\n").into_response());
    }
    s.layout.store(&layout).await?;
    let all = LayoutChange {
        positions: layout
            .positions
            .iter()
            .map(|(id, p)| (id.clone(), Some(*p)))
            .collect(),
        routes: layout
            .routes
            .iter()
            .map(|(k, r)| (k.clone(), Some(r.clone())))
            .collect(),
    };
    s.layout_changed(&all, true);
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// `PATCH /api/layout`: a [`LayoutChange`], positions and routes to set, `null` to drop one
async fn patch_layout<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(patch): Json<LayoutChange>,
) -> Result<Response, ApiError> {
    if !patch.is_valid() {
        return Ok((StatusCode::BAD_REQUEST, "x and y must be finite\n").into_response());
    }
    s.patch_layout(&patch).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn get_placement<T>(State(s): State<Arc<AppState<T>>>) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let mut body = serde_json::json!({ "unplaced": s.unplaced().await?, "auto": s.layout.auto_place().await? });
    if let Some(w) = &s.layout.workspace {
        body["workspace"] = w.to_string_lossy().into();
    }
    Ok(Json(body).into_response())
}

/// `PUT /api/placement`: `{"auto": bool}`, the placement mode; stored, and applied to nodes that turn up from now on
async fn put_placement<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(mode): Json<PlacementMode>,
) -> Result<StatusCode, ApiError> {
    s.layout.store_auto_place(mode.auto).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `owner/name` from a git remote URL (`git@host:owner/name.git`, `https://host/owner/name`,
/// `ssh://git@host/owner/name.git`): the last two path segments; `None` without two
pub fn repo_from_remote(remote: &str) -> Option<String> {
    let url = remote.trim();
    let path = match url.split_once("://") {
        Some((_, rest)) => rest.split_once('/')?.1,
        None => {
            let (user_host, path) = url.split_once(':')?;
            if user_host.contains('/') {
                return None;
            }
            path
        }
    };
    let path = path.trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    match segments.as_slice() {
        [.., owner, name] => Some(format!("{owner}/{name}")),
        _ => None,
    }
}

/// The URL of remote `origin` from the git config of `dir`, read from the file: the core needs no git on its PATH. A
/// `.git` file (a worktree, a submodule) points to the git dir; a worktree takes its config from the common dir.
pub fn origin_url(dir: &Path) -> Option<String> {
    let dot_git = dir.join(".git");
    let mut git_dir = if dot_git.is_file() {
        let text = std::fs::read_to_string(&dot_git).ok()?;
        let target = text.trim().strip_prefix("gitdir:")?.trim().to_string();
        let target = PathBuf::from(target);
        if target.is_absolute() {
            target
        } else {
            dir.join(target)
        }
    } else {
        dot_git
    };
    if let Ok(common) = std::fs::read_to_string(git_dir.join("commondir")) {
        let common = PathBuf::from(common.trim());
        git_dir = if common.is_absolute() {
            common
        } else {
            git_dir.join(common)
        };
    }
    let config = std::fs::read_to_string(git_dir.join("config")).ok()?;
    let mut in_origin = false;
    for line in config.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_origin = line.replace(' ', "") == "[remote\"origin\"]";
        } else if in_origin
            && let Some((key, value)) = line.split_once('=')
            && key.trim() == "url"
        {
            return Some(value.trim().to_string());
        }
    }
    None
}

/// `GET /api/workspace`: the directory of the graph's br workspace and the repository it is in, from its git remote
/// `origin`. The view opens that repository's scope as everything: the store's own repo holds the graph, not a part
/// of it.
async fn get_workspace<T>(State(s): State<Arc<AppState<T>>>) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let mut body = serde_json::json!({});
    if let Some(dir) = s.layout.workspace.clone() {
        body["dir"] = dir.to_string_lossy().into();
        let remote = tokio::task::spawn_blocking(move || origin_url(&dir))
            .await
            .context("reading the workspace remote")?;
        if let Some(repo) = remote.as_deref().and_then(repo_from_remote) {
            body["repo"] = repo.into();
        }
    }
    Ok(Json(body).into_response())
}

#[derive(Deserialize)]
struct CommentsQuery {
    id: Option<String>,
}

#[derive(Serialize)]
struct Comments {
    comments: Vec<Comment>,
}

#[derive(Deserialize)]
struct NewComment {
    id: String,
    text: String,
    #[serde(default)]
    steering: bool,
}

/// 404 when the tracker has no such issue, so a caller with a stale ID gets a clear answer instead of a 500. An
/// archived issue is known: the archive view reads and changes it like any other.
async fn known_issue<T>(s: &AppState<T>, id: &str) -> Result<Option<Response>, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let graph = read_whole_graph(&s.tracker).await?;
    Ok((!graph.nodes.iter().any(|n| n.id == id))
        .then(|| (StatusCode::NOT_FOUND, format!("no issue {id}\n")).into_response()))
}

/// The comments on one issue, oldest first (contract section 2).
async fn get_comments<T>(
    State(s): State<Arc<AppState<T>>>,
    Query(q): Query<CommentsQuery>,
) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let Some(id) = q.id.filter(|id| !id.is_empty()) else {
        return Ok((StatusCode::BAD_REQUEST, "id is required\n").into_response());
    };
    if let Some(missing) = known_issue(&s, &id).await? {
        return Ok(missing);
    }
    let tracker = s.tracker.clone();
    let comments = tokio::task::spawn_blocking(move || tracker.comments(&id))
        .await
        .context("reading comments")??;
    Ok(Json(Comments { comments }).into_response())
}

/// Files a comment through the tracker (contract section 2); `steering` marks a message held back from a session.
async fn post_comment<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(c): Json<NewComment>,
) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    if c.text.trim().is_empty() {
        return Ok((StatusCode::BAD_REQUEST, "text is required\n").into_response());
    }
    if let Some(missing) = known_issue(&s, &c.id).await? {
        return Ok(missing);
    }
    let tracker = s.tracker.clone();
    let comment =
        tokio::task::spawn_blocking(move || tracker.add_comment(&c.id, &c.text, c.steering))
            .await
            .context("filing the comment")??;
    Ok(Json(comment).into_response())
}

#[derive(Deserialize)]
struct DecisionAnswer {
    id: String,
    text: String,
}

/// Answers an open decision (contract section 2, Anders on aim-fal.53): the text goes on the issue as a comment and
/// the `open-decision` label comes off, both through the tracker. 409 for an issue that isn't an open decision.
async fn post_decision_answer<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(a): Json<DecisionAnswer>,
) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    if a.text.trim().is_empty() {
        return Ok((StatusCode::BAD_REQUEST, "text is required\n").into_response());
    }
    let graph = read_graph(&s.tracker).await?;
    let Some(node) = graph.nodes.iter().find(|n| n.id == a.id) else {
        return Ok((StatusCode::NOT_FOUND, format!("no issue {}\n", a.id)).into_response());
    };
    if node.kind != "decision" || !node.labels.iter().any(|l| l == OPEN_DECISION) {
        return Ok((
            StatusCode::CONFLICT,
            format!("{} is not an open decision\n", a.id),
        )
            .into_response());
    }
    let tracker = s.tracker.clone();
    let comment = tokio::task::spawn_blocking(move || tracker.answer_decision(&a.id, &a.text))
        .await
        .context("answering the decision")??;
    Ok(Json(comment).into_response())
}

#[derive(Deserialize)]
struct NewTitle {
    id: String,
    title: String,
}

#[derive(Deserialize)]
struct NewStatus {
    id: String,
    status: String,
}

#[derive(Deserialize)]
struct Closing {
    id: String,
    #[serde(default)]
    reason: String,
}

/// Runs a write the user makes by hand (aim-fal.75) after the issue was found: `204` when the tracker took it, `409`
/// with the tracker's own words when it refused (a policy, a blocker, a closed issue, a title too long for br).
async fn user_write<T>(
    s: &AppState<T>,
    id: &str,
    write: impl FnOnce(&T) -> anyhow::Result<()> + Send + 'static,
) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    if let Some(missing) = known_issue(s, id).await? {
        return Ok(missing);
    }
    let tracker = s.tracker.clone();
    match tokio::task::spawn_blocking(move || write(&tracker))
        .await
        .context("writing to the tracker")?
    {
        Ok(()) => Ok(StatusCode::NO_CONTENT.into_response()),
        Err(e) => Ok((StatusCode::CONFLICT, format!("{e:#}\n")).into_response()),
    }
}

/// Renames an issue through the tracker, as the user (contract section 2, aim-fal.75).
async fn post_title<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(b): Json<NewTitle>,
) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    if b.title.trim().is_empty() {
        return Ok((StatusCode::BAD_REQUEST, "title is required\n").into_response());
    }
    let id = b.id.clone();
    user_write(&s, &id, move |t| t.set_title(&b.id, &b.title)).await
}

/// What the user may do with an issue's state now (contract section 2, aim-fal.75).
async fn get_status_options<T>(
    State(s): State<Arc<AppState<T>>>,
    Query(q): Query<CommentsQuery>,
) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let Some(id) = q.id.filter(|id| !id.is_empty()) else {
        return Ok((StatusCode::BAD_REQUEST, "id is required\n").into_response());
    };
    if let Some(missing) = known_issue(&s, &id).await? {
        return Ok(missing);
    }
    let tracker = s.tracker.clone();
    let options = tokio::task::spawn_blocking(move || tracker.status_options(&id))
        .await
        .context("reading the status options")??;
    Ok(Json(options).into_response())
}

/// Changes a status through the tracker, as the user; closing and reopening have their own (aim-fal.75).
async fn post_status<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(b): Json<NewStatus>,
) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    if b.status.trim().is_empty() {
        return Ok((StatusCode::BAD_REQUEST, "status is required\n").into_response());
    }
    let id = b.id.clone();
    user_write(&s, &id, move |t| t.set_status(&b.id, b.status.trim())).await
}

/// Closes through the tracker's close, its gates included, as the user, with the reason it needs (aim-fal.75).
async fn post_close<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(b): Json<Closing>,
) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    if b.reason.trim().is_empty() {
        return Ok((StatusCode::BAD_REQUEST, "reason is required\n").into_response());
    }
    let id = b.id.clone();
    user_write(&s, &id, move |t| t.close(&b.id, b.reason.trim())).await
}

/// Opens a closed issue again through the tracker, as the user; the reason is optional (aim-fal.75).
async fn post_reopen<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(b): Json<Closing>,
) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    let id = b.id.clone();
    user_write(&s, &id, move |t| t.reopen(&b.id, &b.reason)).await
}

/// The archived issues and the edges between them (contract section 2, aim-fal.83.1), as graph JSON.
async fn get_archive<T>(State(s): State<Arc<AppState<T>>>) -> Result<Json<Graph>, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    Ok(Json(read_whole_graph(&s.tracker).await?.archive()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Archiving {
    id: String,
    /// false: unarchive
    #[serde(default = "yes")]
    archived: bool,
    /// Only answer what would change
    #[serde(default)]
    dry_run: bool,
}

fn yes() -> bool {
    true
}

#[derive(Serialize)]
pub(crate) struct Archived {
    /// The issue and every one below it, which the write labels or unlabels
    pub(crate) ids: Vec<String>,
    /// Those of them that aren't closed, for a confirmation before archiving work that isn't done
    pub(crate) open: Vec<String>,
}

/// Archives an issue with its whole subtree, or brings it back (contract section 2, aim-fal.83.1), as the user.
async fn post_archive<T>(
    State(s): State<Arc<AppState<T>>>,
    Json(b): Json<Archiving>,
) -> Result<Response, ApiError>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    Ok(match s.archive(&b.id, b.archived, b.dry_run, true).await? {
        Archive::Done(answer) => Json(answer).into_response(),
        Archive::Unknown => (StatusCode::NOT_FOUND, format!("no issue {}\n", b.id)).into_response(),
        Archive::Refused(e) => (StatusCode::CONFLICT, format!("{e:#}\n")).into_response(),
    })
}

/// What [`AppState::archive`] came to.
pub(crate) enum Archive {
    Done(Archived),
    Unknown,
    /// The tracker refused the write
    Refused(anyhow::Error),
}

impl<T> AppState<T>
where
    T: Tracker + Clone + Send + Sync + 'static,
{
    /// Archives `id` with its whole subtree, or brings it back (aim-fal.83.1): the `archived` label on every issue of
    /// the subtree, or off it, as the user when `by_user`, else as the configured actor (the auto-archive agent).
    /// Archived issues keep their stored positions; bringing them back drops those first, so the core places the
    /// subtree again beside its parent like new issues and announces it to a placer. With `dry_run` it only answers.
    pub(crate) async fn archive(
        &self,
        id: &str,
        archived: bool,
        dry_run: bool,
        by_user: bool,
    ) -> Result<Archive> {
        let graph = read_whole_graph(&self.tracker).await?;
        if !graph.nodes.iter().any(|n| n.id == id) {
            return Ok(Archive::Unknown);
        }
        let ids = graph.subtree(id);
        let in_tree: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
        let open = graph
            .nodes
            .iter()
            .filter(|n| in_tree.contains(n.id.as_str()) && n.status != "closed")
            .map(|n| n.id.clone())
            .collect();
        let answer = Archived { ids, open };
        if dry_run {
            return Ok(Archive::Done(answer));
        }
        if !archived {
            // before the label comes off: placement must find them without a position once they are live again
            let was_archived: Vec<&String> = answer
                .ids
                .iter()
                .filter(|id| graph.nodes.iter().any(|n| &n.id == *id && n.archived()))
                .collect();
            let (_, changes) = self
                .layout
                .update(|layout| {
                    LayoutChange::positions(
                        was_archived
                            .iter()
                            .filter(|id| layout.positions.contains_key(id.as_str()))
                            .map(|id| ((*id).clone(), None))
                            .collect(),
                    )
                })
                .await?;
            if !changes.is_empty() {
                self.layout_changed(&changes, false);
            }
        }
        let tracker = self.tracker.clone();
        let ids = answer.ids.clone();
        match tokio::task::spawn_blocking(move || tracker.set_archived(&ids, archived, by_user))
            .await
            .context("writing to the tracker")?
        {
            Ok(()) => Ok(Archive::Done(answer)),
            Err(e) => Ok(Archive::Refused(e)),
        }
    }
}

#[derive(Deserialize)]
struct CameraQuery {
    view: Option<String>,
}

/// The `view` parameter: `everything`, `repo:<owner>/<name>` or `idea:<id>`; a name, not a path, so only its length
/// is limited
fn view_name(q: CameraQuery) -> Option<String> {
    q.view.filter(|v| !v.is_empty() && v.len() <= 512)
}

async fn get_camera<T>(
    State(s): State<Arc<AppState<T>>>,
    Query(q): Query<CameraQuery>,
) -> Result<Response, ApiError> {
    let Some(view) = view_name(q) else {
        return Ok((StatusCode::BAD_REQUEST, "view is required\n").into_response());
    };
    Ok(match s.layout.camera(&view).await? {
        Some(camera) => Json(camera).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    })
}

async fn put_camera<T>(
    State(s): State<Arc<AppState<T>>>,
    Query(q): Query<CameraQuery>,
    Json(camera): Json<Camera>,
) -> Result<Response, ApiError> {
    let Some(view) = view_name(q) else {
        return Ok((StatusCode::BAD_REQUEST, "view is required\n").into_response());
    };
    if !camera.is_valid() {
        return Ok((
            StatusCode::BAD_REQUEST,
            "x, y and zoom must be finite, zoom above 0\n",
        )
            .into_response());
    }
    s.layout.store_camera(&view, camera).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// The view's files for GET; anything else that no route took is 404, as the contract has it for the dev endpoints
async fn view<T>(State(s): State<Arc<AppState<T>>>, method: Method, uri: Uri) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return StatusCode::NOT_FOUND.into_response();
    }
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    let (mime, data) = match &s.dist {
        None => match View::get(path) {
            Some(file) => (file.metadata.mimetype().to_string(), file.data.into_owned()),
            None => return StatusCode::NOT_FOUND.into_response(),
        },
        Some(dist) => {
            let Some(file) = dev::file_under(dist, path) else {
                return StatusCode::NOT_FOUND.into_response();
            };
            match tokio::fs::read(&file).await {
                Ok(data) => (
                    mime_guess::from_path(&file)
                        .first_or_octet_stream()
                        .to_string(),
                    data,
                ),
                Err(_) => return StatusCode::NOT_FOUND.into_response(),
            }
        }
    };
    (
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, "no-cache".to_string()),
        ],
        data,
    )
        .into_response()
}
