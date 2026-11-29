import { describe, expect, it, vi } from "vitest";
import { Placers, SseParser, followPlacement, jobKey, parseScope, placerPrompt, placerTitle } from "../server/placer";
import { PLACER_LABEL } from "../shared/contracts";

const settings = { provider: "claude/opus", modeId: "", viewUrl: "", binary: "", db: "", autoPlace: true, filingSkill: true, iconProvider: "" };

describe("parseScope", () => {
  it("takes the view's scope names", () => {
    expect(parseScope("everything")).toEqual({ kind: "everything" });
    expect(parseScope("repo:andsens/beads-graph")).toEqual({ kind: "repo", repo: "andsens/beads-graph" });
    expect(parseScope("idea:aim-fal")).toEqual({ kind: "idea", id: "aim-fal" });
    expect(parseScope("repo:nope")).toBeNull();
    expect(parseScope("anything")).toBeNull();
  });
});

describe("placer prompts", () => {
  it("name the nodes, or the scope as a selector", () => {
    expect(placerPrompt({ kind: "placement", ids: ["aim-1", "aim-2"] })).toContain("aim-1, aim-2");
    expect(placerPrompt({ kind: "placement", ids: ["aim-1"] })).toContain("layout_unplaced");
    expect(placerPrompt({ kind: "reorder", scope: "idea:aim-fal" })).toContain(`{"subtree": "aim-fal"}`);
    expect(placerPrompt({ kind: "reorder", scope: "repo:o/x" })).toContain(`{"repo": "o/x"}`);
    expect(placerPrompt({ kind: "reorder", scope: "everything" })).toContain(`{"all": true}`);
    expect(placerPrompt({ kind: "reorder", scope: "everything" })).toContain("layout_unplaced");
    expect(placerPrompt({ kind: "reorder", scope: "idea:aim-fal" })).toMatch(/sections.*scheme/s);
    expect(placerPrompt({ kind: "reorder", scope: "idea:aim-fal" })).toContain("reason");
    expect(placerTitle({ kind: "placement", ids: ["aim-1"] })).toBe("Placer (aim-1)");
    expect(placerTitle({ kind: "placement", ids: ["a", "b", "c"] })).toBe("Placer (3 new nodes)");
    expect(placerTitle({ kind: "reorder", scope: "idea:aim-fal" })).toBe("Placer (aim-fal)");
    expect(placerTitle({ kind: "reorder", scope: "repo:o/x" })).toBe("Placer (o/x)");
    expect(placerTitle({ kind: "reorder", scope: "everything" })).toBe("Placer (whole graph)");
    expect(jobKey({ kind: "reorder", scope: "everything" })).toBe("reorder:everything");
  });
});

function fakePaseo(status: () => { status: string; archivedAt: string | null } | null) {
  let n = 0;
  const create = vi.fn(async () => ({ id: `p${++n}` }));
  return {
    create,
    paseo: {
      agents: {
        create,
        ref: () => ({ refresh: async () => (status() ? { agent: status() } : null) }),
      },
      workspaces: { ref: () => ({ agents: { create } }), open: vi.fn(async () => ({ agents: { create } })) },
    } as never,
  };
}

describe("Placers", () => {
  it("starts one placer per job key, labelled, archiving itself", async () => {
    let state: { status: string; archivedAt: string | null } | null = { status: "running", archivedAt: null };
    const { paseo, create } = fakePaseo(() => state);
    const placers = new Placers();
    expect(await placers.dispatch(paseo, settings, { kind: "placement", ids: ["a"] }, { cwd: "/w" })).toBe("p1");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ autoArchive: true, labels: { [PLACER_LABEL]: "placement" }, config: { provider: "claude/opus" } }),
    );
    // still running: skipped
    expect(await placers.dispatch(paseo, settings, { kind: "placement", ids: ["b"] }, { cwd: "/w" })).toBeNull();
    // a reorder is another key
    expect(await placers.dispatch(paseo, settings, { kind: "reorder", scope: "everything" }, { workspaceId: "w1" })).toBe("p2");
    // archived: the next batch gets a new one
    state = { status: "idle", archivedAt: "2026-11-29T00:00:00Z" };
    expect(await placers.dispatch(paseo, settings, { kind: "placement", ids: ["c"] }, { cwd: "/w" })).toBe("p3");
  });

  it("refuses without a provider", async () => {
    const { paseo } = fakePaseo(() => null);
    await expect(new Placers().dispatch(paseo, { ...settings, provider: " " }, { kind: "placement", ids: ["a"] }, { cwd: "/w" })).rejects.toThrow(/provider/);
  });
});

describe("SseParser", () => {
  it("splits events across chunks, with and without data", () => {
    const seen: [string, string][] = [];
    const p = new SseParser((e, d) => seen.push([e, d]));
    p.push("event: graph\ndata:\n\n:\n\nevent: place");
    p.push('ment\ndata: {"ids":["a"]}\n\nevent: layout\r\ndata:\r\n\r\n');
    expect(seen).toEqual([
      ["graph", ""],
      ["placement", '{"ids":["a"]}'],
      ["layout", ""],
    ]);
  });
});

describe("followPlacement", () => {
  it("reports what is unplaced at connect, then each announcement", async () => {
    const enc = new TextEncoder();
    const fetchImpl = vi.fn(async (url: URL | string) => {
      if (String(url).endsWith("api/placement")) {
        return new Response(JSON.stringify({ unplaced: ["a"], workspace: "/w" }));
      }
      const body = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('event: placement\ndata: {"ids":["b","c"]}\n\n'));
        },
      });
      return new Response(body as never);
    });
    const batches: unknown[] = [];
    const stop = followPlacement("http://127.0.0.1:1/", (b) => batches.push(b), () => {}, fetchImpl as never);
    await vi.waitFor(() => expect(batches.length).toBe(2));
    stop();
    expect(batches).toEqual([
      { ids: ["a"], workspace: "/w" },
      { ids: ["b", "c"], workspace: "/w" },
    ]);
  });
});

describe("icon agents (aim-fal.46)", () => {
  it("name their ideas and the tool, one job key for all", async () => {
    const { iconPrompt } = await import("../server/icons");
    const prompt = placerPrompt({ kind: "icons", ids: ["aim-fal", "aim-lzu"] });
    expect(prompt).toBe(iconPrompt(["aim-fal", "aim-lzu"]));
    expect(prompt).toContain("aim-fal, aim-lzu");
    expect(prompt).toContain("graph_icon_set");
    expect(placerTitle({ kind: "icons", ids: ["aim-fal"] })).toBe("Icons (aim-fal)");
    expect(placerTitle({ kind: "icons", ids: ["a", "b"] })).toBe("Icons (2 projects)");
    expect(jobKey({ kind: "icons", ids: ["a"] })).toBe("icons");
  });

  it("start with the icon model of the settings", async () => {
    const { paseo, create } = fakePaseo(() => null);
    const placers = new Placers();
    await placers.dispatch(paseo, { ...settings, iconProvider: "claude/haiku" }, { kind: "icons", ids: ["a"] }, { workspaceId: "w" });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ config: expect.objectContaining({ provider: "claude/haiku" }), labels: { [PLACER_LABEL]: "icons" } }),
    );
  });

  it("follow the projects without an icon", async () => {
    const { followIcons } = await import("../server/icons");
    const seen: string[][] = [];
    const fetchImpl = vi.fn(async (url: URL | string) => {
      if (String(url).endsWith("api/icons")) return new Response(JSON.stringify({ icons: {}, missing: ["aim-fal"] }));
      return { ok: true, body: new ReadableStream({ start() {} }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const stop = followIcons("http://core/", (ids) => seen.push(ids), () => {}, fetchImpl);
    await vi.waitFor(() => expect(seen).toEqual([["aim-fal"]]));
    stop();
  });
});
