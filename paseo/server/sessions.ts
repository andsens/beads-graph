import { NODE_LABEL, type Session, type SessionState } from "../shared/contracts";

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
  pendingPermissions: readonly unknown[];
  requiresAttention?: boolean;
  attentionReason?: "finished" | "error" | "permission" | null;
  archivedAt?: string | null;
  backgroundWork?: { runningCount?: number; count?: number };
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
  return {
    id: agent.id,
    nodeId,
    title: agent.title ?? nodeId,
    state: sessionState(agent),
    harness: "paseo",
    where,
    updatedAt: agent.updatedAt,
  };
}

/** The sessions on nodes, kept from agent snapshots and removals. */
export class SessionIndex {
  private readonly byAgent = new Map<string, Session>();
  private last = "[]";

  constructor(private readonly where: string) {}

  /** Replaces everything with these agents. True when the session list changed. */
  replace(agents: Iterable<AgentLike>): boolean {
    this.byAgent.clear();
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
    return this.settle();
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
  }

  private settle(): boolean {
    const next = JSON.stringify(this.sessions());
    if (next === this.last) return false;
    this.last = next;
    return true;
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
