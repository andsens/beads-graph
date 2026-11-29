// Details of the selected node, and the session controls the host announced. Text goes in as text only.
import { fetchComments, postComment } from "./api";
import type { Host } from "./host";
import type { Model } from "./model";
import type { Comment, Session } from "./types";

export interface PanelActions {
  select(id: string): void;
  close(): void;
  /** Show this node's system alone (scope=idea). */
  system(id: string): void;
  isSun(id: string): boolean;
}

type Child = Node | string | null | undefined | false;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v;
    else e.setAttribute(k, v);
  }
  for (const c of children) if (c) e.append(c);
  return e;
}

const STATUS_TEXT: Record<string, string> = {
  done: "done",
  active: "in progress",
  ready: "ready",
  waiting: "blocked",
  deferred: "deferred",
};

/** How a session state reads in the panel: `waiting` is a session that needs you, which "blocked" (a node held up by
 *  its blockers) must not be confused with. */
const SESSION_TEXT: Record<string, string> = {
  running: "running",
  waiting: "needs you",
  idle: "idle",
  failed: "failed",
  done: "done",
};

/** The session a held-back message goes to: the live one that most needs a look (waiting, running, idle, failed),
 *  within a state the latest updatedAt. Done sessions take no messages. */
function liveSession(sessions: Session[]): Session | undefined {
  const rank = (st: string) => ({ waiting: 0, running: 1, idle: 2, failed: 3 })[st] ?? 9;
  const time = (s: Session) => (s.updatedAt ? Date.parse(s.updatedAt) : 0) || 0;
  return sessions
    .filter((s) => rank(s.state) < 9)
    .sort((a, b) => rank(a.state) - rank(b.state) || time(b) - time(a))[0];
}

export class Panel {
  /** Drafts of steering messages, per session, so a re-render keeps what was typed. */
  private drafts = new Map<string, string>();
  /** The comments of the shown node, fetched again for every new graph (a filed comment changes the graph). */
  private comments: { id: string; model: Model; list?: Comment[] } | undefined;
  /** What happened to the last steering message, per node: held back as a comment, or why that failed. */
  private notices = new Map<string, string>();
  /** Held-back comments sent to a session from this panel, so the button says so. */
  private sentOn = new Set<string>();
  private last: [Model, string, Session[], string] | undefined;

  constructor(private root: HTMLElement, private host: Host, private actions: PanelActions) {}

  hide(): void {
    this.root.hidden = true;
    this.root.replaceChildren();
    this.last = undefined;
  }

  private rerender(): void {
    if (this.last) this.show(...this.last);
  }

  private loadComments(model: Model, id: string, force = false): void {
    if (!force && this.comments?.id === id && this.comments.model === model) return;
    const entry: { id: string; model: Model; list?: Comment[] } = {
      id,
      model,
      list: this.comments?.id === id ? this.comments.list : undefined,
    };
    this.comments = entry;
    void fetchComments(id).then((list) => {
      if (this.comments !== entry || !list) return;
      entry.list = list;
      this.rerender();
    });
  }

  show(model: Model, id: string, sessions: Session[], me: string): void {
    const m = model.nodes.get(id);
    if (!m) return this.hide();
    this.last = [model, id, sessions, me];
    this.loadComments(model, id);
    // Keep focus in a text field across re-renders (sessions update while you type).
    const active = document.activeElement as HTMLElement | null;
    const activeSession = active?.dataset.session;
    const selStart = active instanceof HTMLTextAreaElement ? active.selectionStart : null;

    const n = m.node;
    const link = (target: string) => {
      const t = model.nodes.get(target);
      const a = el("a", { href: "#", class: "node-link" }, target);
      if (t) a.title = t.node.title;
      a.addEventListener("click", (e) => {
        e.preventDefault();
        this.actions.select(target);
      });
      return a;
    };

    const deps = model.edges.filter((e) => e.from === id && e.type !== "parent-child");
    const dependents = model.edges.filter((e) => e.to === id && e.type !== "parent-child");
    const relList = (title: string, items: { other: string; type: string }[]) =>
      items.length
        ? el("section", {}, el("h3", {}, title), el("ul", { class: "rel" }, ...items.map((i) => el("li", {}, link(i.other), el("span", { class: "muted" }, ` ${i.type}`), " ", model.nodes.get(i.other)?.node.title ?? ""))))
        : null;

    const close = el("button", { class: "icon", title: "Close (Esc)", "aria-label": "Close" }, "×");
    close.addEventListener("click", () => this.actions.close());

    const statusChip = el("span", { class: `chip v-${m.visual}` }, STATUS_TEXT[m.visual] ?? n.status);
    const chips = el(
      "div",
      { class: "chips" },
      statusChip,
      el("span", { class: "chip" }, n.type),
      el("span", { class: "chip" }, `P${n.priority}`),
      n.assignee ? el("span", { class: `chip${m.waitsOnMe ? " me" : ""}` }, m.waitsOnMe ? `waits on ${me}` : n.assignee) : null,
      ...(n.labels ?? []).map((l) => el("span", { class: "chip label" }, l)),
    );

    const sessBlock = this.sessionBlock(id, m.node.ready, !!m.node.blocked, sessions);
    const notice = this.notices.get(id);
    const commentBlock = this.commentBlock(id, sessions);

    let system: HTMLElement | null = null;
    if (!this.actions.isSun(id) && !m.satelliteOf) {
      system = el("button", { class: "secondary", title: "This issue as the sun, its descendants and their neighbours" }, "Its system alone");
      system.addEventListener("click", () => this.actions.system(id));
    }

    const parts: Child[] = [
      el("header", {}, el("div", { class: "id" }, n.id), close),
      el("h2", {}, n.title),
      chips,
      n.parent ? el("p", { class: "muted" }, "Parent: ", link(n.parent)) : null,
      m.satelliteOf && m.satelliteOf !== n.parent ? el("p", { class: "muted" }, "Governs: ", link(m.satelliteOf)) : null,
      sessBlock,
      notice ? el("p", { class: "notice small" }, notice) : null,
      n.description ? el("section", {}, el("h3", {}, "Description"), el("div", { class: "text" }, n.description)) : null,
      n.notes ? el("section", {}, el("h3", {}, "Notes"), el("div", { class: "text" }, n.notes)) : null,
      commentBlock,
      relList("Depends on", deps.map((e) => ({ other: e.to, type: e.type }))),
      relList("Needed by", dependents.map((e) => ({ other: e.from, type: e.type }))),
      m.children.length
        ? el("section", {}, el("h3", {}, `Children (${m.children.length})`), el("ul", { class: "rel" }, ...m.children.map((c) => el("li", {}, link(c), " ", model.nodes.get(c)!.node.title))))
        : null,
      m.satellites.length
        ? el("section", {}, el("h3", {}, `Decisions (${m.satellites.length})`), el("ul", { class: "rel" }, ...m.satellites.map((c) => el("li", {}, link(c), " ", model.nodes.get(c)!.node.title))))
        : null,
      system ? el("footer", {}, system) : null,
    ];
    this.root.replaceChildren(...parts.filter((c): c is Node | string => !!c));
    this.root.hidden = false;

    if (activeSession) {
      const ta = this.root.querySelector<HTMLTextAreaElement>(`textarea[data-session="${CSS.escape(activeSession)}"]`);
      if (ta) {
        ta.focus();
        if (selStart !== null) ta.setSelectionRange(selStart, selStart);
      }
    }
  }

  /** The node's comments, oldest first. A held-back steering message has a button that sends it to the session after
   *  all (Anders, on aim-fal.29: the user keeps the power to wake it). */
  private commentBlock(nodeId: string, sessions: Session[]): HTMLElement | null {
    const list = this.comments?.id === nodeId ? this.comments.list : undefined;
    if (!list?.length) return null;
    const target = this.host.can("send-message") ? liveSession(sessions) : undefined;
    const items = list.map((c) => {
      const key = `${nodeId}\u0000${c.createdAt}\u0000${c.text}`;
      let action: HTMLElement | null = null;
      if (c.steering && target) {
        const sent = this.sentOn.has(key);
        action = el("button", { class: "secondary", title: `Send this message to ${target.title || target.id}` }, sent ? "Sent to the session" : "Send to the session");
        if (sent) action.setAttribute("disabled", "");
        action.addEventListener("click", () => {
          this.host.sendMessage(target.id, c.text);
          this.sentOn.add(key);
          this.rerender();
        });
      }
      const when = new Date(c.createdAt);
      return el(
        "li",
        { class: `comment${c.steering ? " steering" : ""}` },
        el(
          "div",
          { class: "muted small" },
          c.author,
          " · ",
          Number.isNaN(when.getTime()) ? c.createdAt : when.toLocaleString(),
          c.steering ? " · held back from the session" : "",
        ),
        el("div", { class: "text" }, c.text),
        action,
      );
    });
    return el("section", { class: "comments" }, el("h3", {}, `Comments (${list.length})`), el("ul", {}, ...items));
  }

  /** Steering on a node blocked in br: the message becomes a comment on the issue and the session sleeps on. */
  private holdBack(nodeId: string, text: string): void {
    postComment(nodeId, text, true)
      .then(() => {
        this.notices.set(nodeId, "The node is blocked, so the message went to the issue as a comment and the session wasn't woken. Send it from the comment below if it should go now.");
        const model = this.last?.[0];
        if (model) this.loadComments(model, nodeId, true);
        this.rerender();
      })
      .catch((e: unknown) => {
        this.notices.set(nodeId, `The message couldn't be filed as a comment: ${e instanceof Error ? e.message : String(e)}`);
        this.rerender();
      });
  }

  private sessionBlock(nodeId: string, ready: boolean, blocked: boolean, sessions: Session[]): HTMLElement | null {
    if (!this.host.embedded || !this.host.name) return null;
    const items = sessions.map((s) => {
      const open = this.host.can("open-session") ? el("button", { class: "secondary" }, "Open") : null;
      open?.addEventListener("click", () => this.host.openSession(s.id));
      let form: HTMLElement | null = null;
      if (this.host.can("send-message")) {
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
      return el(
        "li",
        { class: "session" },
        el("div", { class: "session-head" }, el("span", { class: `dot s-${s.state}` }), el("span", { class: "session-title" }, s.title || s.id), open),
        el("div", { class: "muted small" }, `${SESSION_TEXT[s.state] ?? s.state} · ${s.harness} · ${s.where}`),
        form,
      );
    });
    let start: HTMLElement | null = null;
    if (this.host.can("start-session") && ready) {
      start = el("button", {}, "Start a session");
      start.addEventListener("click", () => this.host.startSession(nodeId));
    }
    if (!items.length && !start) return null;
    return el("section", { class: "sessions" }, el("h3", {}, "Sessions"), items.length ? el("ul", {}, ...items) : null, start);
  }
}
