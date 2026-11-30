import { describe, expect, it, vi } from "vitest";
import { CoreLocks, LockBusy, PlacementQueue } from "../server/locks";

describe("CoreLocks", () => {
  it("takes, hands on, renews and releases over the core's API", async () => {
    const calls: [string, string, unknown][] = [];
    const fetchImpl = vi.fn(async (url: URL | string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push([method, String(url), init?.body ? JSON.parse(String(init.body)) : undefined]);
      if (method === "POST") {
        const body = JSON.parse(String(init!.body)) as { scope: string };
        if (body.scope === "everything") {
          return new Response(JSON.stringify({ error: "the whole graph is locked: Placer (x) has held x for 5s", ids: [] }), { status: 409 });
        }
        if (body.scope === "nodes") return new Response(JSON.stringify({ error: "busy", ids: ["a"] }), { status: 409 });
        return new Response(JSON.stringify({ id: "l1", holder: "h", job: "rearrange", scope: body.scope, age: 0, expires: 120 }), { status: 201 });
      }
      if (method === "PATCH") return new Response("{}", { status: String(url).endsWith("l1") ? 200 : 404 });
      return new Response(null, { status: 204 });
    });
    const locks = new CoreLocks(() => "http://127.0.0.1:9/", fetchImpl as never);
    expect((await locks.take({ holder: "h", job: "rearrange", scope: "idea:x" })).id).toBe("l1");
    await expect(locks.take({ holder: "h", job: "rearrange", scope: "everything" })).rejects.toThrow(/Placer \(x\) has held/);
    const busy = await locks.take({ holder: "h", job: "placement", scope: "nodes", ids: ["a", "b"] }).catch((e: unknown) => e);
    expect(busy).toBeInstanceOf(LockBusy);
    expect((busy as LockBusy).ids).toEqual(["a"]);
    expect(await locks.update("l1", "agent-1")).toBe(true);
    expect(await locks.update("l2")).toBe(false);
    await locks.release("l1");
    expect(calls.slice(-3)).toEqual([
      ["PATCH", "http://127.0.0.1:9/api/locks/l1", { holder: "agent-1" }],
      ["PATCH", "http://127.0.0.1:9/api/locks/l2", {}],
      ["DELETE", "http://127.0.0.1:9/api/locks/l1", undefined],
    ]);
  });
});

/** A core with locked nodes and a placer that may still run. */
function setup() {
  const locked = new Set<string>();
  let running = false;
  const unplaced = new Set<string>();
  const started: string[][] = [];
  const queue = new PlacementQueue({
    dispatch: async (ids) => {
      if (running) return "skipped";
      const blocked = ids.filter((id) => locked.has(id));
      if (blocked.length) throw new LockBusy(`${blocked.join(", ")} locked: Placer (idea) has held idea for 40s, rearranging`, blocked);
      started.push(ids);
      return "started";
    },
    unplaced: async () => [...unplaced],
  });
  return {
    queue,
    locked,
    unplaced,
    started,
    setRunning: (r: boolean) => {
      running = r;
    },
  };
}

describe("PlacementQueue (automatic placement waits for a free scope)", () => {
  it("places what is free and holds what lies in a locked scope", async () => {
    const { queue, locked, unplaced, started } = setup();
    locked.add("idea.2");
    unplaced.add("idea.2").add("other.1");
    await queue.announce(["idea.2", "other.1"]);
    expect(started).toEqual([["other.1"]]);
    expect(queue.held).toEqual(["idea.2"]);
    // the rearrangement still runs: a retry changes nothing
    await queue.retry();
    expect(started).toEqual([["other.1"]]);
    expect(queue.held).toEqual(["idea.2"]);
    // its lock is released with idea.2 still unplaced: the normal placement
    locked.clear();
    await queue.retry();
    expect(started).toEqual([["other.1"], ["idea.2"]]);
    expect(queue.held).toEqual([]);
  });

  it("forgets what the rearrangement placed", async () => {
    const { queue, locked, unplaced, started } = setup();
    locked.add("idea.2");
    unplaced.add("idea.2");
    await queue.announce(["idea.2"]);
    locked.clear();
    unplaced.clear();
    await queue.retry();
    expect(started).toEqual([]);
    expect(queue.held).toEqual([]);
  });

  it("holds a batch while the last placement placer runs, then places it", async () => {
    const { queue, unplaced, started, setRunning } = setup();
    setRunning(true);
    unplaced.add("a").add("b");
    await queue.announce(["a", "b"]);
    expect(queue.held).toEqual(["a", "b"]);
    setRunning(false);
    await queue.retry();
    expect(started).toEqual([["a", "b"]]);
  });

  it("runs one retry at a time", async () => {
    const { queue, locked, unplaced, started } = setup();
    locked.add("a");
    unplaced.add("a");
    await queue.announce(["a"]);
    locked.clear();
    await Promise.all([queue.retry(), queue.retry(), queue.retry()]);
    expect(started).toEqual([["a"]]);
  });
});
