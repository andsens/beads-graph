// The session controls of a node, shared by the card and the side panel: its sessions with open and steering, and
// start on a ready node. Steering on a node blocked in br files the message as a comment instead (aim-fal.29).
import { answerDecision, postComment } from "./api";
import { el } from "./dom";
import type { Host } from "./host";
import { startPick } from "./start-pick";
import { textInput } from "./text-input";
import type { Answer, Prompt, PromptQuestion, Session, Suggest } from "./types";

/** How long an answer shows as sent before the prompt can be answered again, should the session still ask it (the
 *  host reports a refusal on its own side). */
const SENT_HOLD_MS = 10_000;

/** Whitespace folded, cut at a word to at most `max` characters. */
function short(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.–-]+$/, "")}…`;
}

/** The answer to one question: the typed text, or the picked label; for a multiple choice the picked labels in the
 *  order of the options, then the typed text, joined by ", " (as Claude Code answers a multiSelect question). Empty
 *  when there is none. */
export function questionAnswer(q: PromptQuestion, picked: ReadonlySet<string>, typed: string): string {
  const own = typed.trim();
  const labels = q.options.map((o) => o.label).filter((l) => picked.has(l));
  if (q.multiSelect) return [...labels, ...(own ? [own] : [])].join(", ");
  return own || labels[0] || "";
}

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
  /** Drafts of answers to open decisions, per issue, what came of the last one sent, and those on their way. */
  private decisionDrafts = new Map<string, string>();
  private decisionNotices = new Map<string, string>();
  private answering = new Set<string>();
  /** Drafts of icon requests, per project root, what came of the last one, and those sent without an answer yet. */
  private iconDrafts = new Map<string, string>();
  private iconNotices = new Map<string, { ok: boolean; text: string }>();
  private iconSending = new Set<string>();

  /** The model and effort picked for a start in the side panel, per node (aim-fal.87). */
  private startPicks = new Map<string, Suggest>();

  /** `changed` runs after a held-back message was filed (or failed): the views showing the node render again.
   *  `suggestOf` gives a node's suggested model and effort (aim-fal.87). */
  constructor(
    private host: Host,
    private changed: (nodeId: string) => void,
    private suggestOf: (nodeId: string) => Suggest | undefined = () => undefined,
  ) {}

  /** Starts a session on the node, on what {@link startPick} says (aim-fal.87). */
  start(nodeId: string): void {
    this.host.startSession(nodeId, this.pickFor(nodeId));
  }

  private pickFor(nodeId: string): Suggest {
    return startPick(this.suggestOf(nodeId), this.startPicks.get(nodeId), this.host.models);
  }

  /** A model's label in the catalog, else its ID. */
  private modelLabel(id: string): string {
    return this.host.models?.models.find((m) => m.id === id)?.label ?? id;
  }

  /** "model · effort" of a pick, or "" when it has neither. */
  private pickText(pick: Suggest): string {
    const model = pick.model ?? this.host.models?.defaultModel;
    const effort = pick.effort && (this.host.models?.models.find((m) => m.id === model)?.efforts.find((e) => e.id === pick.effort)?.label ?? pick.effort);
    return [pick.model && this.modelLabel(pick.model), effort].filter(Boolean).join(" · ");
  }

  /** The model and effort a start uses (aim-fal.87). In the side panel, with the host's models, two selects that
   *  start on the node's suggestion (or the host's defaults) and can be changed before starting; otherwise a line
   *  saying what the suggestion is, or null without one. */
  private startChoice(nodeId: string, details: boolean): HTMLElement | null {
    const pick = this.pickFor(nodeId);
    const catalog = this.host.models;
    if (!details || !catalog?.models.length) {
      const text = this.pickText(pick);
      return text ? el("span", { class: "start-pick muted small", title: "The model and effort a start uses: suggested for this issue, or picked in its details" }, text) : null;
    }
    const modelId = pick.model ?? catalog.defaultModel ?? "";
    const choices = [...catalog.models];
    // a suggested model the host doesn't offer stays visible, so the start doesn't silently change it
    if (modelId && !choices.some((m) => m.id === modelId)) choices.unshift({ id: modelId, label: `${modelId} (not offered)`, efforts: [] });
    const model = el("select", { "aria-label": "Model", title: "The model the new session runs on" });
    if (!modelId) model.append(el("option", { value: "" }, "Default"));
    for (const m of choices) {
      const o = el("option", { value: m.id }, m.label);
      if (m.id === modelId) o.selected = true;
      model.append(o);
    }
    model.addEventListener("change", () => {
      this.startPicks.set(nodeId, { ...this.startPicks.get(nodeId), model: model.value || undefined });
      this.changed(nodeId);
    });
    const efforts = choices.find((m) => m.id === modelId)?.efforts ?? [];
    let effort: HTMLElement | null = null;
    if (efforts.length) {
      const current = pick.effort ?? choices.find((m) => m.id === modelId)?.defaultEffort;
      const select = el("select", { "aria-label": "Effort", title: "How much the new session thinks" });
      for (const e of efforts) {
        const o = el("option", { value: e.id }, e.label);
        if (e.id === current) o.selected = true;
        select.append(o);
      }
      select.addEventListener("change", () => {
        this.startPicks.set(nodeId, { ...this.startPicks.get(nodeId), effort: select.value });
        this.changed(nodeId);
      });
      effort = el("label", { class: "muted small" }, "Effort ", select);
    }
    const suggested = this.suggestOf(nodeId);
    const note = suggested && (suggested.model || suggested.effort) ? el("span", { class: "muted small" }, `Suggested: ${this.pickText(suggested)}`) : null;
    return el("div", { class: "start-choice" }, el("label", { class: "muted small" }, "Model ", model), effort, note);
  }

  /** Compact rows whose steering box was opened, per session. */
  private expanded = new Set<string>();

  /** Picked options and typed answers of the questions being answered, per session, prompt and question. */
  private picks = new Map<string, Set<string>>();
  private typed = new Map<string, string>();
  /** Prompts answered from here, per session and prompt, with when. */
  private sent = new Map<string, number>();

  /** Whether the view can answer what this session asks (aim-fal.53). */
  answerable(s: Session): boolean {
    return this.host.can("answer") && s.state === "waiting" && !!s.prompts?.length;
  }

  /** The prompts of a waiting session with their answer controls. `compact` (the card): an option or Allow/Deny
   *  answers at once; what needs more (several questions, a multiple choice, a typed answer) opens the side panel
   *  through `more`. */
  promptsBlock(nodeId: string, s: Session, compact: boolean, more?: () => void, max = Infinity): HTMLElement[] {
    const prompts = s.prompts ?? [];
    const items = prompts.slice(0, max).map((p) => this.prompt(nodeId, s, p, compact, more));
    if (prompts.length > max) items.push(el("li", { class: "ask waiting more" }, `${prompts.length - max} more`));
    return items;
  }

  private prompt(nodeId: string, s: Session, p: Prompt, compact: boolean, more?: () => void): HTMLElement {
    const key = `${s.id}\u0000${p.id}`;
    const at = this.sent.get(key);
    const sent = at !== undefined && Date.now() - at < SENT_HOLD_MS;
    const send = (answer: Omit<Answer, "sessionId" | "promptId">) => {
      this.host.answer({ sessionId: s.id, promptId: p.id, ...answer });
      this.sent.set(key, Date.now());
      for (const k of [...this.picks.keys(), ...this.typed.keys()]) {
        if (k.startsWith(`${key}\u0000`)) {
          this.picks.delete(k);
          this.typed.delete(k);
        }
      }
      this.changed(nodeId);
      setTimeout(() => this.changed(nodeId), SENT_HOLD_MS + 50);
    };
    const button = (label: string, cls: string, title: string | undefined, onClick: () => void) => {
      const b = el("button", { class: cls, ...(title ? { title } : {}) }, label);
      if (sent) b.setAttribute("disabled", "");
      b.addEventListener("click", onClick);
      return b;
    };
    const textOf = (t: string) => (compact ? short(t, 140) : t);
    const status = sent ? el("div", { class: "muted small" }, "Answer sent.") : null;
    const qs = p.kind === "question" ? p.questions ?? [] : [];

    // Named answers (a plan approval): one button each.
    if (p.actions?.length) {
      const buttons = p.actions.map((a) => button(a.label, a.behavior === "deny" ? "secondary" : "", undefined, () => send({ behavior: a.behavior, actionId: a.id })));
      return el("li", { class: "ask waiting prompt" }, el("div", { class: "prompt-text" }, textOf(p.text)), el("div", { class: "choices" }, ...buttons), status);
    }
    // A permission, or a question without structured questions: allow or deny.
    if (!qs.length) {
      return el(
        "li",
        { class: "ask waiting prompt" },
        el("div", { class: "prompt-text" }, textOf(p.text)),
        el("div", { class: "choices" }, button("Allow", "", undefined, () => send({ behavior: "allow" })), button("Deny", "secondary", undefined, () => send({ behavior: "deny" }))),
        status,
      );
    }
    // One question with options to pick one of: on the card, a pick answers at once.
    const q0 = qs[0]!;
    if (compact && qs.length === 1 && !q0.multiSelect && q0.options.length) {
      const buttons = q0.options.map((o) => button(o.label, "", o.description, () => send({ behavior: "allow", answers: { [q0.question]: o.label } })));
      if (q0.other && more) buttons.push(button("Own answer…", "secondary", "Type an answer in the side panel", more));
      return el("li", { class: "ask waiting prompt" }, el("div", { class: "prompt-text" }, textOf(q0.question)), el("div", { class: "choices" }, ...buttons), status);
    }
    if (compact) {
      const open = more ? button("Answer…", "secondary", "Answer in the side panel", more) : null;
      return el("li", { class: "ask waiting prompt" }, el("div", { class: "prompt-text" }, textOf(qs.map((q) => q.question).join(" · "))), open ? el("div", { class: "choices" }, open) : null, status);
    }
    // The side panel: every question, its options to pick, a typed answer where taken, then send or decline.
    const answerOf = (q: PromptQuestion, i: number) => questionAnswer(q, this.picks.get(`${key}\u0000${i}`) ?? new Set(), this.typed.get(`${key}\u0000${i}`) ?? "");
    const sendAll = () => {
      if (!qs.every((q, i) => answerOf(q, i) !== "")) return;
      send({ behavior: "allow", answers: Object.fromEntries(qs.map((q, i) => [q.question, answerOf(q, i)])) });
    };
    const blocks = qs.map((q, i) => {
      const qk = `${key}\u0000${i}`;
      const picked = this.picks.get(qk) ?? new Set<string>();
      const options = q.options.map((o) => {
        const on = picked.has(o.label);
        const b = button(o.label, on ? "option on" : "option secondary", o.description, () => {
          const next = new Set(q.multiSelect ? picked : []);
          if (on) next.delete(o.label);
          else next.add(o.label);
          this.picks.set(qk, next);
          if (!q.multiSelect) this.typed.delete(qk);
          this.changed(nodeId);
        });
        b.setAttribute("aria-pressed", on ? "true" : "false");
        return el("li", {}, b, o.description ? el("span", { class: "muted small" }, ` ${o.description}`) : null);
      });
      let own: HTMLElement | null = null;
      if (q.other) {
        // Multi-line like every answer box, so Ctrl+Enter sends the whole answer (aim-fal.74); Enter makes a new line.
        let had = !!(this.typed.get(qk) ?? "").trim();
        own = textInput({
          multiline: true,
          rows: 1,
          placeholder: q.options.length ? "Or your own answer" : "Your answer",
          drafts: this.typed,
          draftKey: qk,
          disabled: sent,
          submit: sendAll,
          input: (value) => {
            const has = !!value.trim();
            // a typed answer replaces the pick of a single choice; re-render only when that changes what shows
            if (!q.multiSelect && picked.size && !had && has) {
              had = has;
              this.picks.delete(qk);
              this.changed(nodeId);
            } else if (had !== has) {
              had = has;
              this.changed(nodeId);
            }
          },
        }).root;
      }
      return el(
        "div",
        { class: "question" },
        q.header ? el("span", { class: "chip" }, q.header) : null,
        el("div", { class: "prompt-text" }, q.question),
        q.multiSelect ? el("div", { class: "muted small" }, "Pick any number") : null,
        options.length ? el("ul", { class: "options" }, ...options) : null,
        own,
      );
    });
    const complete = qs.every((q, i) => answerOf(q, i) !== "");
    const submit = button("Send answer", "", complete ? undefined : "Answer every question first", sendAll);
    if (!complete) submit.setAttribute("disabled", "");
    const decline = button("Decline", "secondary", "Answer none of it: the session goes on without an answer", () => send({ behavior: "deny" }));
    return el("li", { class: "ask waiting prompt" }, ...blocks, el("div", { class: "choices" }, submit, decline), status);
  }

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
        // On the card, a placeholder that fits its two short lines (aim-fal.71).
        const placeholder = blocked ? (details ? "The node is blocked: a message goes to the issue as a comment" : "Blocked: filed as a comment") : "Message to this session";
        const box = textInput({
          multiline: true,
          placeholder,
          drafts: this.drafts,
          draftKey: s.id,
          button: { label: blocked ? "File" : "Send" },
          submit: (value) => {
            const text = value.trim();
            if (blocked) this.holdBack(nodeId, text);
            else {
              this.notices.delete(nodeId);
              this.host.sendMessage(s.id, text);
            }
            box.clear();
          },
        });
        form = box.root;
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
        details ? this.asks(nodeId, s) : null,
        form,
      );
    });
    let start: HTMLElement | null = null;
    if (this.host.can("start-session") && ready) {
      // With a live session on the node, a start makes another one: say so (Anders, on aim-fal.33).
      const live = sessions.some((x) => x.state !== "done");
      const button = el("button", {}, live ? "Start new session" : "Start a session");
      button.addEventListener("click", () => this.start(nodeId));
      const choice = this.startChoice(nodeId, details);
      start = choice ? el("div", { class: "start-row" }, button, choice) : button;
    }
    if (!items.length && !start) return null;
    return el("section", { class: "sessions" }, el("h3", {}, "Sessions"), items.length ? el("ul", {}, ...items) : null, start);
  }

  /** The questions of a waiting session or the error of a failed one, in full; null without either. Answerable
   *  questions come with their controls (aim-fal.53). */
  private asks(nodeId: string, s: Session): HTMLElement | null {
    if (this.answerable(s)) return el("ul", { class: "asks" }, ...this.promptsBlock(nodeId, s, false));
    const texts = s.state === "waiting" ? s.questions ?? [] : s.state === "failed" && s.error ? [s.error] : [];
    if (!texts.length) return null;
    return el("ul", { class: "asks" }, ...texts.map((t) => el("li", { class: `ask ${s.state}` }, t)));
  }

  /** What happened to the last steering message on the node, or null. */
  /** The answer box of an open decision (Anders, on aim-fal.53), in the side panel and, `compact`, on the card
   *  ("Might make sense in the card"), sharing one draft: the text goes onto the issue as a comment and the
   *  open-decision label comes off, through the core; whoever picks the issue up acts on it. With what came of the
   *  last answer sent below it, which stays after the decision is no longer `open`. Null when there is neither. */
  decisionBlock(id: string, open: boolean, compact: boolean): HTMLElement | null {
    const text = this.decisionNotices.get(id);
    const notice = text ? el("p", { class: "notice small" }, text) : null;
    if (!open) return notice;
    const busy = this.answering.has(id);
    const box = textInput({
      multiline: true,
      rows: compact ? 2 : 3,
      placeholder: compact ? "Your answer, as a comment" : "Your answer: it goes on the issue as a comment",
      drafts: this.decisionDrafts,
      draftKey: id,
      focusKey: `decision\u0000${id}`,
      button: { label: "Answer", title: "File the answer as a comment and take the open-decision label off" },
      disabled: busy,
      busyLabel: "Answering…",
      submit: (text) => {
        if (this.answering.has(id)) return;
        this.answering.add(id);
        this.decisionNotices.delete(id);
        this.changed(id);
        answerDecision(id, text)
          .then(() => {
            this.decisionDrafts.delete(id);
            this.decisionNotices.set(id, "Your answer is on the issue as a comment, and the open-decision label came off.");
          })
          .catch((e: unknown) => {
            this.decisionNotices.set(id, `The answer couldn't be filed: ${e instanceof Error ? e.message : String(e)}`);
          })
          .finally(() => {
            this.answering.delete(id);
            this.changed(id);
          });
      },
    });
    return el(
      "section",
      { class: "decision-answer" },
      compact ? null : el("h3", {}, "Your answer"),
      box.root,
      notice,
    );
  }

  /** The host's answer to a change-icon request (aim-fal.60). */
  iconResult(id: string, ok: boolean, message: string): void {
    this.iconSending.delete(id);
    if (ok) this.iconDrafts.delete(id);
    this.iconNotices.set(id, { ok, text: message || (ok ? "Redrawing the icon." : "The redraw couldn't start.") });
    this.changed(id);
  }

  /** Change icon (aim-fal.60, Anders: "A base detail should get a "change icon" prompt input"): on a project root, a
   *  text field and a button that ask the host for an agent that redraws the icon following the text. In the side
   *  panel and, `compact`, on the card, sharing one draft. Only with a host that offers it. */
  iconBlock(id: string, project: boolean, compact: boolean): HTMLElement | null {
    if (!project || !this.host.can("change-icon")) return null;
    const last = this.iconNotices.get(id);
    const notice = last ? el("p", { class: `notice small${last.ok ? "" : " failed"}` }, last.text) : null;
    // On the card one line that takes the row's free width, with a placeholder that fits it (Anders, on aim-fal.71:
    // "How the icon should what?"); in the side panel a box of several lines.
    const busy = this.iconSending.has(id);
    const box = textInput({
      multiline: !compact,
      placeholder: compact ? "New icon" : "How the icon should look: an agent redraws it following this",
      label: "Change icon",
      drafts: this.iconDrafts,
      draftKey: id,
      focusKey: `icon\u0000${id}`,
      button: { label: "Change icon", title: "Start an agent that redraws this project's icon following your text" },
      disabled: busy,
      busyLabel: "Starting…",
      submit: (text) => {
        if (this.iconSending.has(id)) return;
        if (!this.host.changeIcon(id, text)) return;
        this.iconSending.add(id);
        this.iconNotices.delete(id);
        this.changed(id);
      },
    });
    return el(
      "section",
      { class: "change-icon" },
      compact ? null : el("h3", {}, "Change icon"),
      box.root,
      notice,
    );
  }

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
