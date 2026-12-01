import { describe, expect, it, vi } from "vitest";
import { createHostBridge } from "../client/bridge";
import { type GraphTarget, OpenGraphs } from "../client/open-graphs";

function target(kind: "panel" | "screen", workspaceId?: string, shown = false) {
  const t = { kind, workspaceId, isShown: shown, shown: () => t.isShown, focus: vi.fn((_id: string) => {}) };
  return t;
}

describe("OpenGraphs", () => {
  it("has nothing to fly when no graph is open", () => {
    const graphs = new OpenGraphs();
    const reveal = vi.fn();
    expect(graphs.fly("a", reveal)).toEqual({ kind: "none" });
    expect(reveal).not.toHaveBeenCalled();
  });

  it("flies the graph on screen (the panel beside the chat), not a hidden one used later", () => {
    const graphs = new OpenGraphs();
    const beside = target("panel", "w1", true);
    const hidden = target("panel", "w2");
    graphs.add(beside);
    graphs.add(hidden).used();
    const reveal = vi.fn();
    const outcome = graphs.fly("aim-fal.5", reveal);
    expect(outcome).toEqual({ kind: "flew", target: beside });
    expect(beside.focus).toHaveBeenCalledWith("aim-fal.5");
    expect(hidden.focus).not.toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();
  });

  it("picks the most recently used of several on screen", () => {
    const graphs = new OpenGraphs();
    const panel = target("panel", "w1", true);
    const screen = target("screen", undefined, true);
    const usePanel = graphs.add(panel);
    graphs.add(screen);
    expect(graphs.pick()?.target).toBe(screen);
    usePanel.used();
    expect(graphs.pick()?.target).toBe(panel);
    // A fly counts as use.
    graphs.fly("a", vi.fn());
    expect(graphs.pick()?.target).toBe(panel);
  });

  it("reveals the most recently used panel when none is on screen", () => {
    const graphs = new OpenGraphs();
    const old = target("panel", "w1");
    const recent = target("panel", "w2");
    graphs.add(old);
    graphs.add(recent);
    const reveal = vi.fn();
    expect(graphs.fly("n", reveal)).toEqual({ kind: "revealed", target: recent });
    expect(reveal).toHaveBeenCalledWith(recent);
    expect(recent.focus).toHaveBeenCalledWith("n");
  });

  it("leaves a screen that is off screen to the caller", () => {
    const graphs = new OpenGraphs();
    graphs.add(target("screen"));
    expect(graphs.fly("n", vi.fn())).toEqual({ kind: "none" });
  });

  it("hands a pending fly to a revealed panel that mounts anew, within the time limit", () => {
    let now = 0;
    const graphs = new OpenGraphs(() => now);
    const first = graphs.add(target("panel", "w1"));
    graphs.fly("n", () => first.remove());
    const remounted = target("panel", "w1");
    graphs.add(remounted);
    expect(remounted.focus).toHaveBeenCalledWith("n");
    // Delivered once only.
    const again = target("panel", "w1");
    graphs.add(again);
    expect(again.focus).not.toHaveBeenCalled();

    const late = graphs.add(target("panel", "w2"));
    graphs.fly("m", () => late.remove());
    now = 60_000;
    const tooLate = target("panel", "w2");
    graphs.add(tooLate);
    expect(tooLate.focus).not.toHaveBeenCalled();
  });

  it("forgets removed views", () => {
    const graphs = new OpenGraphs();
    const t: GraphTarget = target("panel", "w1", true);
    graphs.add(t).remove();
    expect(graphs.pick()).toBeNull();
  });
});

describe("host bridge focus", () => {
  it("waits for the view to be ready", () => {
    const post = vi.fn();
    const bridge = createHostBridge({
      post,
      capabilities: [],
      openSession: vi.fn(),
      startSession: vi.fn(async () => {}),
      changeIcon: vi.fn(async () => ({ sessionId: null })),
      answer: vi.fn(async () => {}),
      sendMessage: vi.fn(async () => {}),
      reorder: vi.fn(async () => {}),
      autoArchive: vi.fn(async () => {}),
    });
    bridge.focus("a");
    expect(post).not.toHaveBeenCalled();
    bridge.receive({ source: "beads-graph", version: 1, type: "ready" });
    const types = post.mock.calls.map(([m]) => (m as { type: string; nodeId?: string }));
    expect(types.at(-1)).toMatchObject({ type: "focus", nodeId: "a" });
    post.mockClear();
    bridge.receive({ source: "beads-graph", version: 1, type: "ready" });
    expect(post.mock.calls.some(([m]) => (m as { type: string }).type === "focus")).toBe(false);
    bridge.focus("b");
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "focus", nodeId: "b" }));
  });
});
