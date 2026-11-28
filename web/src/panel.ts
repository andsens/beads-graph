// Details of the selected node, and the session controls the host announced. Text goes in as text only.
import type { Host } from "./host";
import type { Model } from "./model";
import type { Session } from "./types";

export interface PanelActions {
  select(id: string): void;
  tidy(id: string): void;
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

export class Panel {
  /** Drafts of steering messages, per session, so a re-render keeps what was typed. */
  private drafts = new Map<string, string>();

  constructor(private root: HTMLElement, private host: Host, private actions: PanelActions) {}

  hide(): void {
    this.root.hidden = true;
    this.root.replaceChildren();
  }

  show(model: Model, id: string, sessions: Session[], me: string): void {
    const m = model.nodes.get(id);
    if (!m) return this.hide();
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

    const sessBlock = this.sessionBlock(id, m.node.ready, sessions);

    const tidy = el("button", { class: "secondary", title: "Drop pins in this subtree and reflow it" }, "Tidy subtree");
    tidy.addEventListener("click", () => this.actions.tidy(id));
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
      n.description ? el("section", {}, el("h3", {}, "Description"), el("div", { class: "text" }, n.description)) : null,
      n.notes ? el("section", {}, el("h3", {}, "Notes"), el("div", { class: "text" }, n.notes)) : null,
      relList("Depends on", deps.map((e) => ({ other: e.to, type: e.type }))),
      relList("Needed by", dependents.map((e) => ({ other: e.from, type: e.type }))),
      m.children.length
        ? el("section", {}, el("h3", {}, `Children (${m.children.length})`), el("ul", { class: "rel" }, ...m.children.map((c) => el("li", {}, link(c), " ", model.nodes.get(c)!.node.title))))
        : null,
      m.satellites.length
        ? el("section", {}, el("h3", {}, `Decisions (${m.satellites.length})`), el("ul", { class: "rel" }, ...m.satellites.map((c) => el("li", {}, link(c), " ", model.nodes.get(c)!.node.title))))
        : null,
      el("footer", {}, system, system ? " " : null, tidy),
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

  private sessionBlock(nodeId: string, ready: boolean, sessions: Session[]): HTMLElement | null {
    if (!this.host.embedded || !this.host.name) return null;
    const items = sessions.map((s) => {
      const open = this.host.can("open-session") ? el("button", { class: "secondary" }, "Open") : null;
      open?.addEventListener("click", () => this.host.openSession(s.id));
      let form: HTMLElement | null = null;
      if (this.host.can("send-message")) {
        const ta = el("textarea", { rows: "2", placeholder: "Message to this session (Ctrl+Enter sends)", "data-session": s.id });
        ta.value = this.drafts.get(s.id) ?? "";
        ta.addEventListener("input", () => this.drafts.set(s.id, ta.value));
        const send = el("button", {}, "Send");
        const submit = () => {
          const text = ta.value.trim();
          if (!text) return;
          this.host.sendMessage(s.id, text);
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
        el("div", { class: "muted small" }, `${s.state} · ${s.harness} · ${s.where}`),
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
