// The session controls of a node, shared by the card and the side panel: its sessions with open and steering, and
// start on a ready node. Steering on a node blocked in br files the message as a comment instead (aim-fal.29).
import { postComment } from "./api";
import { el } from "./dom";
import type { Host } from "./host";
import type { Session } from "./types";

/** How a session state reads: `waiting` is a session that needs you, which "blocked" (a node held up by its
 *  blockers) must not be confused with. */
export const SESSION_TEXT: Record<string, string> = {
  running: "running",
  waiting: "needs you",
  idle: "idle",
  failed: "failed",
  done: "done",
};

/** The session a held-back message goes to: the live one that most needs a look (waiting, running, idle, failed),
 *  within a state the latest updatedAt. Done sessions take no messages. */
export function liveSession(sessions: Session[]): Session | undefined {
  const rank = (st: string) => ({ waiting: 0, running: 1, idle: 2, failed: 3 })[st] ?? 9;
  const time = (s: Session) => (s.updatedAt ? Date.parse(s.updatedAt) : 0) || 0;
  return sessions
    .filter((s) => rank(s.state) < 9)
    .sort((a, b) => rank(a.state) - rank(b.state) || time(b) - time(a))[0];
}

export class SessionControls {
  /** Drafts of steering messages, per session, so a re-render (or moving from the card to the panel) keeps them. */
  private drafts = new Map<string, string>();
  /** What happened to the last steering message, per node: held back as a comment, or why that failed. */
  private notices = new Map<string, string>();

  /** `changed` runs after a held-back message was filed (or failed): the views showing the node render again. */
  constructor(private host: Host, private changed: (nodeId: string) => void) {}

  /** Compact rows whose steering box was opened, per session. */
  private expanded = new Set<string>();

  /** The sessions on a node and the start control, or null when there is nothing to show. `compact`: one line per
   *  session (state, Open, Message), the steering box only for the rows whose Message was pressed, so many sessions
   *  stay short instead of scrolling. */
  block(nodeId: string, ready: boolean, blocked: boolean, sessions: Session[], compact = false, details = false): HTMLElement | null {
    if (!this.host.embedded || !this.host.name) return null;
    // Newest first (Anders, on aim-fal.4): latest updatedAt on top; without one, the later in the host's list.
    const time = (s: Session) => (s.updatedAt ? Date.parse(s.updatedAt) : NaN);
    const ordered = sessions
      .map((s, i) => ({ s, i }))
      .sort((a, b) => (time(b.s) || 0) - (time(a.s) || 0) || b.i - a.i)
      .map(({ s }) => s);
    const items = ordered.map((s) => {
      const open = this.host.can("open-session") ? el("button", { class: "secondary" }, "Open") : null;
      open?.addEventListener("click", () => this.host.openSession(s.id));
      const showForm = !compact || this.expanded.has(s.id) || !!this.drafts.get(s.id);
      let toggle: HTMLElement | null = null;
      if (compact && this.host.can("send-message")) {
        toggle = el("button", { class: "secondary", title: blocked ? "File a message on the issue" : "Message this session" }, showForm ? "Hide" : "Message");
        toggle.addEventListener("click", () => {
          if (showForm) this.expanded.delete(s.id);
          else this.expanded.add(s.id);
          this.changed(nodeId);
        });
      }
      let form: HTMLElement | null = null;
      if (this.host.can("send-message") && showForm) {
        const placeholder = blocked
          ? "The node is blocked: a message goes to the issue as a comment (Ctrl+Enter)"
          : "Message to this session (Ctrl+Enter sends)";
        const ta = el("textarea", { rows: "2", placeholder, "data-session": s.id });
        ta.value = this.drafts.get(s.id) ?? "";
        ta.addEventListener("input", () => this.drafts.set(s.id, ta.value));
        const send = el("button", {}, blocked ? "File" : "Send");
        const submit = () => {
          const text = ta.value.trim();
          if (!text) return;
          if (blocked) this.holdBack(nodeId, text);
          else {
            this.notices.delete(nodeId);
            this.host.sendMessage(s.id, text);
          }
          ta.value = "";
          this.drafts.delete(s.id);
        };
        send.addEventListener("click", submit);
        ta.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            submit();
          }
          e.stopPropagation();
        });
        form = el("div", { class: "send" }, ta, send);
      }
      const state = SESSION_TEXT[s.state] ?? s.state;
      if (compact) {
        return el(
          "li",
          { class: "session compact", title: `${s.title || s.id} · ${state} · ${s.harness} · ${s.where}` },
          el("div", { class: "session-head" }, el("span", { class: `dot s-${s.state}` }), el("span", { class: "session-title" }, s.title || s.id), el("span", { class: "state" }, state), toggle, open),
          form,
        );
      }
      return el(
        "li",
        { class: "session" },
        el("div", { class: "session-head" }, el("span", { class: `dot s-${s.state}` }), el("span", { class: "session-title" }, s.title || s.id), open),
        el("div", { class: "muted small" }, `${state} · ${s.harness} · ${s.where}`),
        // The side panel: in full what the card shows short (aim-fal.36).
        details ? this.asks(s) : null,
        form,
      );
    });
    let start: HTMLElement | null = null;
    if (this.host.can("start-session") && ready) {
      // With a live session on the node, a start makes another one: say so (Anders, on aim-fal.33).
      const live = sessions.some((x) => x.state !== "done");
      start = el("button", {}, live ? "Start new session" : "Start a session");
      start.addEventListener("click", () => this.host.startSession(nodeId));
    }
    if (!items.length && !start) return null;
    return el("section", { class: "sessions" }, el("h3", {}, "Sessions"), items.length ? el("ul", {}, ...items) : null, start);
  }

  /** The questions of a waiting session or the error of a failed one, in full; null without either. */
  private asks(s: Session): HTMLElement | null {
    const texts = s.state === "waiting" ? s.questions ?? [] : s.state === "failed" && s.error ? [s.error] : [];
    if (!texts.length) return null;
    return el("ul", { class: "asks" }, ...texts.map((t) => el("li", { class: `ask ${s.state}` }, t)));
  }

  /** What happened to the last steering message on the node, or null. */
  notice(nodeId: string): HTMLElement | null {
    const text = this.notices.get(nodeId);
    return text ? el("p", { class: "notice small" }, text) : null;
  }

  /** Steering on a node blocked in br: the message becomes a comment on the issue and the session sleeps on. */
  private holdBack(nodeId: string, text: string): void {
    postComment(nodeId, text, true)
      .then(() => {
        this.notices.set(nodeId, "The node is blocked, so the message went to the issue as a comment and the session wasn't woken. Its comment has a button that sends it after all.");
        this.changed(nodeId);
      })
      .catch((e: unknown) => {
        this.notices.set(nodeId, `The message couldn't be filed as a comment: ${e instanceof Error ? e.message : String(e)}`);
        this.changed(nodeId);
      });
  }
}
