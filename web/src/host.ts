// The view side of docs/contracts.md, section 4. Without a parent window there is no host: read-only.
import type { Answer, Capability, Session, ThemeMode } from "./types";

const SOURCE = "beads-graph";
const VERSION = 1;
const KNOWN_CAPS: Capability[] = ["open-session", "start-session", "send-message", "sessions", "reorder", "answer", "change-icon"];

export interface HostEvents {
  hello(host: string, caps: Set<Capability>): void;
  sessions(list: Session[]): void;
  /** The IDs of the placer agents running now (aim-fal.41). */
  placers(ids: string[]): void;
  focus(nodeId: string): void;
  theme(mode: ThemeMode): void;
  /** What came of a `change-icon` (aim-fal.60): started, or why not, as text for the root's details. */
  changeIconResult(nodeId: string, ok: boolean, message: string): void;
}

export class Host {
  readonly embedded = window.parent !== window;
  name?: string;
  caps = new Set<Capability>();

  constructor(private on: HostEvents) {
    if (!this.embedded) return;
    window.addEventListener("message", (e) => this.receive(e));
  }

  /** Announce the view; the host answers with hello and sessions. */
  ready(): void {
    this.post("ready", {});
  }

  can(c: Capability): boolean {
    return this.caps.has(c);
  }

  openSession(sessionId: string): void {
    if (this.can("open-session")) this.post("open-session", { sessionId });
  }

  startSession(nodeId: string): void {
    if (this.can("start-session")) this.post("start-session", { nodeId });
  }

  sendMessage(sessionId: string, text: string): void {
    if (this.can("send-message")) this.post("send-message", { sessionId, text });
  }

  /** Answer a question or permission a session waits on (aim-fal.53). */
  answer(answer: Answer): void {
    if (this.can("answer")) this.post("answer", { ...answer });
  }

  /**
   * Ask the host for an agent that rearranges the layout of a scope (`everything`, `repo:…`, `idea:…`), at a level
   * (`all` nodes or only `areas`), with optional steering text for it (aim-fal.59). `restructure`: it may first
   * change the structure of the scope in br (aim-fal.72); sent only when true.
   */
  reorder(scope: string, level: "all" | "areas", steering: string, restructure = false): void {
    if (!this.can("reorder")) return;
    const text = steering.trim();
    this.post("reorder", { scope, level, ...(text ? { steering: text } : {}), ...(restructure ? { restructure: true } : {}) });
  }

  /** Ask the host to redraw a project icon following the user's request (aim-fal.60). False without the capability. */
  changeIcon(nodeId: string, text: string): boolean {
    if (!this.can("change-icon") || !text.trim()) return false;
    this.post("change-icon", { nodeId, text: text.trim() });
    return true;
  }

  private post(type: string, fields: Record<string, unknown>): void {
    if (!this.embedded) return;
    // The contract fixes no host origin; the payloads carry node and session IDs, steering text and answers only.
    window.parent.postMessage({ source: SOURCE, version: VERSION, type, ...fields }, "*");
  }

  private receive(e: MessageEvent): void {
    // Only the window that embeds us is the host.
    if (e.source !== window.parent) return;
    const m = e.data as Record<string, unknown> | null;
    if (!m || typeof m !== "object" || m.source !== SOURCE || m.version !== VERSION) return;
    switch (m.type) {
      case "hello": {
        this.name = typeof m.host === "string" ? m.host : "host";
        const caps = Array.isArray(m.capabilities) ? m.capabilities : [];
        this.caps = new Set(KNOWN_CAPS.filter((c) => caps.includes(c)));
        this.on.hello(this.name, this.caps);
        break;
      }
      case "sessions":
        if (Array.isArray(m.sessions)) this.on.sessions(m.sessions.filter(isSession));
        break;
      case "placers":
        if (Array.isArray(m.placers)) this.on.placers(m.placers.filter((x): x is string => typeof x === "string"));
        break;
      case "focus":
        if (typeof m.nodeId === "string") this.on.focus(m.nodeId);
        break;
      case "theme":
        if (m.mode === "light" || m.mode === "dark") this.on.theme(m.mode);
        break;
      case "change-icon-result":
        if (typeof m.nodeId === "string") this.on.changeIconResult(m.nodeId, m.ok === true, typeof m.message === "string" ? m.message : "");
        break;
    }
  }
}

function isSession(s: unknown): s is Session {
  if (!s || typeof s !== "object") return false;
  const o = s as Record<string, unknown>;
  return typeof o.id === "string" && typeof o.nodeId === "string";
}
