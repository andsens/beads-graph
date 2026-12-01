// Details of the selected node, and the session controls the host announced. Text goes in as text only; issue text
// as markdown, built as DOM nodes (aim-fal.63).
import { fetchComments } from "./api";
import { type Child, el, keepFocus } from "./dom";
import { IssueEditor } from "./edit";
import type { Host } from "./host";
import type { Model, ModelNode } from "./model";
import { type RichTextOptions, richText } from "./rich-text";
import { liveSession, type SessionControls } from "./session-controls";
import type { Comment, Session } from "./types";

export interface PanelActions {
  select(id: string): void;
  close(): void;
  /** The icon of the project a node belongs to, small (empty where it has none). */
  icon?(id: string): HTMLElement;
}

const STATUS_TEXT: Record<string, string> = {
  done: "done",
  active: "in progress",
  ready: "ready",
  waiting: "blocked",
  deferred: "deferred",
};

/** A checklist item of the acceptance criteria, or a line of other text. */
export type AcceptanceLine = { item: true; done: boolean; text: string } | { item: false; text: string };

/** The acceptance criteria as lines: `- [ ]`, `- [x]` (also `*`, `+` and `1.` bullets) become items, an indented
 *  line after an item continues it, anything else stays text. */
export function acceptanceLines(text: string): AcceptanceLine[] {
  const out: AcceptanceLine[] = [];
  for (const raw of text.split("\n")) {
    const m = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s?(.*)$/.exec(raw);
    const last = out[out.length - 1];
    if (m) out.push({ item: true, done: m[1] !== " ", text: m[2]!.trim() });
    else if (last?.item && /^\s+\S/.test(raw)) last.text += ` ${raw.trim()}`;
    else if (raw.trim()) out.push({ item: false, text: raw.trim() });
  }
  return out;
}

/** The acceptance criteria as markdown, its checklist items as read-only checkboxes, with the count of those done. */
function acceptanceBlock(text: string | undefined, md: RichTextOptions): HTMLElement | null {
  const lines = text ? acceptanceLines(text) : [];
  if (!lines.length) return null;
  const items = lines.filter((l) => l.item);
  const done = items.filter((l) => l.item && l.done).length;
  const title = items.length ? `Acceptance (${done} of ${items.length})` : "Acceptance";
  return el("section", { class: "acceptance" }, el("h3", {}, title), richText(text!, md));
}

/** A project root (aim-fal.46): an issue at the top of its tree with children, drawn as its project's base. */
export function isProject(m: ModelNode): boolean {
  return m.root === m.node.id && m.children.length > 0;
}

export class Panel {
  /** The comments of the shown node, fetched again for every new graph (a filed comment changes the graph). */
  private comments: { id: string; model: Model; list?: Comment[] } | undefined;
  /** Held-back comments sent to a session from this panel, so the button says so. */
  private sentOn = new Set<string>();
  private last: [Model, string, Session[], string] | undefined;
  /** Rename and state by hand (aim-fal.75) */
  private editor = new IssueEditor(() => this.rerender());

  constructor(private root: HTMLElement, private host: Host, private controls: SessionControls, private actions: PanelActions) {}

  /** A comment was filed on the node: read its comments again. */
  commentsChanged(id: string): void {
    const model = this.last?.[0];
    if (model && this.last?.[1] === id) this.loadComments(model, id, true);
  }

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
    this.editor.load(model, id);
    keepFocus(this.root, () => this.render(model, id, sessions, me));
  }

  private render(model: Model, id: string, sessions: Session[], me: string): void {
    const m = model.nodes.get(id)!;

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

    // Deep links in the text (`?focus=ID`) fly within the view, as the links below do.
    const md: RichTextOptions = { focus: (target) => this.actions.select(target), titleOf: (target) => model.nodes.get(target)?.node.title };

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

    const sessBlock = this.controls.block(id, m.node.ready, !!m.node.blocked, sessions, false, true);
    const notice = this.controls.notice(id);
    const commentBlock = this.commentBlock(id, sessions, md);
    const decisionBlock = this.controls.decisionBlock(id, m.openDecision && n.status !== "closed", false);
    const iconBlock = this.controls.iconBlock(id, isProject(m), false);

    const parts: Child[] = [
      el("header", {}, el("div", { class: "id" }, n.id), close),
      this.editor.titleBlock(id, n.title),
      chips,
      this.editor.stateBlock(id, n.status, link, !!n.labels?.includes("archived")),
      // The parent with its project's icon and its title (Anders, 2026-11-30: "And here").
      n.parent
        ? el("p", { class: "muted parent" }, "Parent: ", this.actions.icon?.(n.parent) ?? null, link(n.parent), model.nodes.has(n.parent) ? el("span", { class: "ptitle" }, model.nodes.get(n.parent)!.node.title) : null)
        : null,
      m.satelliteOf && m.satelliteOf !== n.parent ? el("p", { class: "muted" }, "Governs: ", link(m.satelliteOf)) : null,
      decisionBlock,
      sessBlock,
      iconBlock,
      notice,
      n.description ? el("section", {}, el("h3", {}, "Description"), richText(n.description, md)) : null,
      acceptanceBlock(n.acceptance, md),
      n.notes ? el("section", {}, el("h3", {}, "Notes"), richText(n.notes, md)) : null,
      commentBlock,
      relList("Depends on", deps.map((e) => ({ other: e.to, type: e.type }))),
      relList("Needed by", dependents.map((e) => ({ other: e.from, type: e.type }))),
      m.children.length
        ? el("section", {}, el("h3", {}, `Children (${m.children.length})`), el("ul", { class: "rel" }, ...m.children.map((c) => el("li", {}, link(c), " ", model.nodes.get(c)!.node.title))))
        : null,
      m.satellites.length
        ? el("section", {}, el("h3", {}, `Decisions (${m.satellites.length})`), el("ul", { class: "rel" }, ...m.satellites.map((c) => el("li", {}, link(c), " ", model.nodes.get(c)!.node.title))))
        : null,
    ];
    this.root.replaceChildren(...parts.filter((c): c is Node | string => !!c));
    this.root.hidden = false;
  }

  /** The node's comments, oldest first. A held-back steering message has a button that sends it to the session after
   *  all (Anders, on aim-fal.29: the user keeps the power to wake it). */
  private commentBlock(nodeId: string, sessions: Session[], md: RichTextOptions): HTMLElement | null {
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
        richText(c.text, md),
        action,
      );
    });
    return el("section", { class: "comments" }, el("h3", {}, `Comments (${list.length})`), el("ul", {}, ...items));
  }
}
