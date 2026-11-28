import type { PluginClientContext } from "@getpaseo/plugin/client";

/** The daemon's maximum page size for lists. */
const PAGE_LIMIT = 200;

/**
 * One header button per workspace, kept in step with the workspace list: `add` registers a
 * workspace's button and returns its remover.
 */
export class PerWorkspace {
  private readonly removers = new Map<string, () => void>();

  constructor(private readonly add: (workspaceId: string) => () => void) {}

  replace(ids: Iterable<string>): void {
    const next = new Set(ids);
    for (const [id, remove] of this.removers) {
      if (!next.has(id)) {
        remove();
        this.removers.delete(id);
      }
    }
    for (const id of next) this.upsert(id);
  }

  upsert(id: string): void {
    if (!this.removers.has(id)) this.removers.set(id, this.add(id));
  }

  remove(id: string): void {
    this.removers.get(id)?.();
    this.removers.delete(id);
  }

  clear(): void {
    this.replace([]);
  }
}

type Paseo = PluginClientContext["paseo"];
type ListResult = Awaited<ReturnType<Paseo["workspaces"]["list"]>>;

async function allIds(paseo: Paseo, first: ListResult): Promise<string[]> {
  const ids = first.entries.map((workspace) => workspace.id);
  let page = first.pageInfo;
  while (page.hasMore && page.nextCursor) {
    const next = await paseo.workspaces.list({ page: { limit: PAGE_LIMIT, cursor: page.nextCursor } });
    ids.push(...next.entries.map((workspace) => workspace.id));
    page = next.pageInfo;
  }
  return ids;
}

/**
 * Follows the host's workspaces into `buttons`: the whole list on start and after each reconnect,
 * single upserts and removals in between. Returns the stop function.
 */
export function followWorkspaces(
  paseo: Paseo,
  buttons: PerWorkspace,
  log: (error: unknown) => void,
): () => void {
  let stopped = false;
  let generation = 0;
  let stop: () => void = () => {};

  const load = (first: ListResult) => {
    const mine = ++generation;
    allIds(paseo, first)
      .then((ids) => {
        if (!stopped && mine === generation) buttons.replace(ids);
      })
      .catch(log);
  };

  (async () => {
    const first = await paseo.workspaces.list({ subscribe: {}, page: { limit: PAGE_LIMIT } });
    const subscription = first.subscription;
    if (stopped) return void (await subscription.release());
    load(first);
    const unsubscribe = subscription.subscribe({
      snapshot: (snapshot) => load(snapshot),
      update: (message) => {
        if (message.type !== "workspace_update") return;
        const update = message.payload;
        if (update.kind === "upsert") buttons.upsert(update.workspace.id);
        else buttons.remove(update.id);
      },
      error: log,
    });
    stop = () => {
      unsubscribe();
      void subscription.release();
    };
  })().catch(log);

  return () => {
    stopped = true;
    stop();
    buttons.clear();
  };
}
