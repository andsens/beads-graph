import { NODE_LABEL, PLACER_LABEL, type Session, type SessionState } from "../shared/contracts";

/**
 * The fields of a Paseo agent snapshot (AgentSnapshotPayload in @getpaseo/protocol 0.18.0) that
 * the mapping reads. Structural, so tests build agents without the SDK.
 */
export interface AgentLike {
  id: string;
  title: string | null;
  updatedAt: string;
  status: "initializing" | "idle" | "running" | "error" | "closed";
  labels?: Record<string, string>;
  pendingPermissions: readonly PermissionLike[];
  lastError?: string;
  requiresAttention?: boolean;
  attentionReason?: "finished" | "error" | "permission" | null;
  archivedAt?: string | null;
  backgroundWork?: { runningCount?: number; count?: number };
}

/** The fields of a pending permission (AgentPermissionRequestPayload in @getpaseo/protocol 0.18.0) the mapping reads. */
export interface PermissionLike {
  name?: string;
  kind?: string;
  title?: string;
  description?: string;
  input?: Record<string, unknown>;
}

/**
 * What a pending permission asks, as plain text (aim-fal.36): the questions of a question prompt
 * (`input.questions[].question`, as Claude's AskUserQuestion sends them, or `input.question`),
 * else its title and description, as Paseo's own notification builds them, else its tool name.
 */
export function permissionTexts(p: PermissionLike): string[] {
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const questions = Array.isArray(p.input?.questions)
    ? (p.input.questions as unknown[]).map((q) => text((q as { question?: unknown } | null)?.question)).filter(Boolean)
    : [];
  if (questions.length) return questions;
  const one = text(p.input?.question);
  if (one) return [one];
  const title = text(p.title);
  const description = text(p.description);
  const joined = [title, description && description !== title ? description : ""].filter(Boolean).join(": ");
  if (joined) return [joined];
  const name = text(p.name);
  return name ? [name] : [];
}

/** The node an agent works on, from its label; null for an agent on no node. */
export function nodeIdOf(agent: AgentLike): string | null {
  const value = agent.labels?.[NODE_LABEL];
  if (typeof value !== "string") return null;
  const id = value.trim();
  return id === "" ? null : id;
}

/**
 * Paseo's lifecycle and attention fields mapped to the contract's states, in Paseo's own order of
 * precedence (deriveAgentStateBucket in @getpaseo/protocol): a pending permission before an
 * unread error before running work. A finished turn the user hasn't looked at yet (Paseo's
 * "attention") is idle: the agent waits for a next prompt, not for an answer it asked for.
 */
export function sessionState(agent: AgentLike): SessionState {
  if (agent.archivedAt || agent.status === "closed") return "done";
  if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") {
    return "waiting";
  }
  if (agent.status === "error" || (agent.requiresAttention && agent.attentionReason === "error")) {
    return "failed";
  }
  const background = agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0;
  if (agent.status === "running" || agent.status === "initializing" || background > 0) {
    return "running";
  }
  return "idle";
}

/** The contract's session object for an agent on a node; null for an agent on no node. */
export function toSession(agent: AgentLike, where: string): Session | null {
  const nodeId = nodeIdOf(agent);
  if (nodeId === null) return null;
  const state = sessionState(agent);
  const session: Session = {
    id: agent.id,
    nodeId,
    title: agent.title ?? nodeId,
    state,
    harness: "paseo",
    where,
    updatedAt: agent.updatedAt,
  };
  // What the node card shows (aim-fal.36): the questions of a waiting session, the error of a failed one.
  if (state === "waiting") {
    const questions = agent.pendingPermissions.flatMap(permissionTexts);
    if (questions.length) session.questions = questions;
  }
  const error = agent.lastError?.trim();
  if (state === "failed" && error) session.error = error;
  return session;
}

/**
 * Whether an agent is a placer that still works (contract section 4, `placers`): it carries the
 * placer label and runs or waits for a permission. One that finished its turn, failed, or was
 * archived has finished.
 */
export function isRunningPlacer(agent: AgentLike): boolean {
  if (typeof agent.labels?.[PLACER_LABEL] !== "string") return false;
  const state = sessionState(agent);
  return state === "running" || state === "waiting";
}

/** The sessions on nodes and the running placers, kept from agent snapshots and removals. */
export class SessionIndex {
  private readonly byAgent = new Map<string, Session>();
  private readonly placerIds = new Set<string>();
  private last = "[]";

  constructor(private readonly where: string) {}

  /** Replaces everything with these agents. True when the session list changed. */
  replace(agents: Iterable<AgentLike>): boolean {
    this.byAgent.clear();
    this.placerIds.clear();
    for (const agent of agents) this.put(agent);
    return this.settle();
  }

  /** True when the session list changed. */
  upsert(agent: AgentLike): boolean {
    this.put(agent);
    return this.settle();
  }

  /** True when the session list changed. */
  remove(agentId: string): boolean {
    this.byAgent.delete(agentId);
    this.placerIds.delete(agentId);
    return this.settle();
  }

  /** The IDs of the placers that still work, sorted. */
  placers(): string[] {
    return [...this.placerIds].sort(compare);
  }

  /** Ordered by node, then agent ID, so equal sets compare equal. */
  sessions(): Session[] {
    return [...this.byAgent.values()].sort(
      (a, b) => compare(a.nodeId, b.nodeId) || compare(a.id, b.id),
    );
  }

  private put(agent: AgentLike): void {
    const session = toSession(agent, this.where);
    if (session) this.byAgent.set(agent.id, session);
    else this.byAgent.delete(agent.id);
    if (isRunningPlacer(agent)) this.placerIds.add(agent.id);
    else this.placerIds.delete(agent.id);
  }

  private settle(): boolean {
    const next = JSON.stringify([this.sessions(), this.placers()]);
    if (next === this.last) return false;
    this.last = next;
    return true;
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
