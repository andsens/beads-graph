// The session controls of a node, shared by the card and the side panel: its sessions with open and steering, and
// start on a ready node. Steering on a node blocked in br files the message as a comment instead (aim-fal.29).
import { answerDecision, postComment } from "./api";
import { el } from "./dom";
import type { Host } from "./host";
import type { Answer, Prompt, PromptQuestion, Session } from "./types";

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

  /** `changed` runs after a held-back message was filed (or failed): the views showing the node render again. */
  constructor(private host: Host, private changed: (nodeId: string) => void) {}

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
        const ta = el("textarea", { rows: "1", placeholder: q.options.length ? "Or your own answer" : "Your answer", "data-session": qk });
        ta.value = this.typed.get(qk) ?? "";
        if (sent) ta.setAttribute("disabled", "");
        ta.addEventListener("input", () => {
          const had = !!(this.typed.get(qk) ?? "").trim();
          this.typed.set(qk, ta.value);
          // a typed answer replaces the pick of a single choice; re-render only when that changes what shows
          if (!q.multiSelect && picked.size && !had && ta.value.trim()) {
            this.picks.delete(qk);
            this.changed(nodeId);
          } else if (had !== !!ta.value.trim()) this.changed(nodeId);
        });
        ta.addEventListener("keydown", (e) => e.stopPropagation());
        own = ta;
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
    const submit = button("Send answer", "", complete ? undefined : "Answer every question first", () => {
      if (!qs.every((q, i) => answerOf(q, i) !== "")) return;
      send({ behavior: "allow", answers: Object.fromEntries(qs.map((q, i) => [q.question, answerOf(q, i)])) });
    });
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
        const placeholder = blocked
          ? details
            ? "The node is blocked: a message goes to the issue as a comment (Ctrl+Enter)"
            : "Blocked: filed as a comment (Ctrl+Enter)"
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
        details ? this.asks(nodeId, s) : null,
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
    const key = `decision\u0000${id}`;
    const placeholder = compact ? "Your answer, as a comment (Ctrl+Enter)" : "Your answer: it goes on the issue as a comment (Ctrl+Enter)";
    const ta = el("textarea", { rows: compact ? "2" : "3", placeholder, "data-session": key });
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
    };
    send.addEventListener("click", submit);
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        submit();
      }
      e.stopPropagation();
    });
    return el(
      "section",
      { class: "decision-answer" },
      compact ? null : el("h3", {}, "Your answer"),
      el("div", { class: "send" }, ta, send),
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
    // "How the icon should what?").
    const props = { "data-session": `icon\u0000${id}`, "aria-label": "Change icon" };
    const ta: HTMLInputElement | HTMLTextAreaElement = compact
      ? el("input", { ...props, type: "text", placeholder: "Describe the new icon" })
      : el("textarea", { ...props, rows: "2", placeholder: "How the icon should look: an agent redraws it following this (Enter)" });
    ta.value = this.iconDrafts.get(id) ?? "";
    ta.addEventListener("input", () => this.iconDrafts.set(id, ta.value));
    const busy = this.iconSending.has(id);
    const send = el("button", { title: "Start an agent that redraws this project's icon following your text" }, busy ? "Starting…" : "Change icon");
    if (busy) {
      send.setAttribute("disabled", "");
      ta.setAttribute("disabled", "");
    }
    const submit = () => {
      if (!ta.value.trim() || this.iconSending.has(id)) return;
      if (!this.host.changeIcon(id, ta.value)) return;
      this.iconSending.add(id);
      this.iconNotices.delete(id);
      this.changed(id);
    };
    send.addEventListener("click", submit);
    (ta as HTMLElement).addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        submit();
      }
      e.stopPropagation();
    });
    return el(
      "section",
      { class: "change-icon" },
      compact ? null : el("h3", {}, "Change icon"),
      el("div", { class: "send" }, ta, send),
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
