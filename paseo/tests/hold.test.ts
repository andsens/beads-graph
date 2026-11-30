import { afterEach, describe, expect, it, vi } from "vitest";
import { type GraphNode, ReorderHold, scopeMembers } from "../server/hold";

const nodes: GraphNode[] = [
  { id: "idea" },
  { id: "idea.1", parent: "idea" },
  { id: "idea.1.1", parent: "idea.1" },
  { id: "other" },
  { id: "proj", labels: ["repo:o--x"] },
  { id: "proj.1", parent: "proj" },
  { id: "proj.2", parent: "proj", labels: ["repo:o--y"] },
];

describe("scopeMembers", () => {
  it("reads each scope as the reorder's selector does", () => {
    expect(scopeMembers("everything", nodes)?.size).toBe(nodes.length);
    expect([...scopeMembers("idea:idea", nodes)!].sort()).toEqual(["idea", "idea.1", "idea.1.1"]);
    expect([...scopeMembers("repo:o/x", nodes)!].sort()).toEqual(["proj", "proj.1"]);
    expect(scopeMembers("idea:gone", nodes)?.size).toBe(0);
    expect(scopeMembers("nope", nodes)).toBeNull();
  });
});

function setup(graph: GraphNode[], unplaced: string[] = []) {
  const running = new Set<string>();
  const place = vi.fn(async (_ids: string[]) => {});
  const hold = new ReorderHold(
    {
      runningScopes: async () => [...running],
      graph: async () => graph,
      unplaced: async () => unplaced,
      place,
    },
    1_000,
  );
  return { running, place, hold };
}

describe("ReorderHold", () => {
  afterEach(() => vi.useRealTimers());

  it("starts no placement for a new issue inside a running rearrangement's scope", async () => {
    const { running, place, hold } = setup([...nodes, { id: "idea.2", parent: "idea" }]);
    running.add("idea:idea");
    await hold.announce(["idea.2"]);
    expect(place).not.toHaveBeenCalled();
    expect(hold.held).toEqual(["idea:idea"]);
    hold.stop();
  });

  it("places new issues outside the scope as before", async () => {
    const graph = [...nodes, { id: "idea.2", parent: "idea" }, { id: "other.1", parent: "other" }];
    const { running, place, hold } = setup(graph);
    running.add("idea:idea");
    await hold.announce(["idea.2", "other.1"]);
    expect(place).toHaveBeenCalledTimes(1);
    expect(place).toHaveBeenCalledWith(["other.1"]);
    hold.stop();
  });

  it("places everything when no rearrangement runs", async () => {
    const { place, hold } = setup(nodes);
    await hold.announce(["idea.1"]);
    expect(place).toHaveBeenCalledWith(["idea.1"]);
  });

  it("holds every new issue during a rearrangement of everything", async () => {
    const { running, place, hold } = setup([...nodes, { id: "new" }]);
    running.add("everything");
    await hold.announce(["new"]);
    expect(place).not.toHaveBeenCalled();
    hold.stop();
  });

  it("gives what the rearrangement left unplaced the normal placement once it ends", async () => {
    vi.useFakeTimers();
    const graph = [...nodes, { id: "idea.2", parent: "idea" }, { id: "idea.3", parent: "idea" }];
    // idea.3 the placer placed; idea.2 it left; other is unplaced but outside the scope.
    const { running, place, hold } = setup(graph, ["idea.2", "other"]);
    running.add("idea:idea");
    await hold.announce(["idea.2", "idea.3"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(place).not.toHaveBeenCalled(); // still running
    running.delete("idea:idea");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(place).toHaveBeenCalledTimes(1);
    expect(place).toHaveBeenCalledWith(["idea.2"]);
    expect(hold.held).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(place).toHaveBeenCalledTimes(1); // the watch stopped
  });

  it("places as before when the graph can't be read", async () => {
    const place = vi.fn(async (_ids: string[]) => {});
    const hold = new ReorderHold({
      runningScopes: async () => ["everything"],
      graph: async () => {
        throw new Error("down");
      },
      unplaced: async () => [],
      place,
    });
    await hold.announce(["a"]);
    expect(place).toHaveBeenCalledWith(["a"]);
  });
});
