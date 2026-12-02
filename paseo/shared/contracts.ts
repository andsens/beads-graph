import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The agent label that records which node an agent works on (docs/contracts.md, section 5). The
 * value is the issue ID. A label, not metadata: the CLI and the MCP tools can set labels too.
 */
export const NODE_LABEL = "beads-graph.nodeId";

/**
 * The agent label of a placer (docs/contracts.md, section 4): `placement` for one that places
 * new nodes, `reorder:<scope>` for a reorder. Placers and agents on nodes get the core's MCP
 * server under {@link MCP_SERVER}.
 */
export const PLACER_LABEL = "beads-graph.placer";

/** The name the core's MCP server (contract section 6) goes by in the agents the plugin equips. */
export const MCP_SERVER = "beads-graph";

/** Session states of docs/contracts.md, section 4. */
export const SessionStateSchema = z.enum(["running", "waiting", "idle", "failed", "done"]);
export type SessionState = z.infer<typeof SessionStateSchema>;

/** One option of a question (contract section 4, prompts). */
export const PromptOptionSchema = z.object({ label: z.string(), description: z.string().optional() });

/** One question of a question prompt. `other`: a typed answer is taken besides the options. */
export const PromptQuestionSchema = z.object({
  question: z.string(),
  header: z.string().optional(),
  options: z.array(PromptOptionSchema),
  multiSelect: z.boolean().optional(),
  other: z.boolean().optional(),
});

/** A named answer the harness offers (Paseo: a plan approval's actions). */
export const PromptActionSchema = z.object({
  id: z.string(),
  label: z.string(),
  behavior: z.enum(["allow", "deny"]),
});

/**
 * What a waiting session asks, structured so the view can answer it (aim-fal.53): a pending
 * permission of Paseo, by its request ID. `text` is the plain-text form `questions` carries.
 */
export const PromptSchema = z.object({
  id: z.string(),
  kind: z.enum(["question", "tool", "plan", "other"]),
  text: z.string(),
  questions: z.array(PromptQuestionSchema).optional(),
  actions: z.array(PromptActionSchema).optional(),
});
export type Prompt = z.infer<typeof PromptSchema>;

/** A session object of docs/contracts.md, section 4. */
export const SessionSchema = z.object({
  id: z.string(),
  nodeId: z.string(),
  title: z.string(),
  state: SessionStateSchema,
  harness: z.string(),
  where: z.string(),
  /** The agent's last update in Paseo, RFC 3339. */
  updatedAt: z.string(),
  /** While waiting: what the session asks, one entry per pending question or permission. */
  questions: z.array(z.string()).optional(),
  /** While waiting: the same, structured and answerable, one per pending permission. */
  prompts: z.array(PromptSchema).optional(),
  /** When failed: the error Paseo reports (the agent's lastError). */
  error: z.string().optional(),
});
export type Session = z.infer<typeof SessionSchema>;

/**
 * The current sessions on nodes and the IDs of the placers that still work (contract section 4):
 * one event right away, then one on every change.
 */
export const sessionsSubscription = defineSubscription({
  name: "sessions.watch",
  input: z.object({}),
  event: z.object({ sessions: z.array(SessionSchema), placers: z.array(z.string()).default([]) }),
});

/**
 * Start an agent on a node. The agent opens in `workspaceId` when given, otherwise in a new
 * workspace for `cwd`. One of the two is needed: the view only knows the node.
 */
export const startSessionRpc = defineRpc({
  name: "sessions.start",
  input: z.object({
    nodeId: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
    /** aim-fal.87: the model picked for this start, `provider/model`; without it the settings' provider. */
    model: z.string().min(1).optional(),
    /** aim-fal.87: the effort picked for this start, a thinking option ID of the model's provider. */
    effort: z.string().min(1).optional(),
  }),
  output: z.object({ sessionId: z.string() }),
});

/** One effort a model takes: a thinking option of its provider (aim-fal.87). */
export const EffortChoiceSchema = z.object({ id: z.string(), label: z.string() });

/** A model a start can use (aim-fal.87): `provider/model`, its label, its efforts and the default one. */
export const ModelChoiceSchema = z.object({
  id: z.string(),
  label: z.string(),
  efforts: z.array(EffortChoiceSchema),
  defaultEffort: z.string().optional(),
});
export type ModelChoice = z.infer<typeof ModelChoiceSchema>;

/**
 * The models a start can pick from (aim-fal.87): those of Paseo's ready providers, and the
 * settings' provider as the model a start uses without a suggestion.
 */
export const ModelCatalogSchema = z.object({
  models: z.array(ModelChoiceSchema),
  defaultModel: z.string().optional(),
});
export type ModelCatalog = z.infer<typeof ModelCatalogSchema>;

export const modelsRpc = defineRpc({
  name: "sessions.models",
  input: z.object({}),
  output: ModelCatalogSchema,
});

/**
 * Start a placer that reorders the layout of a scope (`everything`, `repo:<owner>/<name>`,
 * `idea:<id>`). It opens in `workspaceId` when given, otherwise for `cwd`. Answers null for the
 * session when a reorder of the same scope still runs.
 */
export const reorderRpc = defineRpc({
  name: "layout.reorder",
  input: z.object({
    scope: z.string().min(1),
    /** aim-fal.59: `all` (the default) may move every node; `areas` moves projects whole. */
    level: z.enum(["all", "areas"]).optional(),
    /** aim-fal.59: free text from the user for this reorder's placer. */
    steering: z.string().optional(),
    /**
     * aim-fal.72, Allow restructure: the placer may first change the structure of the scope in br
     * (blocks and related dependencies, new epics as bases, re-parenting), then lays it out.
     */
    restructure: z.boolean().optional(),
    workspaceId: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
  }),
  output: z.object({ sessionId: z.string().nullable() }),
});

/**
 * Start an agent that archives finished work in a scope (aim-fal.83.1, Auto-archive): whole
 * projects or epics, by its own judgement, through the core's graph_archive tool. Same scopes and
 * where as a reorder. Answers null for the session when one for the same scope still runs.
 */
export const autoArchiveRpc = defineRpc({
  name: "graph.auto-archive",
  input: z.object({
    scope: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
  }),
  output: z.object({ sessionId: z.string().nullable() }),
});

/**
 * Redraw the icon of a project (aim-fal.60): one icon agent for that project root, with the job
 * prompt and the user's request, on the Icon model setting. Refuses with an error saying so when
 * that setting is empty. Answers null for the session when a redraw of that icon still runs.
 */
export const changeIconRpc = defineRpc({
  name: "icons.change",
  input: z.object({ nodeId: z.string().min(1), text: z.string().min(1) }),
  output: z.object({ sessionId: z.string().nullable() }),
});

/** Send a message to an agent (steering). */
export const sendMessageRpc = defineRpc({
  name: "sessions.send",
  input: z.object({ sessionId: z.string().min(1), text: z.string().min(1) }),
  output: z.object({}),
});

/**
 * The view's answer to a prompt (contract section 4, `answer`): allow with the answers to its
 * questions (keyed by question text), allow or deny a permission, or pick one of its actions.
 */
export const AnswerSchema = z.object({
  sessionId: z.string().min(1),
  promptId: z.string().min(1),
  behavior: z.enum(["allow", "deny"]),
  answers: z.record(z.string(), z.string()).optional(),
  actionId: z.string().min(1).optional(),
});
export type Answer = z.infer<typeof AnswerSchema>;

/** Answers a pending permission of a session (aim-fal.53). */
export const answerRpc = defineRpc({
  name: "sessions.answer",
  input: AnswerSchema,
  output: z.object({}),
});

/**
 * Host settings. `provider` (`provider/model`) and `modeId` say which agent a start launches;
 * starting is offered only once `provider` is set. `binary` (empty: the plugin's default) and `db`
 * say how the plugin server starts `beads-graph serve`; `viewUrl`, when set, is a view served elsewhere (`serve --dev`, say)
 * that the plugin embeds instead of starting its own. `autoPlace` turns automatic placement on.
 * `filingSkill` appends the skill for filing issues to every interactive agent's system prompt.
 * `iconProvider` (`provider/model`, a small model) makes project icons; empty, none are made.
 * `me` is the assignee whose open issues the view marks as waiting on you; empty, none are.
 */
export const bridgeSettings = defineSettings({
  id: "bridge",
  scope: "host",
  version: 1,
  schema: z.object({
    provider: z.string().default(""),
    // Sessions and placers start in Paseo's auto mode (a classifier reviews
    // permission prompts), so a placer can work unattended
    modeId: z.string().default("auto"),
    viewUrl: z.string().default(""),
    binary: z.string().default(""),
    db: z.string().default(""),
    /**
     * Automatic placement: on, new nodes land beside their parent and a placer
     * starts for each batch; off (the default), they wait in the core's to-be-placed area for a
     * Reorder or a placer started by hand, and no agent starts on its own.
     */
    autoPlace: z.boolean().default(false),
    /** The skill for filing issues in agents' system prompts (a setting, on by default). */
    filingSkill: z.boolean().default(true),
    /**
     * Project icons (aim-fal.46): the small model that draws them, `provider/model`. Empty (the
     * default): no icon agent starts.
     */
    iconProvider: z.string().default(""),
    /**
     * Standing rules (aim-fal.59): the path of a text file (`~/` for the home directory) with
     * arranging preferences that every placer gets, placements and reorders alike. A file so
     * the rules can sync, through a repo for instance. Read on every placer
     * start; empty, missing or unreadable: placers run without rules and the log says so.
     */
    rulesFile: z.string().default(""),
    /** The assignee the view treats as the user (`me`, contract section 3). Empty: no node waits on anyone. */
    me: z.string().default(""),
  }),
});
export type BridgeSettings = z.infer<typeof bridgeSettings.schema>;

/** What the settings screen shows about the standing rules file (aim-fal.59). */
export const rulesStatusRpc = defineRpc({
  name: "rules.status",
  input: z.object({ path: z.string() }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});
