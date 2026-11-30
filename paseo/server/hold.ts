import { parseScope } from "./placer";

/**
 * New issues inside the scope of a running rearrangement wait for it (aim-fal.72, Anders,
 * 2026-11-30): the rearranging placer places them, so automatic placement starts no placer for
 * them. New issues outside every such scope are placed as before. When the rearrangement ends,
 * what is still unplaced in its scope gets the normal placement.
 */

/** A node of `GET api/graph`, the fields scope membership needs. */
export interface GraphNode {
  id: string;
  parent?: string;
  labels?: string[];
}

/**
 * The IDs a scope covers, as the reorder's selector reads them (contract sections 2 and 6):
 * `everything` every node; `idea:<id>` the issue and its descendants through `parent`;
 * `repo:<owner>/<name>` the nodes labelled `repo:<owner>--<name>` and their descendants without a
 * `repo:` label of their own. Null for a scope name that isn't one.
 */
export function scopeMembers(scope: string, nodes: GraphNode[]): Set<string> | null {
  const parsed = parseScope(scope);
  if (!parsed) return null;
  if (parsed.kind === "everything") return new Set(nodes.map((n) => n.id));
  const children = new Map<string, GraphNode[]>();
  for (const n of nodes) {
    if (!n.parent) continue;
    const list = children.get(n.parent) ?? [];
    list.push(n);
    children.set(n.parent, list);
  }
  const hasRepo = (n: GraphNode) => (n.labels ?? []).some((l) => l.startsWith("repo:"));
  const members = new Set<string>();
  const descend = (id: string, stopAtRepo: boolean) => {
    if (members.has(id)) return;
    members.add(id);
    for (const child of children.get(id) ?? []) if (!(stopAtRepo && hasRepo(child))) descend(child.id, stopAtRepo);
  };
  if (parsed.kind === "idea") {
    if (nodes.some((n) => n.id === parsed.id)) descend(parsed.id, false);
    return members;
  }
  const label = `repo:${parsed.repo.replace("/", "--")}`;
  for (const n of nodes) if ((n.labels ?? []).includes(label)) descend(n.id, true);
  return members;
}

export interface HoldDeps {
  /** The scopes whose rearrangement still runs. */
  runningScopes(): Promise<string[]>;
  /** The nodes of the graph (`GET api/graph`). */
  graph(): Promise<GraphNode[]>;
  /** The unplaced nodes right now (`GET api/placement`). */
  unplaced(): Promise<string[]>;
  /** The normal placement: starts a placement placer for the IDs. */
  place(ids: string[]): Promise<void>;
  log?(message: string): void;
}

/**
 * Sits between the core's announcements and the placement placer. `announce` places what lies
 * outside every running rearrangement and holds the rest; a held scope is checked every
 * `pollMs`, and once its rearrangement no longer runs, what is unplaced in it goes through
 * `announce` again (so a rearrangement of another scope that still runs keeps holding its part).
 */
export class ReorderHold {
  private readonly watching = new Map<string, ReturnType<typeof setInterval>>();

  constructor(
    private readonly deps: HoldDeps,
    private readonly pollMs = 15_000,
  ) {}

  /** The scopes held right now. */
  get held(): string[] {
    return [...this.watching.keys()];
  }

  async announce(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const scopes = await this.deps.runningScopes();
    if (!scopes.length) return this.deps.place(ids);
    let nodes: GraphNode[];
    try {
      nodes = await this.deps.graph();
    } catch (error) {
      // Without the graph nothing tells which scope a node is in: place as before.
      this.deps.log?.(`reading the graph for running rearrangements: ${error instanceof Error ? error.message : String(error)}`);
      return this.deps.place(ids);
    }
    const free = new Set(ids);
    for (const scope of scopes) {
      const members = scopeMembers(scope, nodes);
      if (!members) continue;
      const held = ids.filter((id) => free.has(id) && members.has(id));
      if (!held.length) continue;
      for (const id of held) free.delete(id);
      this.deps.log?.(`${held.length} unplaced nodes wait for the rearrangement of ${scope}`);
      this.watch(scope);
    }
    if (free.size) await this.deps.place([...free]);
  }

  /** Stops every watch. */
  stop(): void {
    for (const timer of this.watching.values()) clearInterval(timer);
    this.watching.clear();
  }

  private watch(scope: string): void {
    if (this.watching.has(scope)) return;
    const timer = setInterval(() => void this.check(scope), this.pollMs);
    this.watching.set(scope, timer);
  }

  /** Once the rearrangement of `scope` ended: the normal placement for what it left unplaced. */
  async check(scope: string): Promise<void> {
    if ((await this.deps.runningScopes()).includes(scope)) return;
    const timer = this.watching.get(scope);
    if (timer) clearInterval(timer);
    this.watching.delete(scope);
    try {
      const [unplaced, nodes] = await Promise.all([this.deps.unplaced(), this.deps.graph()]);
      const members = scopeMembers(scope, nodes) ?? new Set<string>();
      const left = unplaced.filter((id) => members.has(id));
      if (left.length) {
        this.deps.log?.(`the rearrangement of ${scope} ended with ${left.length} unplaced nodes: placing them`);
        await this.announce(left);
      }
    } catch (error) {
      // The core announces what stays unplaced again within 15 minutes.
      this.deps.log?.(`after the rearrangement of ${scope}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
