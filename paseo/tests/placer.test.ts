import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NO_ICON_MODEL, type PlacerJob, Placers, SseParser, followPlacement, jobKey, lockRequest, parseScope, placerPrompt, placerTitle, readStandingRules } from "../server/placer";
import { NODE_LABEL, PLACER_LABEL } from "../shared/contracts";
import { LockBusy } from "../server/locks";

const settings = { provider: "claude/opus", modeId: "", viewUrl: "", binary: "", db: "", autoPlace: true, filingSkill: true, iconProvider: "", rulesFile: "" };

describe("parseScope", () => {
  it("takes the view's scope names", () => {
    expect(parseScope("everything")).toEqual({ kind: "everything" });
    expect(parseScope("repo:andsens/beads-graph")).toEqual({ kind: "repo", repo: "andsens/beads-graph" });
    expect(parseScope("idea:aim-fal")).toEqual({ kind: "idea", id: "aim-fal" });
    expect(parseScope("repo:nope")).toBeNull();
    expect(parseScope("anything")).toBeNull();
  });
});

describe("auto-archive (aim-fal.83.1)", () => {
  it("is its own job per scope, without a lock or the standing rules", () => {
    const job: PlacerJob = { kind: "archive", scope: "idea:aim-fal" };
    expect(jobKey(job)).toBe("archive:idea:aim-fal");
    expect(placerTitle(job)).toBe("Auto-archive (aim-fal)");
    expect(placerTitle({ kind: "archive", scope: "everything" })).toBe("Auto-archive (whole graph)");
    expect(lockRequest(job, "x")).toBeNull();
    const prompt = placerPrompt(job, "keep decisions left");
    expect(prompt).toContain(`{"subtree": "aim-fal"}`);
    expect(prompt).toContain("graph_archive");
    expect(prompt).toContain("dryRun");
    expect(prompt).not.toContain("keep decisions left");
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
    // aim-fal.86: compactness first, crossings a minor cost
    expect(placerPrompt({ kind: "reorder", scope: "idea:aim-fal" })).toContain("never spread a layout out to remove them");
    expect(placerPrompt({ kind: "reorder", scope: "idea:aim-fal" })).not.toContain("as few crossing edges");
    expect(placerPrompt({ kind: "reorder", scope: "idea:aim-fal", level: "areas" })).toContain("the whole stays compact");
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

/** The core's lock API as the bridge uses it: numbered locks, an overlap refusal when `refuse` is set. */
function fakeLocks() {
  let n = 0;
  const f = {
    refuse: null as string | null,
    holders: new Map<string, string>(),
    take: vi.fn(async (req: { holder: string }) => {
      if (f.refuse) throw new LockBusy(f.refuse, []);
      const id = `l${++n}`;
      f.holders.set(id, req.holder);
      return { id };
    }),
    update: vi.fn(async (id: string, holder?: string) => {
      if (holder) f.holders.set(id, holder);
      return true;
    }),
    release: vi.fn(async (_id: string) => {}),
  };
  return f;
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

  it("takes the job's lock before the agent starts and hands it to the agent (aim-fal.73)", async () => {
    let state: { status: string; archivedAt: string | null } | null = { status: "running", archivedAt: null };
    const { paseo, create } = fakePaseo(() => state);
    const locks = fakeLocks();
    const placers = new Placers(() => {}, locks as never);
    expect(await placers.dispatch(paseo, settings, { kind: "reorder", scope: "idea:x" }, { cwd: "/w" })).toBe("p1");
    expect(locks.take).toHaveBeenCalledWith(expect.objectContaining({ job: "rearrange", scope: "idea:x", name: "Placer (x)", holder: expect.stringMatching(/^pending:/) }));
    expect(locks.update).toHaveBeenCalledWith("l1", "p1");
    expect(locks.holders.get("l1")).toBe("p1");
    // a placement locks its nodes; icons their roots
    await placers.dispatch(paseo, settings, { kind: "placement", ids: ["a", "b"] }, { cwd: "/w" });
    expect(locks.take).toHaveBeenLastCalledWith(expect.objectContaining({ job: "placement", scope: "nodes", ids: ["a", "b"] }));
    // an overlap starts nothing and says who holds it
    locks.refuse = "idea:x is locked: Placer (x) has held it for 1m 5s";
    const before = create.mock.calls.length;
    await expect(placers.dispatch(paseo, settings, { kind: "reorder", scope: "everything" }, { cwd: "/w" })).rejects.toThrow(/Placer \(x\) has held/);
    expect(create.mock.calls.length).toBe(before);
    locks.refuse = null;
    // tending: running placers' locks are renewed, stopped ones released
    locks.update.mockClear();
    expect(await placers.tend(paseo)).toBe(false);
    expect(locks.update).toHaveBeenCalledWith("l1");
    state = { status: "closed", archivedAt: "2026-11-30T00:00:00Z" };
    expect(await placers.tend(paseo)).toBe(true);
    expect(locks.release).toHaveBeenCalledWith("l1");
    expect(placers.locksHeld).toEqual([]);
  });

  it("hands the lock on in the launch hook, before the first call", async () => {
    const locks = fakeLocks();
    const placers = new Placers(() => {}, locks as never);
    let order: string[] = [];
    const create = vi.fn(async () => {
      // the daemon runs agent.open.before inside create, with the new agent's ID
      await placers.claim("reorder:everything", "agent-9");
      order.push("launched");
      return { id: "agent-9" };
    });
    locks.update.mockImplementation(async (id: string, holder?: string) => {
      if (holder) {
        order.push(`handed ${id} to ${holder}`);
        locks.holders.set(id, holder);
      }
      return true;
    });
    const paseo = { workspaces: { open: async () => ({ agents: { create } }) } } as never;
    await placers.dispatch(paseo, settings, { kind: "reorder", scope: "everything" }, { cwd: "/w" });
    expect(order).toEqual(["handed l1 to agent-9", "launched"]);
    // a lock the core lost (it restarted) is taken again for the agent
    order = [];
    const running = { agents: { ref: () => ({ refresh: async () => ({ agent: { status: "running", archivedAt: null } }) }) } } as never;
    locks.update.mockImplementation(async () => false);
    await placers.tend(running);
    expect(locks.take).toHaveBeenLastCalledWith(expect.objectContaining({ holder: "agent-9", scope: "everything" }));
    expect(placers.locksHeld).toEqual([{ lockId: "l2", agentId: "agent-9" }]);
  });

  it("releases the lock when the agent can't start", async () => {
    const locks = fakeLocks();
    const placers = new Placers(() => {}, locks as never);
    const create = vi.fn(async () => {
      throw new Error("no such provider");
    });
    const paseo = { workspaces: { open: async () => ({ agents: { create } }) } } as never;
    await expect(placers.dispatch(paseo, settings, { kind: "reorder", scope: "everything" }, { cwd: "/w" })).rejects.toThrow(/provider/);
    expect(locks.release).toHaveBeenCalledWith("l1");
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

  it("redraws one project icon on request, as a session on the root, on the icon model (aim-fal.60)", async () => {
    const { redrawPrompt, iconPrompt } = await import("../server/icons");
    const job = { kind: "redraw-icon" as const, id: "aim-cbcj", request: " two gears, teal and amber " };
    expect(placerPrompt(job)).toBe(
      `${iconPrompt(["aim-cbcj"])}\n\nRedraw this idea's icon, replacing the current one, following this request: two gears, teal and amber`,
    );
    expect(redrawPrompt("x", "y")).toContain("following this request: y");
    expect(placerPrompt(job, "Keep work apart.")).not.toContain("Keep work apart.");
    expect(placerTitle(job)).toBe("Icon redraw (aim-cbcj)");
    expect(jobKey(job)).toBe("icon:aim-cbcj");
    const { paseo, create } = fakePaseo(() => ({ status: "running", archivedAt: null }));
    const placers = new Placers();
    const icons = { ...settings, iconProvider: "claude/sonnet" };
    expect(await placers.dispatch(paseo, icons, job, { cwd: "/w" })).toBe("p1");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ provider: "claude/sonnet" }),
        title: "Icon redraw (aim-cbcj)",
        labels: { [PLACER_LABEL]: "icon:aim-cbcj", [NODE_LABEL]: "aim-cbcj" },
        autoArchive: true,
      }),
    );
    // One at a time per project, but another project's redraw starts
    expect(await placers.dispatch(paseo, icons, job, { cwd: "/w" })).toBeNull();
    expect(await placers.dispatch(paseo, icons, { ...job, id: "aim-fal" }, { cwd: "/w" })).toBe("p2");
  });

  it("refuses an icon agent without an icon model, even with a provider set", async () => {
    const { paseo, create } = fakePaseo(() => null);
    const job = { kind: "redraw-icon" as const, id: "a", request: "b" };
    await expect(new Placers().dispatch(paseo, { ...settings, iconProvider: "  " }, job, { cwd: "/w" })).rejects.toThrow(NO_ICON_MODEL);
    expect(create).not.toHaveBeenCalled();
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

describe("steering and standing rules (aim-fal.59)", () => {
  const RULES = "Keep work and private projects apart.";

  it("give placements and reorders the standing rules, ranked above the catalogue", () => {
    const jobs: PlacerJob[] = [{ kind: "placement", ids: ["a"] }, { kind: "reorder", scope: "everything" }];
    for (const job of jobs) {
      const prompt = placerPrompt(job, RULES);
      expect(prompt).toContain("Standing rules.");
      expect(prompt).toContain("```\n" + RULES + "\n```");
      expect(prompt).toMatch(/come before the scheme catalogue and the threshold/);
      expect(prompt).toMatch(/name in your report each rule you couldn't apply/);
      expect(placerPrompt(job)).not.toContain("Standing rules");
    }
    expect(placerPrompt({ kind: "icons", ids: ["a"] }, RULES)).not.toContain(RULES);
  });

  it("carry a reorder's steering after the rules, and fence text with backticks in it", () => {
    const prompt = placerPrompt({ kind: "reorder", scope: "idea:aim-fal", steering: "  timeline, ```left``` to right " }, RULES);
    expect(prompt.indexOf("Standing rules.")).toBeLessThan(prompt.indexOf("Steering for this rearrangement"));
    expect(prompt).toContain("````\ntimeline, ```left``` to right\n````");
    expect(placerPrompt({ kind: "reorder", scope: "everything", steering: "  " })).not.toContain("Steering");
  });

  it("at the level of areas move projects whole and rearrange nothing inside", () => {
    const prompt = placerPrompt({ kind: "reorder", scope: "everything", level: "areas" });
    expect(prompt).toContain("only areas");
    expect(prompt).toContain("`subtree: true`");
    expect(prompt).toContain("never a single node of a project");
    expect(prompt).not.toContain("pick a scheme");
    expect(placerPrompt({ kind: "reorder", scope: "everything", level: "all" })).toBe(placerPrompt({ kind: "reorder", scope: "everything" }));
  });

  it("read the rules file, with ~/ for home, and say why when they can't", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bg-rules-"));
    const file = join(dir, "rules.md");
    await writeFile(file, `\n${RULES}\n\n`);
    expect(await readStandingRules(file)).toEqual({ text: RULES });
    expect(await readStandingRules("")).toEqual({ text: null });
    expect((await readStandingRules(join(dir, "none.md"))).problem).toMatch(/can't be read \(ENOENT\); placers run without rules/);
    await writeFile(file, "  \n");
    expect((await readStandingRules(file)).problem).toMatch(/is empty/);
    expect((await readStandingRules("~/surely-no-such-file-aim-fal-59")).problem).toContain(process.env.HOME ?? "");
  });

  it("read the file anew at every placer start and log when it can't", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bg-rules-"));
    const file = join(dir, "rules.md");
    await writeFile(file, "first rule");
    const { paseo, create } = fakePaseo(() => null);
    const logs: string[] = [];
    const placers = new Placers((m) => logs.push(m));
    const withRules = { ...settings, rulesFile: file };
    await placers.dispatch(paseo, withRules, { kind: "placement", ids: ["a"] }, { cwd: "/w" });
    await writeFile(file, "second rule");
    await placers.dispatch(paseo, withRules, { kind: "reorder", scope: "everything", level: "areas", steering: "tight" }, { cwd: "/w" });
    const prompts = create.mock.calls.map((c) => (c as unknown as [{ prompt: string }])[0].prompt);
    expect(prompts[0]).toContain("first rule");
    expect(prompts[1]).toContain("second rule");
    expect(prompts[1]).toContain("tight");
    expect(logs).toEqual([]);
    await placers.dispatch(paseo, { ...settings, rulesFile: join(dir, "gone.md") }, { kind: "reorder", scope: "idea:x" }, { cwd: "/w" });
    expect(logs).toEqual([expect.stringContaining("placers run without rules")]);
    expect(create.mock.calls.length).toBe(3);
  });

  it("say Rearrange in the reorder prompts (aim-fal.72)", () => {
    expect(placerPrompt({ kind: "reorder", scope: "everything" })).toMatch(/^Rearrange the layout of the whole graph/);
    expect(placerPrompt({ kind: "reorder", scope: "everything", steering: "x" }, RULES)).not.toMatch(/reorder/i);
  });

  it("composed prompts, for the report", () => {
    if (!process.env.SHOW_PROMPTS) return;
    console.log(placerPrompt({ kind: "placement", ids: ["aim-1"] }, RULES));
    console.log("\n=====\n");
    console.log(placerPrompt({ kind: "reorder", scope: "everything", level: "areas", steering: "Shared between work and private." }, RULES));
    console.log("\n=====\n");
    console.log(
      placerPrompt(
        {
          kind: "reorder",
          scope: "idea:aim-0bsd1",
          restructure: true,
          steering: "This one 100% had an order. Which means dependencies. Before reordering. Figure out the order, *and then* rearrange.",
          store: { dir: "/home/anders/Workspace/agent/agent-beads" },
        },
        RULES,
      ),
    );
  });
});

describe("Allow restructure (aim-fal.72)", () => {
  const RULES = "Keep work and private projects apart.";
  const job = (over: Partial<Extract<PlacerJob, { kind: "reorder" }>> = {}): PlacerJob => ({ kind: "reorder", scope: "idea:aim-fal", ...over });

  it("leaves the prompt unticked as it was: nothing changes in br", () => {
    for (const level of ["all", "areas"] as const) {
      const plain = placerPrompt(job({ level, steering: "s" }), RULES);
      expect(placerPrompt(job({ level, steering: "s", restructure: false }), RULES)).toBe(plain);
      // a store without the box ticked changes nothing either
      expect(placerPrompt(job({ level, steering: "s", store: { db: "/x.db" } }), RULES)).toBe(plain);
      expect(plain).toContain("don't change the issues themselves");
      expect(plain).not.toMatch(/\bbr\b|restructure/);
    }
  });

  it("puts the structure first, with what it may and may not do in br", () => {
    for (const level of ["all", "areas"] as const) {
      const prompt = placerPrompt(job({ level, restructure: true }), RULES);
      expect(prompt).toMatch(/^Allow restructure: before you lay anything out, fix the structure of aim-fal and its descendants in br/);
      expect(prompt.indexOf("Allow restructure")).toBeLessThan(prompt.indexOf(level === "all" ? "Rearrange the layout" : "Rearrange the areas"));
      expect(prompt).toContain(`layout_read with {"subtree": "aim-fal"}`);
      expect(prompt).toContain("`br dep add <issue> <depends-on> --type blocks|related`");
      expect(prompt).toContain("`br dep remove");
      expect(prompt).toContain("First step, before you add anything: review the existing edges of aim-fal and its descendants and remove those that don't hold");
      expect(prompt).toContain("A→C that A→B→C already implies");
      expect(prompt).toContain("an edge to a \"moved to\" note where a direct edge to its target exists");
      expect(prompt).toMatch(/Each removal goes in the report with its reason and the command that undoes it/);
      expect(prompt.indexOf("First step")).toBeLessThan(prompt.indexOf("You may add and remove"));
      expect(prompt).toContain("`br create --type epic`");
      expect(prompt).toContain("`br update <id> --parent <epic>`");
      expect(prompt).toContain("`--actor claude` on every command that writes");
      expect(prompt).toContain("Issues keep their text: never close, delete or reopen an issue");
      expect(prompt).toMatch(/never change the title, description, status, priority, assignee or labels/);
      expect(prompt).toContain("following the steering and the standing rules");
      expect(prompt).toContain("change nothing in br beyond the structure above");
      expect(prompt).not.toContain("don't change the issues themselves");
      expect(prompt).toMatch(/Begin your report with every change you made in br, one per line: .*the br command that undoes it/);
      // the rules and the steering still come after the job
      expect(prompt.indexOf("Allow restructure")).toBeLessThan(prompt.indexOf("Standing rules."));
    }
  });

  it("names the store: the database setting first, else the core's workspace", () => {
    expect(placerPrompt(job({ restructure: true, store: { db: "/d/beads.db", dir: "/w" } }))).toContain("pass `--db /d/beads.db` to every br command");
    const inDir = placerPrompt(job({ restructure: true, store: { db: " ", dir: "/w" } }));
    expect(inDir).toContain("run br there (`cd /w` first)");
    expect(inDir).not.toContain("--db");
    expect(placerPrompt(job({ restructure: true }))).toContain("Run br as it finds the store on its own.");
  });

  it("scopes the structure like the layout", () => {
    expect(placerPrompt(job({ scope: "repo:o/x", restructure: true }))).toContain(`fix the structure of the part of the graph that belongs to o/x in br`);
    expect(placerPrompt(job({ scope: "everything", restructure: true }))).toContain(`layout_read with {"all": true} lists the issues`);
  });

  it("starts through the same job key and label as a plain rearrangement", async () => {
    expect(jobKey(job({ restructure: true }))).toBe("reorder:idea:aim-fal");
    const { paseo, create } = fakePaseo(() => null);
    const placers = new Placers();
    await placers.dispatch(paseo, settings, job({ restructure: true, store: { dir: "/w" } }), { cwd: "/w" });
    const options = (create.mock.calls[0] as unknown as [{ prompt: string; labels: Record<string, string> }])[0];
    expect(options.labels).toEqual({ "beads-graph.placer": "reorder:idea:aim-fal" });
    expect(options.prompt).toContain("Allow restructure");
  });
});
