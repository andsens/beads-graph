import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The agent label that records which node an agent works on (docs/contracts.md, section 5). The
 * value is the issue ID. A label, not metadata: the CLI and the MCP tools can set labels too.
 */
export const NODE_LABEL = "beads-graph.nodeId";

/** Session states of docs/contracts.md, section 4. */
export const SessionStateSchema = z.enum(["running", "waiting", "idle", "failed", "done"]);
export type SessionState = z.infer<typeof SessionStateSchema>;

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
});
export type Session = z.infer<typeof SessionSchema>;

/** The current sessions on nodes: one event right away, then one on every change. */
export const sessionsSubscription = defineSubscription({
  name: "sessions.watch",
  input: z.object({}),
  event: z.object({ sessions: z.array(SessionSchema) }),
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
  }),
  output: z.object({ sessionId: z.string() }),
});

/** Send a message to an agent (steering). */
export const sendMessageRpc = defineRpc({
  name: "sessions.send",
  input: z.object({ sessionId: z.string().min(1), text: z.string().min(1) }),
  output: z.object({}),
});

/**
 * Host settings. `provider` (`provider/model`) and `modeId` say which agent a start launches;
 * starting is offered only once `provider` is set. `binary` (empty: the plugin's default) and `db`
 * say how the plugin server starts `beads-graph serve`; `viewUrl`, when set, is a view served elsewhere (`serve --dev`, say)
 * that the plugin embeds instead of starting its own.
 */
export const bridgeSettings = defineSettings({
  id: "bridge",
  scope: "host",
  version: 1,
  schema: z.object({
    provider: z.string().default(""),
    modeId: z.string().default(""),
    viewUrl: z.string().default(""),
    binary: z.string().default(""),
    db: z.string().default(""),
  }),
});
export type BridgeSettings = z.infer<typeof bridgeSettings.schema>;
