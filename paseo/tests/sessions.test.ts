import { describe, expect, it, vi } from "vitest";
import {
  type AgentEvents,
  agentConfig,
  modelCatalog,
  firstPrompt,
  followSessions,
  sendMessage,
  startSession,
  watchAgents,
} from "../server/bridge";
import { type AgentLike, SessionIndex, nodeIdOf, permissionResponse, sessionState, toPrompt, toSession } from "../server/sessions";
import { NODE_LABEL, PLACER_LABEL } from "../shared/contracts";

function agent(overrides: Partial<AgentLike> = {}): AgentLike {
  return {
    id: "a1",
    title: "aim-fal.4: bridge",
    updatedAt: "2026-11-28T18:35:12.345Z",
    status: "idle",
    labels: { [NODE_LABEL]: "aim-fal.4" },
    pendingPermissions: [],
    ...overrides,
  };
}

describe("nodeIdOf", () => {
  it("reads the node ID from the agent label", () => {
    expect(nodeIdOf(agent())).toBe("aim-fal.4");
    expect(nodeIdOf(agent({ labels: { [NODE_LABEL]: "  aim-x " } }))).toBe("aim-x");
  });

  it("is null without one", () => {
    expect(nodeIdOf(agent({ labels: undefined }))).toBeNull();
    expect(nodeIdOf(agent({ labels: {} }))).toBeNull();
    expect(nodeIdOf(agent({ labels: { [NODE_LABEL]: "" } }))).toBeNull();
  });
});

describe("sessionState", () => {
  it.each<[string, Partial<AgentLike>, string]>([
    ["running", { status: "running" }, "running"],
    ["initializing", { status: "initializing" }, "running"],
    ["background work", { status: "idle", backgroundWork: { runningCount: 1 } }, "running"],
    ["pending permission", { status: "running", pendingPermissions: [{}] }, "waiting"],
    ["permission attention", { attentionReason: "permission", requiresAttention: true }, "waiting"],
    ["error status", { status: "error" }, "failed"],
    ["unread error", { requiresAttention: true, attentionReason: "error" }, "failed"],
    ["idle", { status: "idle" }, "idle"],
    ["finished, unread", { requiresAttention: true, attentionReason: "finished" }, "idle"],
    ["closed", { status: "closed" }, "done"],
    ["archived", { status: "running", archivedAt: "2026-11-28T18:00:00Z" }, "done"],
  ])("%s", (_name, overrides, state) => {
    expect(sessionState(agent(overrides))).toBe(state);
  });
});

describe("toSession", () => {
  it("gives the contract's session object", () => {
    expect(toSession(agent({ status: "running" }), "desktop")).toEqual({
      id: "a1",
      nodeId: "aim-fal.4",
      title: "aim-fal.4: bridge",
      state: "running",
      harness: "paseo",
      where: "desktop",
      updatedAt: "2026-11-28T18:35:12.345Z",
    });
  });

  it("carries the questions of a waiting session", () => {
    const ask = { kind: "question", name: "AskUserQuestion", input: { questions: [{ question: "Deploy now?" }, { question: " Which branch? " }] } };
    const tool = { kind: "tool", name: "Bash", title: "Run nix flake check", description: "Run nix flake check" };
    const s = toSession(agent({ status: "running", pendingPermissions: [ask, tool] }), "d");
    expect(s?.state).toBe("waiting");
    expect(s?.questions).toEqual(["Deploy now?", "Which branch?", "Run nix flake check"]);
    expect(s?.error).toBeUndefined();
  });

  it("carries the error of a failed session, and nothing for other states", () => {
    expect(toSession(agent({ status: "error", lastError: " 529 Overloaded " }), "d")?.error).toBe("529 Overloaded");
    const running = toSession(agent({ status: "running", lastError: "old" }), "d");
    expect(running?.error).toBeUndefined();
    expect(running?.questions).toBeUndefined();
  });

  it("falls back to the node ID as title, and is null for agents on no node", () => {
    expect(toSession(agent({ title: null }), "d")?.title).toBe("aim-fal.4");
    expect(toSession(agent({ labels: {} }), "d")).toBeNull();
  });
});

describe("SessionIndex", () => {
  it("keeps agents on nodes, ordered, and says when the list changed", () => {
    const index = new SessionIndex("d");
    expect(
      index.replace([
        agent({ id: "b", labels: { [NODE_LABEL]: "n2" } }),
        agent({ id: "a", labels: { [NODE_LABEL]: "n2" } }),
        agent({ id: "c", labels: { [NODE_LABEL]: "n1" } }),
        agent({ id: "x", labels: {} }),
      ]),
    ).toBe(true);
    expect(index.sessions().map((s) => s.id)).toEqual(["c", "a", "b"]);
    expect(index.upsert(agent({ id: "x", labels: {} }))).toBe(false);
    expect(index.upsert(agent({ id: "c", labels: { [NODE_LABEL]: "n1" } }))).toBe(false);
    expect(
      index.upsert(agent({ id: "c", status: "running", labels: { [NODE_LABEL]: "n1" } })),
    ).toBe(true);
    expect(index.upsert(agent({ id: "c", labels: {} }))).toBe(true);
    expect(index.sessions().map((s) => s.id)).toEqual(["a", "b"]);
    expect(index.remove("a")).toBe(true);
    expect(index.remove("a")).toBe(false);
  });
});

describe("followSessions", () => {
  it("pushes the first list even when empty, then only changes", () => {
    let events!: AgentEvents;
    const push = vi.fn();
    followSessions((e) => ((events = e), async () => {}), "d", push);
    events.upsert(agent()); // before the first list: dropped
    expect(push).not.toHaveBeenCalled();
    events.replace([]);
    expect(push).toHaveBeenLastCalledWith([], []);
    events.upsert(agent({ id: "z", labels: {} }));
    expect(push).toHaveBeenCalledTimes(1);
    events.upsert(agent({ status: "running" }));
    expect(push).toHaveBeenCalledTimes(2);
    expect(push.mock.lastCall![0][0]).toMatchObject({ id: "a1", state: "running" });
    events.remove("a1");
    expect(push).toHaveBeenLastCalledWith([], []);
  });

  it("pushes the running placers, and again when one finishes", () => {
    let events!: AgentEvents;
    const push = vi.fn();
    followSessions((e) => ((events = e), async () => {}), "d", push);
    const placer = (over: Partial<AgentLike>) => agent({ id: "p1", labels: { [PLACER_LABEL]: "reorder:everything" }, ...over });
    events.replace([placer({ status: "running" })]);
    expect(push).toHaveBeenLastCalledWith([], ["p1"]);
    events.upsert(placer({ status: "running", updatedAt: "later" }));
    expect(push).toHaveBeenCalledTimes(1);
    events.upsert(placer({ status: "idle" }));
    expect(push).toHaveBeenLastCalledWith([], []);
    events.upsert(placer({ status: "running" }));
    events.upsert(placer({ status: "running", archivedAt: "2026-11-29T12:00:00Z" }));
    expect(push).toHaveBeenLastCalledWith([], []);
    expect(push).toHaveBeenCalledTimes(4);
  });
});

/** A fake of the parts of the Paseo SDK the bridge uses. */
function fakePaseo(pages: AgentLike[][]) {
  let observer: {
    snapshot(s: unknown): void;
    update(m: unknown): void;
    error?(e: unknown): void;
  } | null = null;
  const release = vi.fn(async () => {});
  const page = (i: number) => ({
    entries: pages[i]!.map((a) => ({ agent: a })),
    pageInfo: { hasMore: i + 1 < pages.length, nextCursor: i + 1 < pages.length ? `c${i + 1}` : null },
  });
  const list = vi.fn(async (options: { page?: { cursor?: string }; subscribe?: object }) => {
    const i = options.page?.cursor ? Number(options.page.cursor.slice(1)) : 0;
    return {
      ...page(i),
      subscription: options.subscribe
        ? {
            subscribe: (o: typeof observer) => {
              observer = o;
              return () => (observer = null);
            },
            release,
          }
        : undefined,
    };
  });
  const create = vi.fn(async () => ({ id: "new-agent" }));
  const workspaceCreate = vi.fn(async () => ({ id: "ws-agent" }));
  const send = vi.fn(async () => {});
  const open = vi.fn(async (_cwd: string) => ({ agents: { create: workspaceCreate } }));
  const paseo = {
    agents: { list, create, ref: vi.fn(() => ({ send })) },
    workspaces: { ref: vi.fn(() => ({ agents: { create: workspaceCreate } })), open },
  };
  return {
    paseo: paseo as never,
    list,
    create,
    workspaceCreate,
    open,
    send,
    release,
    observer: () => observer,
    page,
  };
}

describe("watchAgents", () => {
  it("loads every page with archived agents, follows updates, reloads on snapshot, releases on stop", async () => {
    const one = agent({ id: "a" });
    const two = agent({ id: "b" });
    const fake = fakePaseo([[one], [two]]);
    const events = { replace: vi.fn(), upsert: vi.fn(), remove: vi.fn(), error: vi.fn() };
    const stop = watchAgents(fake.paseo, events);
    await vi.waitFor(() => expect(events.replace).toHaveBeenCalledWith([one, two]));
    const filter = { includeArchived: true };
    expect(fake.list).toHaveBeenCalledWith({ subscribe: {}, filter, page: { limit: 200 } });
    expect(fake.list).toHaveBeenCalledWith({ filter, page: { limit: 200, cursor: "c1" } });

    fake.observer()!.update({ type: "agent_update", payload: { kind: "upsert", agent: two } });
    fake.observer()!.update({ type: "agent_update", payload: { kind: "remove", agentId: "a" } });
    fake.observer()!.update({ type: "agent_stream", payload: {} });
    expect(events.upsert).toHaveBeenCalledWith(two);
    expect(events.remove).toHaveBeenCalledWith("a");

    events.replace.mockClear();
    fake.observer()!.snapshot(fake.page(0));
    await vi.waitFor(() => expect(events.replace).toHaveBeenCalledWith([one, two]));

    await stop();
    expect(fake.release).toHaveBeenCalled();
    expect(fake.observer()).toBeNull();
    expect(events.error).not.toHaveBeenCalled();
  });

  it("reports a failed list", async () => {
    const fake = fakePaseo([[]]);
    fake.list.mockRejectedValueOnce(new Error("offline"));
    const events = { replace: vi.fn(), upsert: vi.fn(), remove: vi.fn(), error: vi.fn() };
    watchAgents(fake.paseo, events);
    await vi.waitFor(() => expect(events.error).toHaveBeenCalled());
  });
});

describe("startSession", () => {
  const settings = { provider: "claude/opus", modeId: "", viewUrl: "", binary: "", db: "", autoPlace: false, filingSkill: true, iconProvider: "", rulesFile: "", me: "" };

  it("starts in a workspace with the node in its label and a first prompt", async () => {
    const fake = fakePaseo([[]]);
    const id = await startSession(fake.paseo, settings, { nodeId: "aim-fal.4", workspaceId: "w1" });
    expect(id).toBe("ws-agent");
    expect(fake.workspaceCreate).toHaveBeenCalledWith({
      config: { provider: "claude/opus" },
      title: "aim-fal.4",
      prompt: firstPrompt("aim-fal.4"),
      labels: { [NODE_LABEL]: "aim-fal.4" },
    });
    expect(firstPrompt("aim-fal.4")).toContain("br show aim-fal.4");
    expect(firstPrompt("aim-fal.4")).not.toContain("<id>");
  });

  it("titles the agent with the issue title and the ID", async () => {
    const fake = fakePaseo([[]]);
    await startSession(fake.paseo, settings, { nodeId: "aim-fal.34", title: "Show where a placer is looking", workspaceId: "w1" });
    expect(fake.workspaceCreate).toHaveBeenCalledWith(expect.objectContaining({ title: "Show where a placer is looking (aim-fal.34)" }));
  });

  it("starts in the workspace of a directory, opened rather than made anew, with the mode", async () => {
    const fake = fakePaseo([[]]);
    await startSession(fake.paseo, { ...settings, modeId: "bypassPermissions" }, {
      nodeId: "n",
      cwd: "/repo",
    });
    expect(fake.open).toHaveBeenCalledWith("/repo");
    expect(fake.create).not.toHaveBeenCalled();
    expect(fake.workspaceCreate).toHaveBeenCalledWith(
      expect.objectContaining({ config: { provider: "claude/opus", modeId: "bypassPermissions" } }),
    );
  });

  it("starts on the model and effort picked for it (aim-fal.87)", async () => {
    const fake = fakePaseo([[]]);
    await startSession(fake.paseo, settings, { nodeId: "n", workspaceId: "w1", model: "claude/haiku", effort: "low" });
    expect(fake.workspaceCreate).toHaveBeenCalledWith(expect.objectContaining({ config: { provider: "claude/haiku", thinkingOptionId: "low" } }));
  });

  it("refuses without a provider or a place", async () => {
    const fake = fakePaseo([[]]);
    await expect(
      startSession(fake.paseo, { ...settings, provider: " " }, { nodeId: "n", cwd: "/r" }),
    ).rejects.toThrow(/provider/);
    await expect(startSession(fake.paseo, settings, { nodeId: "n" })).rejects.toThrow(/workspace/);
  });
});

describe("sendMessage", () => {
  it("sends to the agent", async () => {
    const fake = fakePaseo([[]]);
    await sendMessage(fake.paseo, "a1", "status?");
    expect(fake.send).toHaveBeenCalledWith("status?");
  });
});

describe("agentConfig", () => {
  const base = { provider: "", modeId: "", viewUrl: "", binary: "", db: "", autoPlace: false, filingSkill: true, iconProvider: "", rulesFile: "", me: "" };
  it("passes provider/model whole, as the SDK splits it", () => {
    expect(agentConfig({ ...base, provider: " claude/claude-sonnet-5-5 " })).toEqual({ provider: "claude/claude-sonnet-5-5" });
    expect(agentConfig({ ...base, provider: "codex/gpt", modeId: "auto" })).toEqual({ provider: "codex/gpt", modeId: "auto" });
    expect(() => agentConfig(base)).toThrow(/provider/);
    expect(() => agentConfig({ ...base, provider: "claude" })).toThrow(/provider\/model/);
  });

  it("takes a picked model and effort over the settings (aim-fal.87)", () => {
    const set = { ...base, provider: "claude/claude-sonnet-5-5", modeId: "auto" };
    expect(agentConfig(set, {})).toEqual({ provider: "claude/claude-sonnet-5-5", modeId: "auto" });
    expect(agentConfig(set, { model: "claude/claude-opus-5-5", effort: "high" })).toEqual({ provider: "claude/claude-opus-5-5", modeId: "auto", thinkingOptionId: "high" });
    expect(agentConfig(set, { effort: "low" })).toEqual({ provider: "claude/claude-sonnet-5-5", modeId: "auto", thinkingOptionId: "low" });
    // the settings' mode belongs to the settings' provider
    expect(agentConfig(set, { model: "codex/gpt-5" })).toEqual({ provider: "codex/gpt-5" });
    // a pick works without a provider in the settings, but must be provider/model
    expect(agentConfig(base, { model: "claude/claude-haiku-5-5" })).toEqual({ provider: "claude/claude-haiku-5-5" });
    expect(() => agentConfig(set, { model: "opus" })).toThrow(/provider\/model/);
  });
});

describe("modelCatalog (aim-fal.87)", () => {
  const settings = { provider: " claude/claude-sonnet-5-5 ", modeId: "", viewUrl: "", binary: "", db: "", autoPlace: false, filingSkill: true, iconProvider: "", rulesFile: "", me: "" };
  const opus = {
    provider: "claude",
    id: "claude-opus-5-5",
    label: "Opus 5.5",
    thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium", isDefault: true }],
    defaultThinkingOptionId: "medium",
  };
  it("lists the selectable models of ready, enabled providers with their efforts", () => {
    const catalog = modelCatalog(
      [
        { provider: "claude", status: "ready", label: "Claude", models: [opus, { provider: "claude", id: "hidden", label: "Hidden", isSelectable: false }] },
        { provider: "codex", status: "unavailable", models: [{ provider: "codex", id: "gpt", label: "GPT" }] },
        { provider: "pi", status: "ready", enabled: false, models: [{ provider: "pi", id: "x", label: "X" }] },
      ],
      settings,
    );
    expect(catalog).toEqual({
      models: [{ id: "claude/claude-opus-5-5", label: "Opus 5.5", efforts: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }], defaultEffort: "medium" }],
      defaultModel: "claude/claude-sonnet-5-5",
    });
  });
  it("names the provider when several are ready, and takes the default effort from the options", () => {
    const catalog = modelCatalog(
      [
        { provider: "claude", status: "ready", label: "Claude", models: [{ ...opus, defaultThinkingOptionId: undefined }] },
        { provider: "codex", status: "ready", models: [{ provider: "codex", id: "gpt", label: "GPT" }] },
      ],
      { ...settings, provider: "" },
    );
    expect(catalog.models.map((m) => m.label)).toEqual(["Claude: Opus 5.5", "codex: GPT"]);
    expect(catalog.models[0]!.defaultEffort).toBe("medium");
    expect(catalog.models[1]).toEqual({ id: "codex/gpt", label: "codex: GPT", efforts: [] });
    expect(catalog.defaultModel).toBeUndefined();
  });
});

describe("prompts (aim-fal.53)", () => {
  const ask = {
    id: "perm-1",
    kind: "question",
    name: "AskUserQuestion",
    input: {
      questions: [
        {
          question: "Which branch?",
          header: "Branch",
          options: [{ label: "main", description: "the default" }, { label: "dev" }, { nope: 1 }],
          allowOther: true,
        },
        { question: "Which checks?", options: [{ label: "fmt" }, { label: "test" }], multiSelect: true },
        { question: "Anything else?" },
        { header: "no question" },
      ],
    },
  };
  const tool = { id: "perm-2", kind: "tool", name: "Bash", title: "Run nix flake check" };
  const plan = {
    id: "perm-3",
    kind: "plan",
    name: "ExitPlanMode",
    title: "Plan",
    actions: [
      { id: "implement", label: "Implement", behavior: "allow" },
      { id: "reject", label: "Reject", behavior: "deny" },
      { id: "", label: "broken", behavior: "allow" },
    ],
  };

  it("carries the questions with their options", () => {
    expect(toPrompt(ask)).toEqual({
      id: "perm-1",
      kind: "question",
      text: "Which branch?\nWhich checks?\nAnything else?",
      questions: [
        {
          question: "Which branch?",
          header: "Branch",
          options: [{ label: "main", description: "the default" }, { label: "dev" }],
          other: true,
        },
        { question: "Which checks?", options: [{ label: "fmt" }, { label: "test" }], multiSelect: true },
        { question: "Anything else?", options: [], other: true },
      ],
    });
  });

  it("names the tool and its command when a permission has no title", () => {
    const bash = { id: "p", kind: "tool", name: "Bash", description: "This command requires approval", input: { command: "echo answered" } };
    expect(toPrompt(bash)?.text).toBe("Bash: echo answered");
    expect(toPrompt({ id: "p", kind: "tool", name: "Bash", description: "This command requires approval" })?.text).toBe("This command requires approval");
  });

  it("carries a tool permission and the actions of a plan", () => {
    expect(toPrompt(tool)).toEqual({ id: "perm-2", kind: "tool", text: "Run nix flake check" });
    expect(toPrompt(plan)?.actions).toEqual([
      { id: "implement", label: "Implement", behavior: "allow" },
      { id: "reject", label: "Reject", behavior: "deny" },
    ]);
    expect(toPrompt({ kind: "mode", id: "m" })?.kind).toBe("other");
    expect(toPrompt({ kind: "tool", name: "Bash" })).toBeNull();
  });

  it("puts the prompts on a waiting session", () => {
    const s = toSession(agent({ status: "running", pendingPermissions: [ask, tool] }), "d");
    expect(s?.prompts?.map((p) => p.id)).toEqual(["perm-1", "perm-2"]);
    expect(toSession(agent({ status: "running" }), "d")?.prompts).toBeUndefined();
  });

  it("answers in Paseo's permission response shape", () => {
    const base = { sessionId: "a", promptId: "perm-1" };
    expect(permissionResponse({ ...base, behavior: "allow", answers: { "Which branch?": "main", "Anything else?": " " } })).toEqual({
      behavior: "allow",
      updatedInput: { answers: { "Which branch?": "main" } },
    });
    expect(permissionResponse({ ...base, behavior: "allow" })).toEqual({ behavior: "allow" });
    expect(permissionResponse({ ...base, behavior: "deny" })).toEqual({ behavior: "deny" });
    expect(permissionResponse({ ...base, behavior: "allow", actionId: "implement" })).toEqual({
      behavior: "allow",
      selectedActionId: "implement",
    });
  });
});
