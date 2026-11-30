//! beads-graph serves an interactive view of an issue graph, or dumps the graph the tracker adapter reads.
use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;

use beads_graph::br::{BrTracker, Options};
use beads_graph::dev::Dev;
use beads_graph::serve::{self, LayoutStore};
use beads_graph::tracker::Tracker;
use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(name = "beads-graph", version, about)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Print the graph as JSON
    Dump {
        /// br database (default: br's own discovery)
        #[arg(long)]
        db: Option<PathBuf>,
        /// Only the part of the graph that belongs to this repository
        #[arg(long, value_name = "OWNER/NAME")]
        repo: Option<String>,
    },
    /// Serve the view and its API on 127.0.0.1; prints `listening <url>` as the first line on stdout
    Serve {
        /// br database (default: br's own discovery)
        #[arg(long)]
        db: Option<PathBuf>,
        /// Port to listen on (default: a free one)
        #[arg(long, default_value_t = 0)]
        port: u16,
        /// Dev mode: serve the view from WEB_DIR/dist, rebuild it (npm run build) on every change to WEB_DIR/src or
        /// WEB_DIR/static, and tell the open views to reload
        #[arg(long, value_name = "WEB_DIR")]
        dev: Option<PathBuf>,
        /// Dev mode: the issue the marker tool files its notes under
        #[arg(long, value_name = "ID", requires = "dev")]
        feedback_parent: Option<String>,
    },
}

fn main() -> ExitCode {
    match run(Cli::parse()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("beads-graph: {err:#}");
            ExitCode::FAILURE
        }
    }
}

fn run(cli: Cli) -> anyhow::Result<()> {
    match cli.command {
        Command::Dump { db, repo } => {
            let tracker = BrTracker::open(Options {
                db,
                ..Options::default()
            })?;
            let mut graph = tracker.graph()?;
            if let Some(repo) = repo {
                graph = graph.for_repo(&repo);
            }
            let mut out = std::io::stdout().lock();
            serde_json::to_writer_pretty(&mut out, &graph)?;
            writeln!(out)?;
            Ok(())
        }
        Command::Serve {
            db,
            port,
            dev,
            feedback_parent,
        } => {
            let tracker = BrTracker::open(Options {
                db,
                // The writes the user makes by hand in the view carry the user (aim-fal.75)
                user_actor: std::env::var("USER").ok(),
                ..Options::default()
            })?;
            let layout = LayoutStore::for_workspace(tracker.beads_dir())?;
            tokio::runtime::Runtime::new()?.block_on(serve::serve(
                tracker,
                layout,
                dev.map(|web_dir| Dev {
                    feedback_parent,
                    ..Dev::new(web_dir)
                }),
                port,
            ))
        }
    }
}
