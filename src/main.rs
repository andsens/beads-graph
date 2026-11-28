//! beads-graph serves an interactive view of an issue graph. For now it only dumps the graph the tracker adapter reads.
use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;

use beads_graph::br::{BrTracker, Options};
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
    }
}
