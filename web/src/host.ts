// The view side of docs/contracts.md, section 4. Without a parent window there is no host: read-only.
import type { Answer, Capability, ModelCatalog, ModelChoice, Session, Suggest, ThemeMode } from "./types";

const SOURCE = "beads-graph";
const VERSION = 1;
const KNOWN_CAPS: Capability[] = ["open-session", "start-session", "send-message", "sessions", "reorder", "answer", "change-icon", "auto-archive"];

export interface HostEvents {
  hello(host: string, caps: Set<Capability>): void;
  sessions(list: Session[]): void;
  /** The IDs of the placer agents running now (aim-fal.41). */
  placers(ids: string[]): void;
  focus(nodeId: string): void;
  theme(mode: ThemeMode): void;
  /** What came of a `change-icon` (aim-fal.60): started, or why not, as text for the root's details. */
  changeIconResult(nodeId: string, ok: boolean, message: string): void;
  /** The models a start can pick from came or changed (aim-fal.87). */
  models(catalog: ModelCatalog): void;
}

export class Host {
  readonly embedded = window.parent !== window;
  name?: string;
  caps = new Set<Capability>();
  /** The models a start can pick from (aim-fal.87); null until the host sends them. */
  models: ModelCatalog | null = null;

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

  /** Start a session on the node, on the picked model and effort when given (aim-fal.87). */
  startSession(nodeId: string, pick: Suggest = {}): void {
    if (!this.can("start-session")) return;
    this.post("start-session", { nodeId, ...(pick.model ? { model: pick.model } : {}), ...(pick.effort ? { effort: pick.effort } : {}) });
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

  /** Ask the host for an agent that archives finished work in a scope (aim-fal.83.1, Auto-archive). */
  autoArchive(scope: string): void {
    if (this.can("auto-archive")) this.post("auto-archive", { scope });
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
      case "models": {
        const catalog = modelCatalog(m.catalog);
        if (catalog) {
          this.models = catalog;
          this.on.models(catalog);
        }
        break;
      }
      case "change-icon-result":
        if (typeof m.nodeId === "string") this.on.changeIconResult(m.nodeId, m.ok === true, typeof m.message === "string" ? m.message : "");
        break;
    }
  }
}

/** The catalog of a `models` message, its malformed models left out; null when it isn't one. */
function modelCatalog(c: unknown): ModelCatalog | null {
  if (!c || typeof c !== "object" || !Array.isArray((c as Record<string, unknown>).models)) return null;
  const o = c as { models: unknown[]; defaultModel?: unknown };
  const str = (v: unknown): v is string => typeof v === "string" && v !== "";
  const models: ModelChoice[] = [];
  for (const m of o.models) {
    const r = (m ?? {}) as Record<string, unknown>;
    if (!str(r.id)) continue;
    const efforts = (Array.isArray(r.efforts) ? r.efforts : [])
      .map((e) => (e ?? {}) as Record<string, unknown>)
      .filter((e) => str(e.id))
      .map((e) => ({ id: e.id as string, label: str(e.label) ? e.label : (e.id as string) }));
    models.push({ id: r.id, label: str(r.label) ? r.label : r.id, efforts, ...(str(r.defaultEffort) ? { defaultEffort: r.defaultEffort } : {}) });
  }
  return { models, ...(str(o.defaultModel) ? { defaultModel: o.defaultModel } : {}) };
}

function isSession(s: unknown): s is Session {
  if (!s || typeof s !== "object") return false;
  const o = s as Record<string, unknown>;
  return typeof o.id === "string" && typeof o.nodeId === "string";
}
