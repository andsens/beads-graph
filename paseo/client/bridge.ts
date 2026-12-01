import type { Answer, ModelCatalog, Session } from "../shared/contracts";
import {
  type Capability,
  type Envelope,
  type HostMessage,
  type ThemeMode,
  envelope,
  parseViewMessage,
} from "./protocol";

/**
 * What a reorder carries besides its scope (aim-fal.59): its level and the user's steering, and
 * whether it may change the structure in br first (aim-fal.72).
 */
export interface ReorderOptions {
  level?: "all" | "areas";
  steering?: string;
  restructure?: boolean;
}

export interface HostBridgeOptions {
  /** Posts a message to the embedded view. */
  post(message: Envelope<HostMessage>): void;
  /** What this host offers; the view gets these in `hello`, and other requests are ignored. */
  capabilities: readonly Capability[];
  openSession(sessionId: string): void;
  /** Starts a session on a node, on the model and effort picked in the view (aim-fal.87) when given. */
  startSession(nodeId: string, pick?: { model?: string; effort?: string }): Promise<unknown>;
  sendMessage(sessionId: string, text: string): Promise<unknown>;
  /** Starts a placer that reorders the layout of a scope (contract section 4). */
  reorder(scope: string, options?: ReorderOptions): Promise<unknown>;
  /** Starts an agent that archives finished work in a scope (aim-fal.83.1). */
  autoArchive(scope: string): Promise<unknown>;
  /** Answers a pending question or permission of a session (aim-fal.53). */
  answer(answer: Answer): Promise<unknown>;
  /** Starts an agent that redraws a project icon (aim-fal.60); null when a redraw of it still runs. */
  changeIcon(nodeId: string, text: string): Promise<{ sessionId: string | null }>;
  onError?(error: unknown): void;
}

export interface HostBridge {
  /** Handles a message from the view. */
  receive(data: unknown): void;
  /** The current sessions; sent now if the view is ready, and on its next `ready`. */
  setSessions(sessions: Session[]): void;
  /** The IDs of the placers that still work; sent when they change, and on `ready` when there are any. */
  setPlacers(placers: string[]): void;
  /** Flies the view to the node; before the view is ready, on its `ready`. */
  focus(nodeId: string): void;
  theme(mode: ThemeMode): void;
  /** The models a start can pick from (aim-fal.87); sent now if the view is ready, and on its next `ready`. */
  setModels(catalog: ModelCatalog): void;
  /** Changes what the host offers; a ready view gets a new `hello`. */
  setCapabilities(capabilities: readonly Capability[]): void;
}

/**
 * The host side of the view ↔ host protocol (docs/contracts.md, section 4), without the DOM: the
 * caller wires `post` and `receive` to the frame.
 */
export function createHostBridge(options: HostBridgeOptions): HostBridge {
  let capabilities = [...options.capabilities];
  const offers = (capability: Capability) => capabilities.includes(capability);
  let sessions: Session[] = [];
  let placers: string[] = [];
  let models: ModelCatalog | null = null;
  let ready = false;
  // A focus sent before the view is ready (a chat link that revealed or remounted it) goes on `ready`.
  let pendingFocus: string | null = null;

  const post = (message: HostMessage) => options.post(envelope(message));
  const fail = (error: unknown) => options.onError?.(error);
  const postSessions = () => {
    if (ready && offers("sessions")) post({ type: "sessions", sessions });
  };
  const postModels = () => {
    if (ready && models && offers("start-session")) post({ type: "models", catalog: models });
  };
  const postPlacers = () => {
    if (ready && offers("sessions")) post({ type: "placers", placers });
  };

  return {
    receive(data) {
      const message = parseViewMessage(data);
      if (!message) return;
      switch (message.type) {
        case "ready":
          ready = true;
          post({ type: "hello", host: "paseo", capabilities });
          postSessions();
          if (placers.length) postPlacers();
          postModels();
          if (pendingFocus) post({ type: "focus", nodeId: pendingFocus });
          pendingFocus = null;
          return;
        case "open-session":
          if (offers("open-session")) options.openSession(message.sessionId);
          return;
        case "start-session":
          if (offers("start-session")) {
            const pick = { ...(message.model ? { model: message.model } : {}), ...(message.effort ? { effort: message.effort } : {}) };
            options.startSession(message.nodeId, pick).catch(fail);
          }
          return;
        case "send-message":
          if (offers("send-message")) {
            options.sendMessage(message.sessionId, message.text).catch(fail);
          }
          return;
        case "reorder":
          if (offers("reorder")) options.reorder(message.scope, { level: message.level, steering: message.steering, restructure: message.restructure }).catch(fail);
          return;
        case "auto-archive":
          if (offers("auto-archive")) options.autoArchive(message.scope).catch(fail);
          return;
        case "change-icon":
          if (offers("change-icon")) {
            const { nodeId } = message;
            // The view shows what came of it in the root's details: started, already running, or why not.
            options.changeIcon(nodeId, message.text).then(
              ({ sessionId }) =>
                post({
                  type: "change-icon-result",
                  nodeId,
                  ok: !!sessionId,
                  message: sessionId
                    ? "Redrawing the icon: the agent shows as a session on this project, and the new icon appears when it's set."
                    : "A redraw of this icon is still running; try again once it's done.",
                }),
              (error: unknown) => post({ type: "change-icon-result", nodeId, ok: false, message: errorText(error) }),
            );
          }
          return;
        case "answer":
          if (offers("answer")) {
            const { type: _type, ...answer } = message;
            options.answer(answer).catch(fail);
          }
          return;
      }
    },
    setSessions(next) {
      sessions = next;
      postSessions();
    },
    setPlacers(next) {
      if (next.length === placers.length && next.every((id, i) => id === placers[i])) return;
      placers = [...next];
      postPlacers();
    },
    setModels(next) {
      models = next;
      postModels();
    },
    focus(nodeId) {
      if (ready) post({ type: "focus", nodeId });
      else pendingFocus = nodeId;
    },
    theme(mode) {
      if (ready) post({ type: "theme", mode });
    },
    setCapabilities(next) {
      const changed = next.length !== capabilities.length || next.some((c) => !offers(c));
      capabilities = [...next];
      if (changed && ready) {
        post({ type: "hello", host: "paseo", capabilities });
        postModels();
      }
    },
  };
}

/** An error's message for the view, without the RPC layer's prefixes. */
function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.trim() || "The redraw couldn't start.";
}
