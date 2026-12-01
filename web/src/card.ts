// The card a click on a node opens beside it: its summary and its session controls, nothing the node itself already
// shows (title, type, status). More opens the side panel with the full description (Anders, on aim-fal.33).
import type { Camera } from "./camera";
import { el, keepFocus } from "./dom";
import type { Model } from "./model";
import { summaryNodes } from "./rich-text";
import { isProject } from "./panel";
import { baseTitleBox, edgeEnds, hasBigLabel, KNOB_HIT, labelRow, nodeRadius, screenBox } from "./render";
import type { Scene } from "./scene";
import type { SessionControls } from "./session-controls";
import type { Session } from "./types";

/** Nodes whose card summary threw, logged once each. */
const summaryErrors = new Set<string>();

/** Longest summary, as the filing skill (aim-fal.31) writes it. */
const SUMMARY_MAX = 160;
/** Gap between the node's rim and the card, and the card and the canvas edge, in CSS pixels. */
const GAP = 12;
const MARGIN = 8;
/** Space between the card and the hit area of an edge-end knob (aim-fal.51). */
const KNOB_CLEAR = 2;
/** Space between the card and the node's label row. */
const LABEL_CLEAR = 2;

/** Longest question or error on the card; the side panel has the full text. At most ASKS_MAX questions show. */
const ASK_MAX = 140;
const ASKS_MAX = 2;

/** Whitespace folded, cut at a word to at most `max` characters. */
export function shorten(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.–-]+$/, "")}…`;
}

export interface CardActions {
  /** Open the side panel on this node. */
  more(id: string): void;
  /** Fly to a node: a deep link in the summary was clicked. */
  select(id: string): void;
  /** The view scoped to this project (scope=idea with the root as its sun), or back to everything when it already is. */
  focus(id: string): void;
  /** Whether the view is scoped to this project now. */
  focused(id: string): boolean;
  /** Collapse this project into one node, or expand it. */
  collapse(id: string, collapse: boolean): void;
  /** Whether the project shows as one node now. */
  collapsed(id: string): boolean;
}

export class Card {
  private id?: string;

  constructor(private root: HTMLElement, private controls: SessionControls, private actions: CardActions) {}

  get shownId(): string | undefined {
    return this.id;
  }

  hide(): void {
    this.id = undefined;
    this.root.hidden = true;
    this.root.replaceChildren();
  }

  show(model: Model, id: string, sessions: Session[]): void {
    const m = model.nodes.get(id);
    if (!m) return this.hide();
    this.id = id;
    keepFocus(this.root, () => {
      // The summary as inline markdown (aim-fal.63), cut to the same length as the plain text was.
      // A summary that fails to render leaves the card with its buttons, not empty; logged once per node.
      let summary: Node[] | null = null;
      try {
        summary = summaryNodes(m.node.description, m.node.title, SUMMARY_MAX, {
          focus: (target) => this.actions.select(target),
          titleOf: (target) => model.nodes.get(target)?.node.title,
        });
      } catch (err) {
        if (!summaryErrors.has(id)) {
          summaryErrors.add(id);
          console.error(`beads-graph: the card summary of ${id} failed to render`, err);
        }
      }
      const more = el("button", { class: "secondary", title: "The full description, comments and links in the side panel" }, "More");
      more.addEventListener("click", () => this.actions.more(id));
      // A project root (Anders, 2026-11-30): Focus, and right next to it collapse or expand.
      let project: HTMLElement[] = [];
      if (isProject(m)) {
        const focused = this.actions.focused(id);
        const focus = el(
          "button",
          { class: "secondary", title: focused ? "Back to the whole graph" : "This project alone: its issues, and the nodes they share an edge with" },
          focused ? "← Everything" : "Focus",
        );
        focus.addEventListener("click", () => this.actions.focus(id));
        const folded = this.actions.collapsed(id);
        const fold = el(
          "button",
          { class: "secondary", title: folded ? "Show the project with all its issues" : "Draw the project as one node" },
          folded ? "Expand" : "Collapse",
        );
        fold.addEventListener("click", () => this.actions.collapse(id, !folded));
        project = [focus, fold];
      }
      const parts = [
        this.asks(id, sessions),
        summary ? el("p", { class: "summary md" }, ...summary) : null,
        // An open decision takes its answer here too, in a box as small as a session message box (aim-fal.53).
        this.controls.decisionBlock(id, m.openDecision && m.node.status !== "closed", true),
        // More than two sessions: one line each, so the card stays short (it never scrolls).
        this.controls.block(id, m.node.ready, !!m.node.blocked, sessions, sessions.length > 2),
        this.controls.notice(id),
        // A project root takes a change-icon request here too, one row (aim-fal.60).
        this.controls.iconBlock(id, isProject(m), true),
        el("footer", {}, ...(project.length ? [el("span", { class: "project" }, ...project)] : []), more),
      ].filter((c): c is HTMLElement => !!c);
      this.root.replaceChildren(...parts);
    });
    this.root.hidden = false;
  }

  /** What waits on you, or what failed, short, with a link to the side panel for the full text (aim-fal.36): the
   *  questions of waiting sessions, the errors of failed ones. Null when there is neither. */
  private asks(id: string, sessions: Session[]): HTMLElement | null {
    // What the view can answer comes with its controls (aim-fal.53); the rest as text.
    const answerable = sessions.filter((s) => this.controls.answerable(s));
    const questions = sessions.filter((s) => s.state === "waiting" && !answerable.includes(s)).flatMap((s) => s.questions ?? []);
    const errors = sessions.filter((s) => s.state === "failed" && s.error).map((s) => s.error!);
    const waiting = sessions.some((s) => s.state === "waiting");
    const failed = sessions.some((s) => s.state === "failed");
    if (!waiting && !failed) return null;
    const items: HTMLElement[] = [];
    let room = ASKS_MAX;
    for (const s of answerable) {
      if (room <= 0) {
        items.push(el("li", { class: "ask waiting more" }, `${s.prompts!.length} more`));
        continue;
      }
      items.push(...this.controls.promptsBlock(id, s, true, () => this.actions.more(id), room));
      room -= s.prompts!.length;
    }
    for (const q of questions.slice(0, Math.max(0, room))) items.push(el("li", { class: "ask waiting" }, shorten(q, ASK_MAX)));
    if (questions.length > Math.max(0, room)) items.push(el("li", { class: "ask waiting more" }, `${questions.length - Math.max(0, room)} more`));
    if (waiting && !questions.length && !answerable.length) items.push(el("li", { class: "ask waiting" }, "A session waits for you."));
    for (const e of errors.slice(0, 1)) items.push(el("li", { class: "ask failed" }, shorten(e, ASK_MAX)));
    if (errors.length > 1) items.push(el("li", { class: "ask failed more" }, `${errors.length - 1} more failed`));
    if (failed && !errors.length) items.push(el("li", { class: "ask failed" }, "A session failed."));
    const details = el("a", { href: "#", class: "details", title: "The full text in the side panel" }, "Details");
    details.addEventListener("click", (e) => {
      e.preventDefault();
      this.actions.more(id);
    });
    return el("section", { class: "asks" }, el("ul", {}, ...items), details);
  }

  /** Beside the node, on its right unless that runs past the canvas edge, then on its left, and above the row of the
   *  node's title label (its bottom edge at the label's top), so it covers neither the node nor its label; below the
   *  label row where there is no room above. Hidden while the node is out of view. Called after every frame that
   *  moved the camera or the scene. */
  place(cam: Camera, scene: Scene): void {
    if (!this.id || this.root.hidden) return;
    const m = scene.model?.nodes.get(this.id);
    const at = scene.pos.get(this.id);
    if (!m || !at) return;
    const title = baseTitleBox(scene, cam, this.id);
    if (title) return this.placeBeside(cam, title);
    const p = cam.toScreen(at);
    // A box (aim-fal.25): the card beside it, its bottom at the box bottom when the title is inside.
    const nb = screenBox(m, cam);
    const r = nb ? nb.hw : Math.max(2, nodeRadius(m) * cam.k);
    const w = this.root.offsetWidth;
    const h = this.root.offsetHeight;
    const out = p.x + r < 0 || p.x - r > cam.width || p.y + r < 0 || p.y - r > cam.height;
    this.root.style.visibility = out ? "hidden" : "";
    if (out) return;
    // Clear of the knobs of the node (aim-fal.51; Anders: "It's too close to the node, so it overlays on the edges"):
    // on a side with knobs the card starts past their hit areas, so a click on a knob reaches it.
    let rightGap = GAP, leftGap = GAP;
    for (const k of edgeEnds(scene, cam, this.id)) {
      rightGap = Math.max(rightGap, k.at.x + KNOB_HIT + KNOB_CLEAR - (p.x + r));
      leftGap = Math.max(leftGap, p.x - r - (k.at.x - KNOB_HIT - KNOB_CLEAR));
    }
    let left = p.x + r + rightGap;
    const flip = left + w > cam.width - MARGIN && p.x - r - leftGap - w >= MARGIN;
    if (flip) left = p.x - r - leftGap - w;
    left = Math.max(MARGIN, Math.min(left, cam.width - w - MARGIN));
    const row = nb?.lines && !nb.small ? { top: nb.hh + LABEL_CLEAR, bottom: nb.hh + 14 } : labelRow(nb ? nb.hh : r, hasBigLabel(m));
    let top = p.y + row.top - LABEL_CLEAR - h;
    if (top < MARGIN) top = p.y + row.bottom + LABEL_CLEAR;
    top = Math.max(MARGIN, Math.min(top, cam.height - h - MARGIN));
    this.root.style.left = `${Math.round(left)}px`;
    this.root.style.top = `${Math.round(top)}px`;
    this.root.dataset.side = flip ? "left" : "right";
    this.root.dataset.node = `${Math.round(p.x)},${Math.round(p.y)},${r.toFixed(1)}`;
  }

  /** The card of a project root (aim-fal.46): beside the title on its base's top edge, on its right unless that runs
   *  past the canvas edge, its bottom at the title's bottom, so it rises off the base; below the title where there is
   *  no room above. A base has no knobs to keep clear of. */
  private placeBeside(cam: Camera, t: { x0: number; y0: number; x1: number; y1: number }): void {
    const w = this.root.offsetWidth;
    const h = this.root.offsetHeight;
    const out = t.x1 < 0 || t.x0 > cam.width || t.y1 < 0 || t.y0 > cam.height;
    this.root.style.visibility = out ? "hidden" : "";
    if (out) return;
    let left = t.x1 + GAP;
    const flip = left + w > cam.width - MARGIN && t.x0 - GAP - w >= MARGIN;
    if (flip) left = t.x0 - GAP - w;
    left = Math.max(MARGIN, Math.min(left, cam.width - w - MARGIN));
    let top = t.y1 - h;
    if (top < MARGIN) top = t.y1 + LABEL_CLEAR;
    top = Math.max(MARGIN, Math.min(top, cam.height - h - MARGIN));
    this.root.style.left = `${Math.round(left)}px`;
    this.root.style.top = `${Math.round(top)}px`;
    this.root.dataset.side = flip ? "left" : "right";
    this.root.dataset.node = `${Math.round((t.x0 + t.x1) / 2)},${Math.round((t.y0 + t.y1) / 2)},${((t.x1 - t.x0) / 2).toFixed(1)}`;
  }
}
