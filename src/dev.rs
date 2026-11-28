//! Dev mode of docs/contracts.md, section 2: the view served from `<web-dir>/dist` on disk, rebuilt on every change
//! to `<web-dir>/src` or `<web-dir>/static`, and a reload sent to the open views after each rebuild.
use std::os::fd::AsFd;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result, bail};

/// How dev mode builds and watches the view
#[derive(Debug, Clone)]
pub struct Dev {
    /// The view's sources: `src/` and `static/` are watched, `dist/` is served
    pub web_dir: PathBuf,
    /// The build, run in `web_dir`: by default `npm run build`, which runs esbuild
    pub build: Vec<String>,
    /// How often the sources are looked at
    pub poll: Duration,
    /// The issue the marker tool's notes are filed under; without it notes can't be filed
    pub feedback_parent: Option<String>,
}

impl Dev {
    pub fn new(web_dir: PathBuf) -> Self {
        Self {
            web_dir,
            build: ["npm", "run", "--silent", "build"].map(String::from).into(),
            poll: Duration::from_millis(200),
            feedback_parent: None,
        }
    }

    pub fn dist(&self) -> PathBuf {
        self.web_dir.join("dist")
    }

    /// Runs the build once. Its output goes to stderr: stdout carries only the `listening` line.
    pub fn build(&self) -> Result<()> {
        let (prog, args) = self.build.split_first().context("empty build command")?;
        let stderr = std::io::stderr().as_fd().try_clone_to_owned()?;
        let status = Command::new(prog)
            .args(args)
            .current_dir(&self.web_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::from(stderr))
            .status()
            .with_context(|| {
                format!(
                    "running {} in {}",
                    self.build.join(" "),
                    self.web_dir.display()
                )
            })?;
        if !status.success() {
            bail!("{} failed: {status}", self.build.join(" "));
        }
        Ok(())
    }

    /// Builds once now, then watches the sources on a thread of its own and calls `rebuilt` after every rebuild that
    /// succeeded. A failed rebuild is reported on stderr and sends nothing, so the open view stays as it was. The
    /// thread ends when `rebuilt` returns false.
    pub fn watch(&self, mut rebuilt: impl FnMut() -> bool + Send + 'static) -> Result<()> {
        let dev = self.clone();
        let sources = [dev.web_dir.join("src"), dev.web_dir.join("static")];
        for s in &sources {
            if !s.is_dir() {
                bail!(
                    "{} is not a directory: --dev wants the view's web/ directory",
                    s.display()
                );
            }
        }
        dev.build().context("building the view")?;
        let mut last = fingerprint(&sources);
        std::thread::Builder::new()
            .name("beads-graph-dev".into())
            .spawn(move || {
                loop {
                    std::thread::sleep(dev.poll);
                    let now = fingerprint(&sources);
                    if now == last {
                        continue;
                    }
                    // an editor's save can be several writes: let them land before building
                    std::thread::sleep(Duration::from_millis(30));
                    last = fingerprint(&sources);
                    match dev.build() {
                        Ok(()) => {
                            eprintln!("beads-graph: view rebuilt");
                            if !rebuilt() {
                                return;
                            }
                        }
                        Err(e) => eprintln!("beads-graph: {e:#}"),
                    }
                }
            })?;
        Ok(())
    }
}

/// Every file under the directories with its modification time and size, sorted: any edit, addition, removal or
/// rename changes it
fn fingerprint(dirs: &[PathBuf]) -> Vec<(PathBuf, Option<SystemTime>, u64)> {
    let mut out = Vec::new();
    for d in dirs {
        walk(d, &mut out);
    }
    out.sort();
    out
}

fn walk(dir: &Path, out: &mut Vec<(PathBuf, Option<SystemTime>, u64)>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for e in entries.flatten() {
        let Ok(meta) = e.metadata() else { continue };
        if meta.is_dir() {
            walk(&e.path(), out);
        } else {
            out.push((e.path(), meta.modified().ok(), meta.len()));
        }
    }
}

/// A request path as a file under `root`, or none when it would leave it
pub fn file_under(root: &Path, path: &str) -> Option<PathBuf> {
    let mut file = root.to_path_buf();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => return None,
            p if p.contains('\\') || p.contains('\0') => return None,
            p => file.push(p),
        }
    }
    Some(file)
}
