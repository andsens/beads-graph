// The shapes of docs/contracts.md, sections 1, 2 and 4.

export interface GraphNode {
  id: string;
  title: string;
  type: string;
  status: string;
  priority: number;
  ready: boolean;
  assignee?: string;
  labels?: string[];
  description?: string;
  notes?: string;
  parent?: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  type: string;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface StoredPosition {
  x: number;
  y: number;
  pinned: boolean;
  /** The core's spot by its simple rule: the node is unplaced until someone places it (contract section 2). */
  auto?: boolean;
}

export interface Layout {
  positions: Record<string, StoredPosition>;
}

export type SessionState = "running" | "waiting" | "idle" | "failed" | "done";

export interface Session {
  id: string;
  nodeId: string;
  title: string;
  state: SessionState | string;
  harness: string;
  where: string;
  /** Last update in the harness, RFC 3339. */
  updatedAt?: string;
}

export type Capability = "open-session" | "start-session" | "send-message" | "sessions" | "reorder";

export type ThemeMode = "light" | "dark";
