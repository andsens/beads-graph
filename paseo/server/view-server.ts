import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

/** How long the core may take to print its `listening` line. */
const START_TIMEOUT_MS = 20_000;
/** How much of the core's stderr an error message carries. */
const STDERR_TAIL = 2_000;

export interface ServeConfig {
  /** The beads-graph binary: a path, or a name on PATH; empty for the default. */
  binary: string;
  /** `--db`; empty lets the core find the workspace the way br does. */
  db: string;
}

export type Spawn = (
  command: string,
  args: string[],
) => ChildProcessWithoutNullStreams;
export type Terminate = (child: ChildProcessWithoutNullStreams) => Promise<void>;

/** The arguments of `beads-graph serve` for a configuration. */
export function serveArgs(config: ServeConfig): string[] {
  const db = config.db.trim();
  return ["serve", ...(db ? ["--db", db] : [])];
}

/** The URL of a `listening <url>` line (contract section 2), else null. */
export function listeningUrl(line: string): string | null {
  const match = /^listening (https?:\/\/\S+)\s*$/.exec(line);
  return match ? match[1]! : null;
}

interface Running {
  key: string;
  child: ChildProcessWithoutNullStreams;
  url: Promise<string>;
}

/**
 * One `beads-graph serve` process, started on first use and shared by every view. A change of
 * binary or database restarts it; an exit clears it, so the next use starts a new one. The core
 * doesn't exit with its parent: `stop` ends it.
 */
export class ViewServer {
  private running: Running | null = null;

  constructor(
    private readonly spawn: Spawn,
    private readonly terminate: Terminate,
    private readonly log: (message: string) => void = () => {},
    private readonly timeoutMs = START_TIMEOUT_MS,
    private readonly defaultBinary = "beads-graph",
  ) {}

  async url(config: ServeConfig): Promise<string> {
    const key = JSON.stringify([config.binary.trim() || this.defaultBinary, config.db.trim()]);
    if (this.running && this.running.key !== key) await this.stop();
    if (!this.running) this.running = this.start(key, config);
    return this.running.url;
  }

  async stop(): Promise<void> {
    const running = this.running;
    this.running = null;
    if (running && running.child.exitCode === null && running.child.signalCode === null) {
      await this.terminate(running.child);
    }
  }

  private start(key: string, config: ServeConfig): Running {
    const binary = config.binary.trim() || this.defaultBinary;
    const args = serveArgs(config);
    const child = this.spawn(binary, args);
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });
    const failure = (what: string) => {
      const detail = stderr.trim();
      return new Error(`${binary} ${args.join(" ")}: ${what}${detail ? `: ${detail}` : ""}`);
    };

    const running: Running = {
      key,
      child,
      url: new Promise<string>((resolve, reject) => {
        const lines = createInterface({ input: child.stdout });
        const timer = setTimeout(() => {
          reject(failure(`no "listening" line within ${this.timeoutMs} ms`));
          void this.terminate(child);
        }, this.timeoutMs);
        lines.once("line", (line) => {
          clearTimeout(timer);
          const url = listeningUrl(line);
          if (url) {
            this.log(`serving ${url}`);
            resolve(url);
          } else {
            reject(failure(`unexpected first line ${JSON.stringify(line)}`));
            void this.terminate(child);
          }
        });
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(failure(error.message));
        });
        child.once("close", (code, signal) => {
          clearTimeout(timer);
          reject(failure(`exited (${signal ?? code}) before it was listening`));
        });
      }),
    };
    running.url.catch(() => {});
    child.once("close", (code, signal) => {
      this.log(`beads-graph serve exited (${signal ?? code})${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
      if (this.running === running) this.running = null;
    });
    return running;
  }
}
