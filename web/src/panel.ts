// Details of the selected node, and the session controls the host announced. Text goes in as text only.
import { answerDecision, fetchComments } from "./api";
import { type Child, el, keepFocus } from "./dom";
import type { Host } from "./host";
import type { Model } from "./model";
import { liveSession, type SessionControls } from "./session-controls";
import type { Comment, Session } from "./types";

export interface PanelActions {
  select(id: string): void;
  close(): void;
  /** Show this node's system alone (scope=idea). */
  system(id: string): void;
  isSun(id: string): boolean;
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

/** The acceptance criteria as a read-only checklist. */
function acceptanceBlock(text: string | undefined): HTMLElement | null {
  const lines = text ? acceptanceLines(text) : [];
  if (!lines.length) return null;
  const items = lines.filter((l) => l.item);
  const done = items.filter((l) => l.item && l.done).length;
  const title = items.length ? `Acceptance (${done} of ${items.length})` : "Acceptance";
  return el(
    "section",
    { class: "acceptance" },
    el("h3", {}, title),
    el(
      "ul",
      {},
      ...lines.map((l) => {
        if (!l.item) return el("li", { class: "text" }, l.text);
        const box = el("input", { type: "checkbox", disabled: "", "aria-label": l.done ? "done" : "open" });
        box.checked = l.done;
        return el("li", { class: l.done ? "item done" : "item" }, el("label", {}, box, el("span", {}, l.text)));
      }),
    ),
  );
}

export class Panel {
  /** The comments of the shown node, fetched again for every new graph (a filed comment changes the graph). */
  private comments: { id: string; model: Model; list?: Comment[] } | undefined;
  /** Held-back comments sent to a session from this panel, so the button says so. */
  private sentOn = new Set<string>();
  private last: [Model, string, Session[], string] | undefined;
  /** Drafts of answers to open decisions, per issue, and what came of the last one sent. */
  private decisionDrafts = new Map<string, string>();
  private decisionNotices = new Map<string, string>();
  private answering = new Set<string>();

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
    const commentBlock = this.commentBlock(id, sessions);
    const decisionBlock = m.openDecision && n.status !== "closed" ? this.decisionBlock(id) : null;
    const decisionNotice = this.decisionNotices.get(id);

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
      decisionBlock,
      decisionNotice ? el("p", { class: "notice small" }, decisionNotice) : null,
      sessBlock,
      notice,
      n.description ? el("section", {}, el("h3", {}, "Description"), el("div", { class: "text" }, n.description)) : null,
      acceptanceBlock(n.acceptance),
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
  }

  /** The answer box of an open decision (Anders, on aim-fal.53): the text goes onto the issue as a comment, verbatim,
   *  and the open-decision label comes off, through the core; whoever picks the issue up acts on it. */
  private decisionBlock(id: string): HTMLElement {
    const key = `decision\u0000${id}`;
    const ta = el("textarea", { rows: "3", placeholder: "Your answer: it goes on the issue as a comment (Ctrl+Enter)", "data-session": key });
    ta.value = this.decisionDrafts.get(id) ?? "";
    ta.addEventListener("input", () => this.decisionDrafts.set(id, ta.value));
    const busy = this.answering.has(id);
    const send = el("button", { title: "File the answer as a comment and take the open-decision label off" }, busy ? "Answering…" : "Answer");
    if (busy) {
      send.setAttribute("disabled", "");
      ta.setAttribute("disabled", "");
    }
    const submit = () => {
      const text = ta.value;
      if (!text.trim() || this.answering.has(id)) return;
      this.answering.add(id);
      this.decisionNotices.delete(id);
      this.rerender();
      answerDecision(id, text)
        .then(() => {
          this.decisionDrafts.delete(id);
          this.decisionNotices.set(id, "Your answer is on the issue as a comment, and the open-decision label came off.");
          this.commentsChanged(id);
        })
        .catch((e: unknown) => {
          this.decisionNotices.set(id, `The answer couldn't be filed: ${e instanceof Error ? e.message : String(e)}`);
        })
        .finally(() => {
          this.answering.delete(id);
          this.rerender();
        });
    };
    send.addEventListener("click", submit);
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        submit();
      }
      e.stopPropagation();
    });
    return el("section", { class: "decision-answer" }, el("h3", {}, "Your answer"), el("div", { class: "send" }, ta, send));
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
}
