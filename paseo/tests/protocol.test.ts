import { describe, expect, it, vi } from "vitest";
import { createHostBridge } from "../client/bridge";
import { envelope, originOf, parseViewMessage, themeMode } from "../client/protocol";
import type { Capability } from "../client/protocol";
import type { Session } from "../shared/contracts";

const wrap = (message: object) => ({ source: "beads-graph", version: 1, ...message });

describe("parseViewMessage", () => {
  it("accepts each view message of section 4", () => {
    expect(parseViewMessage(wrap({ type: "ready" }))).toEqual({ type: "ready" });
    expect(parseViewMessage(wrap({ type: "open-session", sessionId: "a1" }))).toEqual({
      type: "open-session",
      sessionId: "a1",
    });
    expect(parseViewMessage(wrap({ type: "start-session", nodeId: "aim-fal.4" }))).toEqual({
      type: "start-session",
      nodeId: "aim-fal.4",
    });
    expect(parseViewMessage(wrap({ type: "send-message", sessionId: "a1", text: "hi" }))).toEqual(
      { type: "send-message", sessionId: "a1", text: "hi" },
    );
  });

  it("ignores another source, an unknown version, an unknown type and bad fields", () => {
    expect(parseViewMessage({ source: "other", version: 1, type: "ready" })).toBeNull();
    expect(parseViewMessage({ source: "beads-graph", version: 2, type: "ready" })).toBeNull();
    expect(parseViewMessage(wrap({ type: "dance" }))).toBeNull();
    expect(parseViewMessage(wrap({ type: "start-session" }))).toBeNull();
    expect(parseViewMessage(wrap({ type: "send-message", sessionId: "a1", text: "" }))).toBeNull();
    expect(parseViewMessage("ready")).toBeNull();
    expect(parseViewMessage(null)).toBeNull();
  });
});

describe("envelope", () => {
  it("adds source and version", () => {
    expect(envelope({ type: "focus", nodeId: "x" })).toEqual({
      source: "beads-graph",
      version: 1,
      type: "focus",
      nodeId: "x",
    });
  });
});

describe("themeMode", () => {
  it("reads light and dark backgrounds", () => {
    expect(themeMode("#ffffff")).toBe("light");
    expect(themeMode("#fff")).toBe("light");
    expect(themeMode("#18181b")).toBe("dark");
    expect(themeMode("rgb(0,0,0)")).toBe("dark");
  });
});

describe("originOf", () => {
  it("gives the origin of http(s) URLs only", () => {
    expect(originOf("http://127.0.0.1:41234/?scope=repo")).toBe("http://127.0.0.1:41234");
    expect(originOf("HTTP://Localhost:80/x")).toBe("http://localhost");
    expect(originOf("https://example.org:443")).toBe("https://example.org");
    expect(originOf("https://user@evil.example/")).toBeNull();
    expect(originOf("javascript:alert(1)")).toBeNull();
    expect(originOf("")).toBeNull();
  });
});

const session: Session = {
  id: "a1",
  nodeId: "aim-fal.4",
  title: "aim-fal.4",
  state: "running",
  harness: "paseo",
  where: "desktop",
  updatedAt: "2026-11-28T18:35:12.345Z",
};

function setup(
  capabilities: Capability[] = ["sessions", "send-message", "open-session", "start-session"],
) {
  const posted: unknown[] = [];
  const options = {
    post: (message: unknown) => posted.push(message),
    capabilities,
    openSession: vi.fn(),
    startSession: vi.fn(async () => {}),
    sendMessage: vi.fn(async () => {}),
    reorder: vi.fn(async () => {}),
    autoArchive: vi.fn(async () => {}),
    answer: vi.fn(async () => {}),
    changeIcon: vi.fn(async (_nodeId: string, _text: string): Promise<{ sessionId: string | null }> => ({ sessionId: "a1" })),
    onError: vi.fn(),
  };
  return { posted, options, bridge: createHostBridge(options) };
}

describe("createHostBridge", () => {
  it("starts an icon redraw and tells the view it runs (aim-fal.60)", async () => {
    const { posted, options, bridge } = setup(["change-icon"]);
    bridge.receive(wrap({ type: "ready" }));
    posted.length = 0;
    bridge.receive(wrap({ type: "change-icon", nodeId: "aim-cbcj", text: "two gears, teal and amber" }));
    expect(options.changeIcon).toHaveBeenCalledWith("aim-cbcj", "two gears, teal and amber");
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ type: "change-icon-result", nodeId: "aim-cbcj", ok: true });
  });

  it("passes a refusal to the view as its message (aim-fal.60)", async () => {
    const { posted, options, bridge } = setup(["change-icon"]);
    options.changeIcon.mockRejectedValueOnce(new Error("No icon model is set"));
    bridge.receive(wrap({ type: "ready" }));
    posted.length = 0;
    bridge.receive(wrap({ type: "change-icon", nodeId: "aim-cbcj", text: "gears" }));
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual(wrap({ type: "change-icon-result", nodeId: "aim-cbcj", ok: false, message: "No icon model is set" }));
  });

  it("says when a redraw of the icon still runs, and ignores a blank request or a missing capability", async () => {
    const { posted, options, bridge } = setup(["change-icon"]);
    options.changeIcon.mockResolvedValueOnce({ sessionId: null });
    bridge.receive(wrap({ type: "ready" }));
    posted.length = 0;
    bridge.receive(wrap({ type: "change-icon", nodeId: "a", text: "x" }));
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ ok: false, message: expect.stringMatching(/still running/) });
    bridge.receive(wrap({ type: "change-icon", nodeId: "a", text: "   " }));
    expect(options.changeIcon).toHaveBeenCalledTimes(1);
    const other = setup(["sessions"]);
    other.bridge.receive(wrap({ type: "change-icon", nodeId: "a", text: "x" }));
    expect(other.options.changeIcon).not.toHaveBeenCalled();
  });

  it("answers ready with hello and the current sessions", () => {
    const { posted, bridge } = setup();
    bridge.setSessions([session]);
    expect(posted).toEqual([]);
    bridge.receive(wrap({ type: "ready" }));
    expect(posted).toEqual([
      wrap({
        type: "hello",
        host: "paseo",
        capabilities: ["sessions", "send-message", "open-session", "start-session"],
      }),
      wrap({ type: "sessions", sessions: [session] }),
    ]);
  });

  it("sends every change of sessions once the view is ready", () => {
    const { posted, bridge } = setup();
    bridge.receive(wrap({ type: "ready" }));
    posted.length = 0;
    bridge.setSessions([session]);
    bridge.setSessions([]);
    expect(posted).toEqual([
      wrap({ type: "sessions", sessions: [session] }),
      wrap({ type: "sessions", sessions: [] }),
    ]);
  });

  it("sends the running placers when they change, and on ready when there are any", () => {
    const { posted, bridge } = setup();
    bridge.receive(wrap({ type: "ready" }));
    posted.length = 0;
    bridge.setPlacers([]);
    expect(posted).toEqual([]);
    bridge.setPlacers(["p1"]);
    bridge.setPlacers(["p1"]);
    expect(posted).toEqual([wrap({ type: "placers", placers: ["p1"] })]);
    posted.length = 0;
    bridge.receive(wrap({ type: "ready" }));
    expect(posted.at(-1)).toEqual(wrap({ type: "placers", placers: ["p1"] }));
    posted.length = 0;
    bridge.setPlacers([]);
    expect(posted).toEqual([wrap({ type: "placers", placers: [] })]);
  });

  it("carries the view's requests to the host", async () => {
    const { options, bridge } = setup();
    bridge.receive(wrap({ type: "open-session", sessionId: "a1" }));
    bridge.receive(wrap({ type: "start-session", nodeId: "aim-fal.4" }));
    bridge.receive(wrap({ type: "send-message", sessionId: "a1", text: "status?" }));
    expect(options.openSession).toHaveBeenCalledWith("a1");
    expect(options.startSession).toHaveBeenCalledWith("aim-fal.4", {});
    expect(options.sendMessage).toHaveBeenCalledWith("a1", "status?");
  });

  it("carries the model and effort a start picked (aim-fal.87)", () => {
    const { options, bridge } = setup();
    bridge.receive(wrap({ type: "start-session", nodeId: "n", model: "claude/claude-haiku-5-5", effort: "low" }));
    expect(options.startSession).toHaveBeenLastCalledWith("n", { model: "claude/claude-haiku-5-5", effort: "low" });
    bridge.receive(wrap({ type: "start-session", nodeId: "n", effort: "high" }));
    expect(options.startSession).toHaveBeenLastCalledWith("n", { effort: "high" });
    bridge.receive(wrap({ type: "start-session", nodeId: "n", model: "" }));
    expect(options.startSession).toHaveBeenCalledTimes(2);
  });

  it("sends the models catalog with start-session, on ready and when it changes (aim-fal.87)", () => {
    const catalog = { models: [{ id: "claude/claude-opus-5-5", label: "Opus 5.5", efforts: [{ id: "high", label: "High" }], defaultEffort: "medium" }], defaultModel: "claude/claude-sonnet-5-5" };
    const { posted, bridge } = setup();
    bridge.setModels(catalog);
    expect(posted).toEqual([]);
    bridge.receive(wrap({ type: "ready" }));
    expect(posted).toContainEqual(wrap({ type: "models", catalog }));
    posted.length = 0;
    bridge.setModels({ models: [] });
    expect(posted).toEqual([wrap({ type: "models", catalog: { models: [] } })]);
    const without = setup(["sessions"]);
    without.bridge.receive(wrap({ type: "ready" }));
    without.bridge.setModels(catalog);
    expect(without.posted.some((m) => (m as { type: string }).type === "models")).toBe(false);
  });

  it("carries a reorder only when it offers one", () => {
    const { options, bridge } = setup();
    bridge.receive(wrap({ type: "reorder", scope: "idea:aim-fal" }));
    expect(options.reorder).not.toHaveBeenCalled();
    const offered = setup(["sessions", "reorder"]);
    offered.bridge.receive(wrap({ type: "reorder", scope: "idea:aim-fal" }));
    expect(offered.options.reorder).toHaveBeenCalledWith("idea:aim-fal", { level: undefined, steering: undefined });
    offered.bridge.receive(wrap({ type: "reorder", scope: "" }));
    expect(offered.options.reorder).toHaveBeenCalledTimes(1);
    // aim-fal.59: the level and the steering go along; an unknown level is dropped with the message
    offered.bridge.receive(wrap({ type: "reorder", scope: "everything", level: "areas", steering: "work left" }));
    expect(offered.options.reorder).toHaveBeenLastCalledWith("everything", { level: "areas", steering: "work left" });
    offered.bridge.receive(wrap({ type: "reorder", scope: "everything", restructure: true }));
    expect(offered.options.reorder).toHaveBeenLastCalledWith("everything", { restructure: true });
    offered.bridge.receive(wrap({ type: "reorder", scope: "everything", restructure: "yes" }));
    expect(offered.options.reorder).toHaveBeenCalledTimes(3);
    offered.bridge.receive(wrap({ type: "reorder", scope: "everything", level: "some" }));
    expect(offered.options.reorder).toHaveBeenCalledTimes(3);
  });

  it("carries an answer only when it offers answering", () => {
    const { options, bridge } = setup();
    const answer = { sessionId: "a1", promptId: "p1", behavior: "allow", answers: { "Deploy now?": "Yes" } };
    bridge.receive(wrap({ type: "answer", ...answer }));
    expect(options.answer).not.toHaveBeenCalled();
    const offered = setup(["sessions", "answer"]);
    offered.bridge.receive(wrap({ type: "answer", ...answer }));
    expect(offered.options.answer).toHaveBeenCalledWith(answer);
    offered.bridge.receive(wrap({ type: "answer", sessionId: "a1", promptId: "p1", behavior: "maybe" }));
    offered.bridge.receive(wrap({ type: "answer", sessionId: "a1", behavior: "deny" }));
    expect(offered.options.answer).toHaveBeenCalledTimes(1);
  });

  it("ignores requests for capabilities it did not offer", () => {
    const { options, bridge } = setup(["sessions"]);
    bridge.receive(wrap({ type: "open-session", sessionId: "a1" }));
    bridge.receive(wrap({ type: "start-session", nodeId: "aim-fal.4" }));
    bridge.receive(wrap({ type: "send-message", sessionId: "a1", text: "x" }));
    expect(options.openSession).not.toHaveBeenCalled();
    expect(options.startSession).not.toHaveBeenCalled();
    expect(options.sendMessage).not.toHaveBeenCalled();
  });

  it("reports failed requests", async () => {
    const { options, bridge } = setup();
    const error = new Error("no provider");
    options.startSession.mockRejectedValueOnce(error);
    bridge.receive(wrap({ type: "start-session", nodeId: "aim-fal.4" }));
    await vi.waitFor(() => expect(options.onError).toHaveBeenCalledWith(error));
  });

  it("sends a new hello when capabilities change after ready, and focus and theme", () => {
    const { posted, bridge } = setup(["sessions"]);
    bridge.focus("early");
    expect(posted).toEqual([]);
    bridge.receive(wrap({ type: "ready" }));
    posted.length = 0;
    bridge.setCapabilities(["sessions"]);
    bridge.setCapabilities(["sessions", "start-session"]);
    bridge.focus("aim-fal");
    bridge.theme("light");
    expect(posted).toEqual([
      wrap({ type: "hello", host: "paseo", capabilities: ["sessions", "start-session"] }),
      wrap({ type: "focus", nodeId: "aim-fal" }),
      wrap({ type: "theme", mode: "light" }),
    ]);
  });
});
