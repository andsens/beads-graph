//! [`Tracker`] on br (beads_rust) as a library: reads and writes go through br's own storage layer, its locks and
//! schema, and every write flushes to the JSONL afterwards the way the br CLI does.
//!
//! A connection is opened per call and dropped with it, as br's MCP server does: br's storage is neither `Send` nor
//! meant to hold its write lock across calls. Each call runs on a thread of its own with a large stack: br's engine
//! overflows the 2 MiB of a spawned thread (a test or a server's worker) in a debug build.
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::mpsc::{self, Receiver, TrySendError};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result, anyhow, bail};
use beads_rust::cli::CreateArgs;
use beads_rust::cli::OutputFormat;
use beads_rust::cli::commands::close::{self, CloseArgs};
use beads_rust::cli::commands::create::{CreateConfig, create_issue_impl};
use beads_rust::close_policy::PolicyDocument;
use beads_rust::config::{self, CliOverrides, OpenStorageResult};
use beads_rust::model::{DependencyType, Status};
use beads_rust::output::OutputContext;
use beads_rust::storage::{
    EventAttribution, IssueUpdate, ListFilters, ReadyFilters, ReadySortPolicy, SqliteStorage,
};

use crate::tracker::{
    ARCHIVED, Comment, Edge, Graph, NewIssue, Node, Suggest, OPEN_DECISION, StatusOptions,
    Tracker,
};

/// How to find br's database and who writes.
#[derive(Debug, Clone)]
pub struct Options {
    /// br's `--db`. Without it br's own discovery applies: `BEADS_DIR`, `BEADS_DB`, then `.beads/` upwards from the
    /// working directory, following redirects.
    pub db: Option<PathBuf>,
    /// br's `--actor`. Without it br resolves the actor from its config and environment.
    pub actor: Option<String>,
    /// The actor of the writes the user makes by hand in the view: title, status, close, reopen, comments and
    /// decision answers (aim-fal.75).
    /// Without it those carry the actor above too.
    pub user_actor: Option<String>,
    /// How often [`Tracker::changes`] looks at the JSONL
    pub poll: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            db: None,
            actor: None,
            user_actor: None,
            poll: Duration::from_secs(1),
        }
    }
}

/// The br workspace found at [`BrTracker::open`].
#[derive(Debug, Clone)]
pub struct BrTracker {
    beads_dir: PathBuf,
    cli: CliOverrides,
    user_actor: Option<String>,
    poll: Duration,
}

impl BrTracker {
    /// Finds the workspace the way br does; fails when there is none.
    pub fn open(opts: Options) -> Result<Self> {
        let mut cli = CliOverrides::default();
        cli.db = opts.db;
        cli.actor = opts.actor;
        let beads_dir =
            config::discover_beads_dir_with_cli(&cli).context("finding br's workspace")?;
        Ok(Self {
            beads_dir,
            cli,
            user_actor: opts.user_actor.filter(|a| !a.trim().is_empty()),
            poll: opts.poll,
        })
    }

    /// The `.beads` directory in use
    pub fn beads_dir(&self) -> &Path {
        &self.beads_dir
    }

    fn storage(&self) -> Result<OpenStorageResult> {
        config::open_storage_with_cli(&self.beads_dir, &self.cli).context("opening br's database")
    }

    /// Brings the database up to date with a JSONL that changed under it (a git pull), as the br CLI does before
    /// every command that reads.
    fn auto_import(&self, res: &mut OpenStorageResult) -> Result<()> {
        let layer = res.load_config(&self.cli)?;
        let no_auto_import = config::no_auto_import_from_layer(&layer).unwrap_or(false);
        if res.no_db || no_auto_import {
            return Ok(());
        }
        let prefix = res
            .storage
            .get_config("issue_prefix")?
            .map(|p| beads_rust::util::id::normalize_configured_prefix(&p))
            .transpose()?;
        let paths = res.paths.clone();
        let allow_external = config::implicit_external_jsonl_allowed(
            &paths.beads_dir,
            &paths.db_path,
            &paths.jsonl_path,
        );
        beads_rust::sync::auto_import_if_stale(
            &mut res.storage,
            &paths.beads_dir,
            &paths.jsonl_path,
            prefix.as_deref(),
            paths.metadata.deletions_retention_days,
            allow_external,
            false,
            false,
        )
        .context("importing the JSONL")?;
        Ok(())
    }

    /// Opens for a write: storage brought up to date, the actor resolved and the workflow policy set.
    fn open_for_write(&self) -> Result<(OpenStorageResult, String, PolicyDocument)> {
        let mut res = self.storage()?;
        self.auto_import(&mut res)?;
        let layer = res.load_config(&self.cli)?;
        let actor = config::resolve_actor(&layer);
        let policy = beads_rust::close_policy::load_for_beads_dir(&self.beads_dir)?;
        res.storage.set_workflow_policy(policy.workflow.clone());
        Ok((res, actor, policy))
    }

    /// Runs one write and flushes the JSONL after it, also when the write failed partway: whatever it committed
    /// must reach the JSONL, or the commit unit never sees it.
    fn mutate<T>(
        &self,
        f: impl FnOnce(&mut OpenStorageResult, &str, &PolicyDocument) -> Result<T>,
    ) -> Result<T> {
        let (mut res, actor, policy) = self.open_for_write()?;
        let out = f(&mut res, &actor, &policy);
        flush(&mut res, out)
    }

    /// [`Self::open_for_write`] for a write the user makes by hand: the user's actor when one is set.
    fn open_for_user_write(&self) -> Result<(OpenStorageResult, String, PolicyDocument)> {
        let (res, actor, policy) = self.open_for_write()?;
        Ok((res, self.user_actor.clone().unwrap_or(actor), policy))
    }

    /// [`Self::mutate`] as the user.
    fn mutate_as_user<T>(
        &self,
        f: impl FnOnce(&mut OpenStorageResult, &str, &PolicyDocument) -> Result<T>,
    ) -> Result<T> {
        let (mut res, actor, policy) = self.open_for_user_write()?;
        let out = f(&mut res, &actor, &policy);
        flush(&mut res, out)
    }
}

fn flush<T>(res: &mut OpenStorageResult, out: Result<T>) -> Result<T> {
    let flushed = res.auto_flush_if_enabled().context("flushing to the JSONL");
    let out = out?;
    flushed?;
    Ok(out)
}

/// Stack for a call into br: br itself runs on the main thread's 8 MiB, which a debug build already exceeds
const STACK: usize = 32 << 20;

fn on_big_stack<T: Send>(f: impl FnOnce() -> Result<T> + Send) -> Result<T> {
    std::thread::scope(|s| {
        std::thread::Builder::new()
            .name("beads-graph-br".into())
            .stack_size(STACK)
            .spawn_scoped(s, f)?
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
    })
}

fn attribution() -> EventAttribution {
    let session = std::env::var("BR_SESSION").ok();
    EventAttribution::new(None, None, None, session.as_deref())
}

fn require_issue(storage: &SqliteStorage, id: &str) -> Result<()> {
    live_issue(storage, id).map(|_| ())
}

fn live_issue(storage: &SqliteStorage, id: &str) -> Result<beads_rust::model::Issue> {
    match storage.get_issue(id)? {
        Some(issue) if issue.status != Status::Tombstone => Ok(issue),
        Some(_) => bail!("issue {id} is deleted"),
        None => bail!("issue {id} not found"),
    }
}

/// br's own limit on a title, in characters
const TITLE_MAX: usize = 500;

/// The statuses a hand change offers when the workflow names none: br's own that aren't terminal and that `br update
/// --status` sets without more (draft and pinned are left to br)
const DEFAULT_TARGETS: [&str; 4] = ["open", "in_progress", "blocked", "deferred"];

impl Tracker for BrTracker {
    /// Every issue br lists with `list --all` (closed and deferred included, templates not), its labels and edges,
    /// and readiness as `br ready` decides it.
    fn graph(&self) -> Result<Graph> {
        on_big_stack(|| {
            let mut res = self.storage()?;
            self.auto_import(&mut res)?;
            let storage = &res.storage;

            let issues = storage.list_issues(&ListFilters {
                include_closed: true,
                include_deferred: true,
                ..ListFilters::default()
            })?;
            let mut labels = storage.get_all_labels()?;
            let mut deps = storage.get_all_dependency_records()?;

            let workflow = beads_rust::close_policy::load_for_beads_dir(&self.beads_dir)?.workflow;
            workflow.validate_ready_status_group()?;
            let filters = ReadyFilters {
                ready_statuses: workflow.ready_status_group(),
                ..ReadyFilters::default()
            };
            let mut ready: Vec<String> = storage
                .get_ready_issues(&filters, ReadySortPolicy::Hybrid)?
                .into_iter()
                .map(|i| i.id)
                .collect();
            if !ready.is_empty() && storage.has_external_dependencies(true)? {
                let layer = res.load_config(&self.cli)?;
                let external_dbs = config::external_project_db_paths(&layer, &self.beads_dir);
                let statuses = storage.resolve_external_dependency_statuses(&external_dbs, true)?;
                let blockers = storage.external_blockers(&statuses)?;
                ready.retain(|id| !blockers.contains_key(id));
            }
            let ready: std::collections::HashSet<String> = ready.into_iter().collect();
            // br's own blocked set, as `br blocked` lists it
            let blocked: std::collections::HashSet<String> = storage
                .get_blocked_issues_for_command_output()?
                .into_iter()
                .map(|(i, _)| i.id)
                .collect();

            let mut g = Graph::default();
            for issue in issues {
                let issue_deps = deps.remove(&issue.id).unwrap_or_default();
                let parent = issue_deps
                    .iter()
                    .find(|d| d.dep_type == DependencyType::ParentChild)
                    .map(|d| d.depends_on_id.clone());
                g.edges.extend(issue_deps.into_iter().map(|d| Edge {
                    from: issue.id.clone(),
                    to: d.depends_on_id,
                    kind: d.dep_type.as_str().to_string(),
                }));
                g.nodes.push(Node {
                    ready: ready.contains(&issue.id),
                    blocked: blocked.contains(&issue.id),
                    labels: labels.remove(&issue.id).unwrap_or_default(),
                    id: issue.id,
                    title: issue.title,
                    kind: issue.issue_type.as_str().to_string(),
                    status: issue.status.as_str().to_string(),
                    priority: issue.priority.0,
                    assignee: issue.assignee.filter(|s| !s.is_empty()),
                    description: issue.description.filter(|s| !s.is_empty()),
                    notes: issue.notes.filter(|s| !s.is_empty()),
                    acceptance: issue.acceptance_criteria.filter(|s| !s.trim().is_empty()),
                    suggest: issue.agent_context.as_deref().and_then(Suggest::from_agent_context),
                    parent,
                });
            }
            Ok(g)
        })
    }

    /// Polls the modification time of br's JSONL, which br rewrites after every write.
    fn changes(&self) -> Result<Receiver<()>> {
        let jsonl = config::load_startup_config_with_paths(&self.beads_dir, self.cli.db.as_ref())?
            .paths
            .jsonl_path;
        let mtime = move || std::fs::metadata(&jsonl).and_then(|m| m.modified()).ok();
        let poll = self.poll;
        let (tx, rx) = mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("beads-graph-changes".into())
            .spawn(move || {
                let mut last: Option<SystemTime> = mtime();
                loop {
                    std::thread::sleep(poll);
                    let now = mtime();
                    if now != last {
                        last = now;
                        if let Err(TrySendError::Disconnected(())) = tx.try_send(()) {
                            return;
                        }
                    }
                }
            })?;
        Ok(rx)
    }

    /// Creates through br's own create logic: its ID scheme, child IDs under a parent, validation and defaults.
    fn create(&self, issue: &NewIssue) -> Result<String> {
        on_big_stack(|| {
            self.mutate(|res, actor, _| {
                let layer = res.load_config(&self.cli)?;
                let cfg = CreateConfig {
                    id_config: config::id_config_from_layer(&layer),
                    default_priority: config::default_priority_from_layer(&layer)?,
                    default_issue_type: config::default_issue_type_from_layer(&layer)?,
                    actor: actor.to_string(),
                    source_repo: source_repo(&res.paths.beads_dir),
                    source_repo_path: beads_rust::sync::path::canonical_source_repo_path(
                        &res.paths.beads_dir,
                    ),
                };
                let args = CreateArgs {
                    title: Some(issue.title.clone()),
                    type_: issue.kind.clone().filter(|s| !s.is_empty()),
                    description: issue.description.clone().filter(|s| !s.is_empty()),
                    parent: issue.parent.clone().filter(|s| !s.is_empty()),
                    labels: issue.labels.clone(),
                    acceptance_criteria: issue.acceptance.clone().filter(|s| !s.is_empty()),
                    ..CreateArgs::default()
                };
                res.storage.set_pending_event_attribution(attribution());
                let created = create_issue_impl(&mut res.storage, &args, &cfg, None)?;
                Ok(created.id)
            })
        })
    }

    /// Same checks as br's MCP update, as the user: no terminal status, no closed issue (that's a reopen), the workflow's statuses only, no starting blocked work.
    fn set_status(&self, id: &str, status: &str) -> Result<()> {
        on_big_stack(|| {
            let status = Status::from_str(status)?;
            if status.is_terminal() {
                bail!("status {status}: close through close, delete through br delete");
            }
            self.mutate_as_user(|res, actor, policy| {
                let storage = &mut res.storage;
                let issue = live_issue(storage, id)?;
                if issue.status == Status::Closed {
                    bail!("{id} is closed: reopen it first");
                }
                policy.workflow.validate_status(status.as_str())?;
                if status == Status::InProgress {
                    let blockers = storage.get_start_blockers(id)?;
                    if !blockers.is_empty() {
                        bail!("{id} is blocked by {}", blockers.join(", "));
                    }
                }
                storage.set_pending_event_attribution(attribution());
                storage.update_issue(
                    id,
                    &IssueUpdate {
                        status: Some(status),
                        ..IssueUpdate::default()
                    },
                    actor,
                )?;
                Ok(())
            })
        })
    }

    /// Closes through br's close command, the only way to its close-policy gates, as the user; it refuses blocked
    /// issues as `br close` does.
    fn close(&self, id: &str, reason: &str) -> Result<()> {
        on_big_stack(|| {
            let (res, actor, _) = self.open_for_user_write()?;
            let args = CloseArgs {
                ids: vec![id.to_string()],
                reason: Some(reason.to_string()).filter(|s| !s.is_empty()),
                ..CloseArgs::default()
            };
            let mut cli = self.cli.clone();
            cli.actor = Some(actor);
            let ctx = OutputContext::from_output_format(OutputFormat::Text, true, true);
            // close hands the connection back after the write, so the flush runs on the connection that wrote
            let mut pre_opened = Some(res);
            let out =
                close::execute_with_args_and_storage(&args, false, &cli, &ctx, &mut pre_opened);
            let mut res = pre_opened.ok_or_else(|| anyhow!("br's close kept the connection"))?;
            flush(&mut res, out.map_err(Into::into))
        })
    }

    /// What `br reopen` writes, as the user: open again, the close and defer fields cleared, the reason as br's
    /// transition comment (`Reopened: <reason>`). br's reopen command opens its own connection and prints, so this
    /// goes through the storage it uses; the workflow's transition rules apply there.
    fn reopen(&self, id: &str, reason: &str) -> Result<()> {
        on_big_stack(|| {
            let reason = reason.trim();
            self.mutate_as_user(|res, actor, _| {
                let storage = &mut res.storage;
                let issue = live_issue(storage, id)?;
                if issue.status != Status::Closed {
                    bail!("{id} is not closed: it is {}", issue.status.as_str());
                }
                storage.set_pending_event_attribution(attribution());
                storage.update_issue(
                    id,
                    &IssueUpdate {
                        status: Some(Status::Open),
                        closed_at: Some(None),
                        close_reason: Some(None),
                        closed_by_session: Some(None),
                        defer_until: Some(None),
                        transition_comment: (!reason.is_empty())
                            .then(|| format!("Reopened: {reason}")),
                        ..IssueUpdate::default()
                    },
                    actor,
                )?;
                Ok(())
            })
        })
    }

    /// `br update --title`, as the user: br's checks (not empty, at most 500 characters), surrounding whitespace
    /// dropped. The filing rule's 40 characters are the view's hint, not a refusal.
    fn set_title(&self, id: &str, title: &str) -> Result<()> {
        on_big_stack(|| {
            let title = title.trim();
            if title.is_empty() {
                bail!("a title can't be empty");
            }
            if title.contains('\0') {
                bail!("a title can't hold a NUL");
            }
            if title.chars().count() > TITLE_MAX {
                bail!("a title can't be longer than {TITLE_MAX} characters");
            }
            self.mutate_as_user(|res, actor, _| {
                let storage = &mut res.storage;
                require_issue(storage, id)?;
                storage.set_pending_event_attribution(attribution());
                storage.update_issue(
                    id,
                    &IssueUpdate {
                        title: Some(title.to_string()),
                        ..IssueUpdate::default()
                    },
                    actor,
                )?;
                Ok(())
            })
        })
    }

    /// The workflow's statuses (br's non-terminal ones when it names none) that its transition rules allow from the
    /// issue's status, without `in_progress` while start blockers are open.
    fn status_options(&self, id: &str) -> Result<StatusOptions> {
        on_big_stack(|| {
            let mut res = self.storage()?;
            self.auto_import(&mut res)?;
            let storage = &res.storage;
            let issue = live_issue(storage, id)?;
            let workflow = beads_rust::close_policy::load_for_beads_dir(&self.beads_dir)?.workflow;
            let from = issue.status.as_str().to_string();
            let kind = issue.issue_type.as_str().to_string();
            let can = |to: &str| {
                workflow.validate_status(to).is_ok()
                    && workflow
                        .validate_transition(Some(&from), to, Some(&kind))
                        .is_ok()
            };
            if issue.status == Status::Closed {
                return Ok(StatusOptions {
                    status: from.clone(),
                    reopen: can("open"),
                    ..StatusOptions::default()
                });
            }
            let candidates: Vec<String> = if workflow.is_enforced() {
                workflow.statuses.iter().map(|s| s.to_lowercase()).collect()
            } else {
                DEFAULT_TARGETS.iter().map(|s| s.to_string()).collect()
            };
            let blockers = storage.get_start_blockers(id)?;
            let mut targets = Vec::new();
            for to in candidates {
                let terminal = Status::from_str(&to).is_ok_and(|s| s.is_terminal());
                if terminal || to == from || targets.contains(&to) || !can(&to) {
                    continue;
                }
                if to == Status::InProgress.as_str() && !blockers.is_empty() {
                    continue;
                }
                targets.push(to);
            }
            Ok(StatusOptions {
                close: can(Status::Closed.as_str()),
                status: from,
                targets,
                reopen: false,
                blockers,
            })
        })
    }

    /// Same checks as br's MCP dependency tool: both ends exist, no cycle through blocking edges.
    fn add_edge(&self, from: &str, to: &str, kind: Option<&str>) -> Result<()> {
        on_big_stack(|| {
            let kind =
                DependencyType::from_str(kind.filter(|k| !k.is_empty()).unwrap_or("blocks"))?;
            self.mutate(|res, actor, _| {
                let storage = &mut res.storage;
                require_issue(storage, from)?;
                if !to.starts_with("external:") {
                    require_issue(storage, to)?;
                }
                if kind.is_blocking() && !to.starts_with("external:") {
                    let cycle = if kind == DependencyType::ParentChild {
                        storage.would_create_parent_child_cycle(from, to, true)?
                    } else {
                        storage.would_create_cycle(from, to, true)?
                    };
                    if cycle {
                        bail!("{from} → {to} would create a cycle");
                    }
                }
                storage.set_pending_event_attribution(attribution());
                storage.add_dependency(from, to, kind.as_str(), actor)?;
                Ok(())
            })
        })
    }

    /// br's comments on the issue, oldest first, as `br comments` lists them.
    fn comments(&self, id: &str) -> Result<Vec<Comment>> {
        on_big_stack(|| {
            let mut res = self.storage()?;
            self.auto_import(&mut res)?;
            require_issue(&res.storage, id)?;
            let mut list = res.storage.get_comments(id)?;
            list.sort_by(|a, b| a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id)));
            Ok(list
                .into_iter()
                .map(|c| Comment::from_tracker(c.author, c.body, c.created_at.to_rfc3339()))
                .collect())
        })
    }

    /// Through br's storage like br's MCP comment tool: the user's actor as author, and br refuses a deleted issue.
    fn add_comment(&self, id: &str, text: &str, steering: bool) -> Result<Comment> {
        on_big_stack(|| {
            let text = text.trim();
            if text.is_empty() {
                bail!("a comment needs text");
            }
            self.mutate_as_user(|res, actor, _| {
                let storage = &mut res.storage;
                require_issue(storage, id)?;
                storage.set_pending_event_attribution(attribution());
                let c = storage.add_comment(id, actor, &Comment::tracker_text(text, steering))?;
                Ok(Comment::from_tracker(
                    c.author,
                    c.body,
                    c.created_at.to_rfc3339(),
                ))
            })
        })
    }

    /// The comment first, then the label: when the label can't come off, the answer is still on the issue and
    /// the error says so; the other way round a lost comment would leave a decision that looks answered.
    fn answer_decision(&self, id: &str, text: &str) -> Result<Comment> {
        on_big_stack(|| {
            let text = text.trim();
            if text.is_empty() {
                bail!("an answer needs text");
            }
            // The user's actor says who answered (aim-fal.75); it replaced the "User: " prefix of aim-fal.53.
            self.mutate_as_user(|res, actor, _| {
                let storage = &mut res.storage;
                require_issue(storage, id)?;
                let issue = storage
                    .get_issue(id)?
                    .ok_or_else(|| anyhow!("issue {id} not found"))?;
                if issue.issue_type.as_str() != "decision" {
                    bail!("{id} is a {}, not a decision", issue.issue_type.as_str());
                }
                if !storage.get_labels(id)?.iter().any(|l| l == OPEN_DECISION) {
                    bail!("{id} is not an open decision (no {OPEN_DECISION} label)");
                }
                storage.set_pending_event_attribution(attribution());
                let c = storage.add_comment(id, actor, text)?;
                storage.set_pending_event_attribution(attribution());
                storage
                    .remove_label(id, OPEN_DECISION, actor)
                    .with_context(|| format!("the answer is on {id}, but the {OPEN_DECISION} label stayed"))?;
                Ok(Comment::from_tracker(c.author, c.body, c.created_at.to_rfc3339()))
            })
        })
    }

    /// br's label writes, in one connection and one flush; a deleted or unknown issue refuses them all before any is
    /// written.
    fn set_archived(&self, ids: &[String], archived: bool, by_user: bool) -> Result<()> {
        on_big_stack(|| {
            let write = |res: &mut OpenStorageResult, actor: &str, _: &PolicyDocument| -> Result<()> {
                let storage = &mut res.storage;
                for id in ids {
                    require_issue(storage, id)?;
                }
                for id in ids {
                    let has = storage.get_labels(id)?.iter().any(|l| l == ARCHIVED);
                    if has == archived {
                        continue;
                    }
                    storage.set_pending_event_attribution(attribution());
                    if archived {
                        storage.add_label(id, ARCHIVED, actor)?;
                    } else {
                        storage.remove_label(id, ARCHIVED, actor)?;
                    }
                }
                Ok(())
            };
            if by_user {
                self.mutate_as_user(write)
            } else {
                self.mutate(write)
            }
        })
    }
}

/// br's `source_repo` for new issues: the name of the directory that holds `.beads` (br's own helper is
/// crate-private).
fn source_repo(beads_dir: &Path) -> Option<String> {
    let parent = match beads_dir.parent() {
        Some(p) if p.as_os_str().is_empty() => Path::new("."),
        Some(p) => p,
        None => return None,
    };
    let canonical = parent
        .canonicalize()
        .unwrap_or_else(|_| parent.to_path_buf());
    let name = canonical.file_name()?.to_string_lossy().into_owned();
    (!name.is_empty() && name != "." && name != "/").then_some(name)
}
