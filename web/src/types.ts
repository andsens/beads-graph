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
  /** The model and effort whoever filed the issue suggests for a session on it (aim-fal.87); left out without. */
  suggest?: Suggest;
}

/** A suggested or picked model (`provider/model`) and effort (a thinking option ID of its provider), aim-fal.87. */
export interface Suggest {
  model?: string;
  effort?: string;
}

/** A model a start can use (contract section 4, `models`). */
export interface ModelChoice {
  id: string;
  label: string;
  efforts: { id: string; label: string }[];
  defaultEffort?: string;
}

/** The models a start can pick from, and the host's default model (contract section 4, `models`). */
export interface ModelCatalog {
  models: ModelChoice[];
  defaultModel?: string;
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
  /** The idea is collapsed (aim-fal.55): everything in it is closed. The node drawn in place of the base and the
   *  nodes on it, its centre and full size in layout units. */
  collapsed?: { x: number; y: number; width: number; height: number };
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
  /** While waiting: the same, structured and answerable, one per pending question or permission (aim-fal.53). */
  prompts?: Prompt[];
  /** When failed: the error the harness reports. */
  error?: string;
}

/** A question or permission a session waits on, answerable from the view (contract section 4). */
export interface Prompt {
  id: string;
  kind: "question" | "tool" | "plan" | "other" | string;
  /** The plain-text form, as in `questions`. */
  text: string;
  questions?: PromptQuestion[];
  actions?: { id: string; label: string; behavior: "allow" | "deny" }[];
}

export interface PromptQuestion {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
  /** A typed answer is taken besides the options. */
  other?: boolean;
}

/** The view's answer to a prompt (`answer`, contract section 4). */
export interface Answer {
  sessionId: string;
  promptId: string;
  behavior: "allow" | "deny";
  /** Question text to the answer: an option label, labels joined by ", " for a multiple choice, or typed text. */
  answers?: Record<string, string>;
  actionId?: string;
}

export type Capability = "open-session" | "start-session" | "send-message" | "sessions" | "reorder" | "answer" | "change-icon" | "auto-archive";

export type ThemeMode = "light" | "dark";
