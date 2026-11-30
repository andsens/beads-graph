/**
 * Scope locks (aim-fal.73, docs/contracts.md sections 2 and 4): the core holds a lock per placer job, and refuses
 * writes outside it and jobs whose scopes overlap. The bridge takes the lock before it starts the placer, under a
 * placeholder holder, and hands it to the agent as soon as the agent has an ID; it renews the lock while the agent
 * still works and releases it when the job ends. Automatic placement waits for a free scope instead of racing a
 * rearrangement (this replaces the bridge's in-memory hold of aim-fal.72).
 */

/** What a lock is for, as the core takes it. */
export type LockJob = "rearrange" | "placement" | "icons" | "manual";

export interface LockRequest {
  holder: string;
  /** Who holds it, as the view says it: the agent's title. */
  name?: string;
  job: LockJob;
  /** `everything`, `idea:<id>`, `repo:<owner>/<name>`, or `nodes` with `ids`. */
  scope: string;
  ids?: string[];
}

/** A lock as `GET /api/locks`, `event: locks` and `POST /api/locks` give it. */
export interface CoreLock {
  id: string;
  holder: string;
  name?: string;
  job: LockJob;
  scope: string;
  ids?: string[];
  age: number;
  expires: number;
  box?: { x0: number; y0: number; x1: number; y1: number };
}

/**
 * The core refused a lock: its scope shares nodes with the locks of others. `message` says who holds what since when;
 * `ids` are, for a set of nodes, those in the way, so the caller can take the rest.
 */
export class LockBusy extends Error {
  constructor(
    message: string,
    readonly ids: string[],
  ) {
    super(message);
    this.name = "LockBusy";
  }
}

/** The core's lock API. `base` answers the core's address, or throws while there is none. */
export class CoreLocks {
  constructor(
    private readonly base: () => string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private url(path: string): URL {
    return new URL(path, this.base());
  }

  /** Takes a lock; throws LockBusy when the core refuses it for an overlap, an Error for anything else. */
  async take(req: LockRequest): Promise<CoreLock> {
    const res = await this.fetchImpl(this.url("api/locks"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (res.status === 201) return (await res.json()) as CoreLock;
    const body = (await res.json().catch(() => ({}))) as { error?: string; ids?: unknown };
    if (res.status === 409) {
      const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : [];
      throw new LockBusy(body.error ?? "the scope is locked", ids);
    }
    throw new Error(`POST api/locks: ${res.status}${body.error ? ` ${body.error}` : ""}`);
  }

  /** Renews a lock, and with `holder` hands it to that agent. False when the core no longer has it. */
  async update(id: string, holder?: string): Promise<boolean> {
    const res = await this.fetchImpl(this.url(`api/locks/${encodeURIComponent(id)}`), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(holder ? { holder } : {}),
    });
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`PATCH api/locks/${id}: ${res.status}`);
    return true;
  }

  /** Releases a lock; one the core no longer has is fine. */
  async release(id: string): Promise<void> {
    const res = await this.fetchImpl(this.url(`api/locks/${encodeURIComponent(id)}`), { method: "DELETE" });
    if (!res.ok && res.status !== 404) throw new Error(`DELETE api/locks/${id}: ${res.status}`);
  }
}

export interface QueueDeps {
  /** Starts a placement placer for the IDs: `started`, or `skipped` while the last placement placer still runs. Throws
   *  LockBusy when the core refuses the lock. */
  dispatch(ids: string[]): Promise<"started" | "skipped">;
  /** The unplaced nodes right now (`GET /api/placement`). */
  unplaced(): Promise<string[]>;
  log?(message: string): void;
}

/**
 * Automatic placement over locks: the nodes the core announces get a placer, unless their scope is locked (a
 * rearrangement of it runs, and its placer places them) or the last placement placer still runs; then they wait.
 * `retry` (on every change of the core's locks, and now and then) starts the normal placement for the waiting nodes
 * that are still unplaced.
 */
export class PlacementQueue {
  private readonly waiting = new Set<string>();
  private busy: Promise<void> | null = null;

  constructor(private readonly deps: QueueDeps) {}

  /** The nodes waiting, in the order they came. */
  get held(): string[] {
    return [...this.waiting];
  }

  async announce(ids: string[]): Promise<void> {
    let todo = [...new Set(ids)];
    // A refusal names the nodes in the way: the rest get a placer of their own, once.
    for (let tries = 0; tries < 2 && todo.length; tries++) {
      try {
        const r = await this.deps.dispatch(todo);
        if (r === "started") for (const id of todo) this.waiting.delete(id);
        else {
          for (const id of todo) this.waiting.add(id);
          this.deps.log?.(`${todo.length} unplaced nodes wait for the placer that runs`);
        }
        return;
      } catch (error) {
        if (!(error instanceof LockBusy)) throw error;
        const blocked = error.ids.length ? error.ids : todo;
        for (const id of blocked) this.waiting.add(id);
        this.deps.log?.(`${blocked.length} unplaced nodes wait for a locked scope: ${error.message}`);
        todo = todo.filter((id) => !blocked.includes(id));
      }
    }
  }

  /** A lock changed: the waiting nodes still unplaced get the normal placement; the others no longer wait. One retry
   *  at a time; one asked for while another runs follows it. */
  retry(): Promise<void> {
    if (!this.waiting.size) return Promise.resolve();
    const run = async () => {
      let unplaced: Set<string>;
      try {
        unplaced = new Set(await this.deps.unplaced());
      } catch (error) {
        this.deps.log?.(`listing unplaced nodes: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      const seen = [...this.waiting];
      for (const id of seen) this.waiting.delete(id);
      const ids = seen.filter((id) => unplaced.has(id));
      if (ids.length) await this.announce(ids);
    };
    const tracked: Promise<void> = (this.busy ?? Promise.resolve()).then(run, run).finally(() => {
      if (this.busy === tracked) this.busy = null;
    });
    this.busy = tracked;
    return tracked;
  }
}
