import { describe, expect, it, vi } from "vitest";
import { OpenGraphs, showNode } from "../client/open-graphs";
import { type PillTarget, SessionPills, nodeOfLabels } from "../client/session-pills";

const NODE = "beads-graph.nodeId";

function recorder() {
  const added: PillTarget[] = [];
  const removed: PillTarget[] = [];
  const pills = new SessionPills((target) => {
    added.push(target);
    return () => removed.push(target);
  });
  return { pills, added, removed };
}

describe("nodeOfLabels", () => {
  it("reads the node label, trimmed; none without it or when blank", () => {
    expect(nodeOfLabels({ [NODE]: " aim-fal.64 " })).toBe("aim-fal.64");
    expect(nodeOfLabels({ [NODE]: "  " })).toBeNull();
    expect(nodeOfLabels({ other: "x" })).toBeNull();
    expect(nodeOfLabels(undefined)).toBeNull();
  });
});

describe("SessionPills", () => {
  it("gives a pill only to sessions on a node that sit in a workspace", () => {
    const { pills, added } = recorder();
    pills.replace([
      { id: "a1", workspaceId: "w1", labels: { [NODE]: "aim-fal.64" } },
      { id: "a2", workspaceId: "w1", labels: {} },
      { id: "a3", workspaceId: null, labels: { [NODE]: "aim-fal.5" } },
      { id: "a4", workspaceId: "w2" },
    ]);
    expect(added).toEqual([{ agentId: "a1", workspaceId: "w1", nodeId: "aim-fal.64" }]);
    expect(pills.targets()).toEqual(added);
  });

  it("keeps a pill through updates that change nothing it shows", () => {
    const { pills, added, removed } = recorder();
    pills.upsert({ id: "a1", workspaceId: "w1", labels: { [NODE]: "n1" } });
    pills.upsert({ id: "a1", workspaceId: "w1", labels: { [NODE]: "n1", other: "x" } });
    expect(added).toHaveLength(1);
    expect(removed).toHaveLength(0);
  });

  it("registers the pill anew when the session moves to another node or workspace", () => {
    const { pills, added, removed } = recorder();
    pills.upsert({ id: "a1", workspaceId: "w1", labels: { [NODE]: "n1" } });
    pills.upsert({ id: "a1", workspaceId: "w1", labels: { [NODE]: "n2" } });
    pills.upsert({ id: "a1", workspaceId: "w2", labels: { [NODE]: "n2" } });
    expect(added.map((t) => `${t.workspaceId}/${t.nodeId}`)).toEqual(["w1/n1", "w1/n2", "w2/n2"]);
    expect(removed.map((t) => `${t.workspaceId}/${t.nodeId}`)).toEqual(["w1/n1", "w1/n2"]);
    expect(pills.targets()).toEqual([{ agentId: "a1", workspaceId: "w2", nodeId: "n2" }]);
  });

  it("drops the pill when the label goes, the agent goes, or a new list leaves it out", () => {
    const { pills, removed } = recorder();
    pills.replace([
      { id: "a1", workspaceId: "w1", labels: { [NODE]: "n1" } },
      { id: "a2", workspaceId: "w1", labels: { [NODE]: "n2" } },
      { id: "a3", workspaceId: "w1", labels: { [NODE]: "n3" } },
    ]);
    pills.upsert({ id: "a1", workspaceId: "w1", labels: {} });
    pills.remove("a2");
    pills.remove("a2");
    pills.replace([]);
    expect(removed.map((t) => t.agentId)).toEqual(["a1", "a2", "a3"]);
    expect(pills.targets()).toEqual([]);
  });

  it("clears every pill", () => {
    const { pills, removed } = recorder();
    pills.replace([
      { id: "a1", workspaceId: "w1", labels: { [NODE]: "n1" } },
      { id: "a2", workspaceId: "w2", labels: { [NODE]: "n2" } },
    ]);
    pills.clear();
    expect(removed).toHaveLength(2);
    expect(pills.targets()).toEqual([]);
  });
});

function target(kind: "panel" | "screen", workspaceId?: string, shown = false) {
  return { kind, workspaceId, shown: () => shown, focus: vi.fn((_id: string) => {}) };
}

describe("showNode", () => {
  it("flies the graph on screen and opens nothing", () => {
    const graphs = new OpenGraphs();
    const beside = target("panel", "w1", true);
    graphs.add(beside);
    const handlers = { openPanel: vi.fn(), openScreen: vi.fn() };
    expect(showNode(graphs, "n1", handlers).kind).toBe("flew");
    expect(beside.focus).toHaveBeenCalledWith("n1");
    expect(handlers.openPanel).not.toHaveBeenCalled();
    expect(handlers.openScreen).not.toHaveBeenCalled();
  });

  it("reveals a graph panel that is off screen, then flies it", () => {
    const graphs = new OpenGraphs();
    const hidden = target("panel", "w2");
    graphs.add(hidden);
    const handlers = { openPanel: vi.fn(), openScreen: vi.fn() };
    expect(showNode(graphs, "n1", handlers).kind).toBe("revealed");
    expect(handlers.openPanel).toHaveBeenCalledWith("w2");
    expect(hidden.focus).toHaveBeenCalledWith("n1");
    expect(handlers.openScreen).not.toHaveBeenCalled();
  });

  it("opens the graph screen on the node when no graph is open", () => {
    const graphs = new OpenGraphs();
    const handlers = { openPanel: vi.fn(), openScreen: vi.fn() };
    expect(showNode(graphs, "n1", handlers).kind).toBe("none");
    expect(handlers.openScreen).toHaveBeenCalledWith("n1");
    expect(handlers.openPanel).not.toHaveBeenCalled();
  });
});
