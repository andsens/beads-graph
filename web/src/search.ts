// The search box (aim-fal.48): any text of the loaded graph, bead IDs especially, listed best first in a dropdown
// (Anders: "Highlighting is useless unless completely zoomed out. Soo fuzzy search basically."). An exact ID is the top
// match; picking a match, by Enter or a click, selects that node and opens its side panel ("more").
import { el } from "./dom";
import type { Model, ModelNode } from "./model";

/** Most matches the dropdown lists. */
export const MAX_MATCHES = 8;
/** Characters of description or notes shown around a match. */
const SNIPPET = 90;

export interface Match {
  id: string;
  score: number;
  /** Where the best text match outside ID and title is, to show it: the field and the text around it. */
  snippet?: { field: string; text: string };
}

/** Text fields searched besides ID and title, with their weight. */
const FIELDS: { name: string; weight: number; get: (m: ModelNode) => string | undefined }[] = [
  { name: "label", weight: 25, get: (m) => m.node.labels?.join(" ") },
  { name: "assignee", weight: 20, get: (m) => m.node.assignee },
  { name: "description", weight: 10, get: (m) => m.node.description },
  { name: "acceptance", weight: 8, get: (m) => m.node.acceptance },
  { name: "notes", weight: 8, get: (m) => m.node.notes },
];

/** The node whose ID is exactly the query, case and surrounding space ignored. */
export function exactId(model: Model, query: string): string | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  if (model.nodes.has(q)) return q;
  for (const id of model.nodes.keys()) if (id.toLowerCase() === q) return id;
  return undefined;
}

function tokens(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** Whether `t` starts a word of `text` (both lower case). */
function wordStart(text: string, t: string): boolean {
  let i = text.indexOf(t);
  while (i >= 0) {
    if (i === 0 || !/[\p{L}\p{N}]/u.test(text[i - 1]!)) return true;
    i = text.indexOf(t, i + 1);
  }
  return false;
}

/** The characters of `q` in order in `text`, gaps allowed (both lower case). */
function subsequence(text: string, q: string): boolean {
  let i = 0;
  for (const c of text) if (c === q[i] && ++i === q.length) return true;
  return q.length === 0;
}

/** A piece of `text` around the first place `t` occurs, whitespace folded, at most SNIPPET characters. */
function snippetAt(text: string, t: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const i = flat.toLowerCase().indexOf(t);
  if (i < 0) return flat.slice(0, SNIPPET);
  const start = Math.max(0, i - Math.floor((SNIPPET - t.length) / 3));
  const end = Math.min(flat.length, start + SNIPPET);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`;
}

/** Score of one query word on one node, and where it matched outside ID and title; 0 when it doesn't match. */
function scoreToken(m: ModelNode, t: string): { score: number; field?: string; text?: string } {
  const id = m.node.id.toLowerCase();
  const title = m.node.title.toLowerCase();
  let best = 0;
  if (id === t) best = 100;
  else if (id.startsWith(t)) best = 80;
  else if (id.endsWith(t) && /[.-]/.test(id[id.length - t.length - 1] ?? "")) best = 75;
  else if (id.includes(t)) best = 60;
  if (best < 50 && wordStart(title, t)) best = 50;
  else if (best < 35 && title.includes(t)) best = 35;
  if (best) return { score: best };
  // A word that starts there counts in full; one inside a word ("box" in "sandbox") half.
  let inside: { score: number; field: string; text: string } | undefined;
  for (const f of FIELDS) {
    const text = f.get(m);
    const lower = text?.toLowerCase();
    if (!text || !lower?.includes(t)) continue;
    if (wordStart(lower, t)) return { score: f.weight, field: f.name, text };
    inside ??= { score: f.weight / 2, field: f.name, text };
  }
  return inside ?? { score: 0 };
}

/** The nodes that match every word of the query, best first: an exact ID on top, even of a done issue (Anders: "keep
 *  it top"), then every one in the current scope before every one outside it ("Inside current project matches
 *  higher"; a done one inside above an open one outside: "Closed wins"), then within each, every issue that isn't done
 *  before every done one ("way lower than anything else"), then by score and graph order. Without a match of all words, the IDs and titles that hold the query's characters in
 *  order (typos of omission, "afl48" for aim-fal.48). */
export function search(model: Model, query: string): Match[] {
  const ts = tokens(query);
  if (!ts.length) return [];
  const out: (Match & { m: ModelNode })[] = [];
  for (const m of model.nodes.values()) {
    let score = 0;
    let snippet: Match["snippet"];
    for (const t of ts) {
      const s = scoreToken(m, t);
      if (!s.score) {
        score = 0;
        break;
      }
      score += s.score;
      if (s.field && !snippet) snippet = { field: s.field, text: snippetAt(s.text!, t) };
    }
    if (score) out.push({ id: m.node.id, score, snippet, m });
  }
  if (!out.length) {
    const q = ts.join("");
    for (const m of model.nodes.values()) {
      if (subsequence(m.node.id.toLowerCase(), q)) out.push({ id: m.node.id, score: 2, m });
      else if (subsequence(m.node.title.toLowerCase(), q)) out.push({ id: m.node.id, score: 1, m });
    }
  }
  const exact = exactId(model, query);
  const done = (m: ModelNode) => +(m.visual === "done");
  out.sort((a, b) => +(b.id === exact) - +(a.id === exact) || +a.m.dim - +b.m.dim || done(a.m) - done(b.m) || b.score - a.score || a.m.order - b.m.order);
  return out.map(({ id, score, snippet }) => ({ id, score, snippet }));
}

/** `text` with the places the query words occur in <mark>, as nodes (text goes in as text only). */
function marked(text: string, ts: string[]): (Node | string)[] {
  const lower = text.toLowerCase();
  const hits: [number, number][] = [];
  for (const t of ts) {
    for (let i = lower.indexOf(t); i >= 0; i = lower.indexOf(t, i + t.length)) hits.push([i, i + t.length]);
  }
  hits.sort((a, b) => a[0] - b[0]);
  const out: (Node | string)[] = [];
  let at = 0;
  for (const [s, e] of hits) {
    if (e <= at) continue;
    const from = Math.max(s, at);
    if (from > at) out.push(text.slice(at, from));
    out.push(el("mark", {}, text.slice(from, e)));
    at = e;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

export interface SearchActions {
  model(): Model | undefined;
  /** A match picked from the dropdown: select the node and open its side panel. */
  go(id: string): void;
  /** The icon of the project a node belongs to, small (empty where it has none, to keep the rows aligned). */
  icon?(id: string): HTMLElement;
}

const STATUS_TEXT: Record<string, string> = { done: "done", active: "in progress", ready: "ready", waiting: "blocked", deferred: "deferred" };

export class Search {
  private matches: Match[] = [];
  private active = 0;

  constructor(private input: HTMLInputElement, private list: HTMLElement, private actions: SearchActions) {
    input.addEventListener("input", () => this.update());
    input.addEventListener("focus", () => this.update());
    input.addEventListener("blur", () => {
      // A click on a row lands after the blur: close a moment later.
      window.setTimeout(() => {
        if (document.activeElement !== input) this.close();
      }, 150);
    });
    // A paste fires "input" too: a pasted ID fills the box and lists matches like typing, the exact ID on top
    // (Anders: "exact ID is just the top match now").
    input.addEventListener("keydown", (e) => this.key(e));
    list.addEventListener("mousedown", (e) => e.preventDefault());
  }

  /** Put the caret in the box, its text selected. */
  focus(): void {
    this.input.focus();
    this.input.select();
  }

  private key(e: KeyboardEvent): void {
    switch (e.key) {
      case "ArrowDown":
      case "ArrowUp": {
        if (!this.matches.length) return;
        e.preventDefault();
        const n = Math.min(this.matches.length, MAX_MATCHES);
        this.active = (this.active + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
        this.render();
        break;
      }
      case "Enter": {
        e.preventDefault();
        if (this.matches[this.active]) this.go(this.matches[this.active]!.id);
        break;
      }
      case "Escape":
        e.preventDefault();
        if (this.input.value && !this.list.hidden) this.close();
        else {
          this.input.value = "";
          this.close();
          this.input.blur();
        }
        break;
    }
  }

  private go(id: string): void {
    this.close();
    this.input.blur();
    this.actions.go(id);
  }

  private update(): void {
    const model = this.actions.model();
    this.matches = model ? search(model, this.input.value) : [];
    this.active = 0;
    this.render();
  }

  close(): void {
    this.list.hidden = true;
    this.list.replaceChildren();
    this.input.setAttribute("aria-expanded", "false");
  }

  private render(): void {
    const model = this.actions.model();
    const q = this.input.value.trim();
    if (!model || !q) return this.close();
    const ts = tokens(q);
    const rows: HTMLElement[] = this.matches.slice(0, MAX_MATCHES).map((match, i) => {
      const m = model.nodes.get(match.id)!;
      const row = el(
        "li",
        { role: "option", class: `v-${m.visual}${m.dim ? " dim" : ""}`, "aria-selected": String(i === this.active) },
        this.actions.icon?.(match.id) ?? el("span", { class: "picon none" }),
        el("span", { class: "dot", title: STATUS_TEXT[m.visual] ?? m.node.status }),
        el("span", { class: "id" }, ...marked(m.node.id, ts)),
        el("span", { class: "title" }, ...marked(m.node.title, ts)),
        m.dim ? el("span", { class: "tag", title: `Outside the current scope: picking it switches the view to its idea, ${m.root}` }, "outside view") : null,
        match.snippet ? el("span", { class: "snippet" }, el("span", { class: "field" }, `${match.snippet.field}: `), ...marked(match.snippet.text, ts)) : null,
      );
      row.addEventListener("mouseenter", () => {
        if (this.active === i) return;
        this.active = i;
        for (const [j, r] of [...this.list.children].entries()) r.setAttribute("aria-selected", String(j === i));
      });
      row.addEventListener("click", () => this.go(match.id));
      return row;
    });
    if (!rows.length) rows.push(el("li", { class: "none" }, "No issue matches."));
    else if (this.matches.length > MAX_MATCHES) rows.push(el("li", { class: "none" }, `${this.matches.length - MAX_MATCHES} more; type more to narrow`));
    this.list.replaceChildren(...rows);
    this.list.hidden = false;
    this.input.setAttribute("aria-expanded", "true");
  }
}
