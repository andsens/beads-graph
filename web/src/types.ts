// The shapes of docs/contracts.md, sections 1, 2 and 4.

export interface GraphNode {
  id: string;
  title: string;
  type: string;
  status: string;
  priority: number;
  ready: boolean;
  /** Held up by open blockers, as the tracker decides it; left out when false. */
  blocked?: boolean;
  assignee?: string;
  labels?: string[];
  description?: string;
  notes?: string;
  /** The acceptance criteria as the tracker holds them, usually a `- [ ]` checklist; left out when empty. */
  acceptance?: string;
  parent?: string;
}

/** A comment on an issue (contract section 2). `steering`: a message held back from a session on a blocked node. */
export interface Comment {
  author: string;
  text: string;
  createdAt: string;
  steering?: boolean;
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

/** A section of the layout (aim-fal.44): nodes a placer laid out together by one scheme, drawn inside a frame. */
export interface Section {
  id: string;
  label: string;
  scheme: string;
  ids: string[];
}

/** A bend point of an edge route (aim-fal.23), in layout units. */
/** A project base (aim-fal.46, GET /api/bases): the root drawn as a shape under its descendants. */
export interface Base {
  id: string;
  title: string;
  /** A closed polygon, smooth enough to draw as is, as [x, y] pairs in layout units. */
  outline: [number, number][];
  nodes: number;
}

export interface Waypoint {
  x: number;
  y: number;
}

export interface Layout {
  positions: Record<string, StoredPosition>;
  /** Edge routes: `"<from> <to>"` to the waypoints between the two ends, from `from`; left out when there are none. */
  routes?: Record<string, Waypoint[]>;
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
  /** While waiting: what the session asks, one entry per pending question or permission, plain text. */
  questions?: string[];
  /** When failed: the error the harness reports. */
  error?: string;
}

export type Capability = "open-session" | "start-session" | "send-message" | "sessions" | "reorder";

export type ThemeMode = "light" | "dark";
