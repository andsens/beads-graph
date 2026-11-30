// Notes at the top: a log of highlights (aim-fal.47) and a note per running placer whose frame is out of view
// (aim-fal.45).
//
// The log: a highlight that comes out of view gets an entry, the newest last, and keeps it after it ran out, then
// marked ended. One that came in view gets none, also when the user pans away from it (Anders, aim-fal.47).
// The ended entries clear 10 s after the next interaction with the graph (the mouse moving over it, a press, a wheel).
// A click on an entry pans and zooms to its box and puts the log back to waiting: the ended entries then clear 10 s
// after the interaction that follows. An entry's "x" drops the entry and ends its highlight in every view; "Clear all"
// drops every entry and ends every highlight (Anders: "Everywhere", "All"). The collapse button folds the log to the
// right into one button with the number of entries, which opens it again. While the pointer is over the log, the
// countdowns pause: those of the highlights, and the clear of the ended entries (Anders: "Mousing over the log should
// pause the countdown").
//
// An entry reads "<who> is highlighting: <label> · <age>", and "· ended" after it ran out (aim-fal.71). The entries are
// right-aligned and at most as wide as the log; a longer one cuts who first, then the label, each with an ellipsis,
// and never the age or "ended" (Anders: "The age is relevant in the highlight. It should always be visible"). Its
// tooltip has the whole text. The log never scrolls sideways.
//
// A placer note: a click pans and zooms to the frame, then the note fades, as it does when the frame comes into view or
// the placer finishes. After its "x" a placer gets a note again only once it runs again.
import { ageText, type Target } from "./attention";

/** At most this many placer notes at once, the newest last. */
const MAX_PLACERS = 3;
/** How long a note takes to fade out (style.css, #notes .note.gone). */
const FADE_MS = 400;
/** A clicked placer note fades once the camera got there (Camera.moveTo takes 550 ms). */
const AFTER_MOVE = 600;
/** Ended entries clear this long after an interaction with the graph (Anders, aim-fal.47). */
const CLEAR_AFTER = 10_000;
/** How often the ages in the log, and on the frames, are brought up to date. */
export const AGE_TICK = 15_000;

interface Shown {
  el: HTMLElement;
  /** The button that goes there, and in it the text: who and label, or the placer's text. */
  go: HTMLElement;
  who: HTMLElement;
  what: HTMLElement;
  /** A log entry: how long ago its highlight came. */
  age: HTMLElement;
  goTitle: string;
  target: Target;
  /** A log entry whose highlight ran out or was replaced. */
  ended?: boolean;
  /** A clicked placer note: it stays until the move is done, then fades. */
  going?: boolean;
}

export interface NotesHost {
  /** Pans and zooms to a target. */
  go(t: Target): void;
  /** Ends the highlight `key`, in every view (an "x" in the log). */
  end(key: string): void;
  /** Ends every highlight, in every view ("Clear all"). */
  endAll(): void;
  /** The pointer is over the log: the countdowns of the highlights pause. */
  pause(): void;
  /** The pointer left the log: they run again. */
  resume(): void;
}

export class Notes {
  private log: HTMLElement;
  private entries: HTMLElement;
  private clearAll: HTMLButtonElement;
  private collapse: HTMLButtonElement;
  /** The folded log: an icon with the number of entries. */
  private expand: HTMLButtonElement;
  private placerRoot: HTMLElement;
  /** The log, by highlight key, oldest first. */
  private logged = new Map<string, Shown>();
  private placers = new Map<string, Shown>();
  /** Placers closed with "x": no note for them. */
  private dismissed = new Set<string>();
  /** Ended entries due to clear, and the timer that clears them. */
  private due = new Set<string>();
  private timer: number | undefined;
  /** When the pending clear happens; while the pointer is over the log, how long it had left instead. */
  private dueAt = 0;
  private dueLeft: number | undefined;
  /** Brings the ages up to date while the log has entries. */
  private ticker: number | undefined;

  constructor(
    root: HTMLElement,
    private host: NotesHost,
  ) {
    this.log = document.createElement("div");
    this.log.className = "log";
    this.log.hidden = true;
    this.entries = document.createElement("div");
    this.entries.className = "entries";
    this.clearAll = document.createElement("button");
    this.clearAll.className = "clear-all";
    this.clearAll.textContent = "Clear all";
    this.clearAll.title = "End every highlight, in every view, and empty the log";
    this.clearAll.addEventListener("click", () => {
      for (const key of [...this.logged.keys()]) this.drop(key, false);
      this.host.endAll();
    });
    this.collapse = document.createElement("button");
    this.collapse.className = "icon collapse";
    this.collapse.textContent = "\u203A";
    this.collapse.title = "Fold the log to the right";
    this.collapse.setAttribute("aria-label", this.collapse.title);
    this.collapse.addEventListener("click", () => this.fold(true));
    const bar = document.createElement("div");
    bar.className = "bar";
    bar.append(this.clearAll, this.collapse);
    this.expand = document.createElement("button");
    this.expand.className = "expand";
    this.expand.title = "Open the log of highlights";
    this.expand.addEventListener("click", () => this.fold(false));
    this.log.append(this.entries, bar, this.expand);
    this.log.addEventListener("pointerenter", () => {
      if (this.timer !== undefined) {
        window.clearTimeout(this.timer);
        this.timer = undefined;
        this.dueLeft = Math.max(0, this.dueAt - performance.now());
      }
      this.host.pause();
    });
    this.log.addEventListener("pointerleave", () => {
      const left = this.dueLeft;
      this.dueLeft = undefined;
      if (left !== undefined) this.startClear(left);
      this.host.resume();
    });
    this.placerRoot = document.createElement("div");
    this.placerRoot.className = "placers";
    root.append(this.log, this.placerRoot);
  }

  /** Logs each highlight out of view that has no entry yet, marks the entries whose highlight is gone as ended, and
   *  shows a note for each placer target not dismissed. */
  update(targets: Target[]): void {
    const live = new Set<string>();
    for (const t of targets) {
      if (t.kind !== "highlight") continue;
      live.add(t.key);
      const s = this.logged.get(t.key);
      if (s) {
        s.target = t;
        this.fill(s);
      } else if (t.out) this.logEntry(t);
    }
    for (const s of this.logged.values()) if (!s.ended && !live.has(s.target.key)) this.markEnded(s);

    const want = targets.filter((t) => t.kind === "placer" && !this.dismissed.has(t.key)).slice(-MAX_PLACERS);
    const keys = new Set(want.map((t) => t.key));
    for (const [key, s] of this.placers) if (!keys.has(key) && !s.going) this.fade(this.placers, key, s);
    for (const t of want) {
      const s = this.placers.get(t.key);
      if (s) {
        s.target = t;
        this.fill(s);
      } else this.placerNote(t);
    }
  }

  /** The user moved the mouse over the graph, pressed on it or turned the wheel over it: the entries ended by now
   *  clear CLEAR_AFTER later. While that is pending, further interactions change nothing. */
  interacted(): void {
    if (this.timer !== undefined || this.dueLeft !== undefined) return;
    for (const [key, s] of this.logged) if (s.ended) this.due.add(key);
    if (!this.due.size) return;
    this.startClear(CLEAR_AFTER);
  }

  /** The entries due clear `ms` from now. */
  private startClear(ms: number): void {
    this.dueAt = performance.now() + ms;
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      for (const key of this.due) {
        const s = this.logged.get(key);
        if (s) this.fade(this.logged, key, s);
      }
      this.due.clear();
      this.sync();
    }, ms);
  }

  /** A placer that stopped: an "x" on its note no longer holds. */
  forget(keep: (key: string) => boolean): void {
    for (const key of this.dismissed) if (key.startsWith("p:") && !keep(key)) this.dismissed.delete(key);
  }

  private logEntry(t: Target): void {
    const s = this.note(t, "Show the highlight", "Drop the highlight");
    s.go.addEventListener("click", () => {
      this.host.go(s.target);
      // Back to waiting: nothing clears until the next interaction with the graph.
      window.clearTimeout(this.timer);
      this.timer = undefined;
      this.dueLeft = undefined;
      this.due.clear();
    });
    s.el.querySelector(".close")!.addEventListener("click", () => this.drop(s.target.key));
    this.entries.append(s.el);
    this.logged.set(t.key, s);
    this.sync();
    this.entries.scrollTop = this.entries.scrollHeight;
  }

  private markEnded(s: Shown): void {
    s.ended = true;
    s.el.classList.add("ended");
    s.goTitle = "Show where the highlight was";
    this.fill(s);
  }

  /** Drops an entry, and with `end` its highlight, in every view. */
  private drop(key: string, end = true): void {
    const s = this.logged.get(key);
    if (!s) return;
    this.due.delete(key);
    if (end) this.host.end(key);
    this.fade(this.logged, key, s);
    this.sync();
  }

  private fold(folded: boolean): void {
    this.log.classList.toggle("folded", folded);
    this.sync();
    (folded ? this.expand : this.collapse).focus();
  }

  private placerNote(t: Target): void {
    const s = this.note(t, "Show where the placer works", "Dismiss");
    s.go.addEventListener("click", () => {
      s.going = true;
      this.host.go(s.target);
      window.setTimeout(() => {
        if (this.placers.get(s.target.key) === s) this.fade(this.placers, s.target.key, s);
      }, AFTER_MOVE);
    });
    s.el.querySelector(".close")!.addEventListener("click", () => {
      this.dismissed.add(s.target.key);
      this.fade(this.placers, s.target.key, s);
    });
    this.placerRoot.append(s.el);
    this.placers.set(t.key, s);
  }

  private note(t: Target, goTitle: string, closeTitle: string): Shown {
    const el = document.createElement("div");
    el.className = `note ${t.kind}`;
    el.setAttribute("role", "status");
    const go = document.createElement("button");
    go.className = "go";
    const span = (cls: string) => {
      const e = document.createElement("span");
      e.className = cls;
      return e;
    };
    const who = span("who"), what = span("what"), age = span("age");
    go.append(who, what, age);
    const close = document.createElement("button");
    close.className = "icon close";
    close.textContent = "×";
    close.title = closeTitle;
    close.setAttribute("aria-label", closeTitle);
    el.append(go, close);
    const s: Shown = { el, go, who, what, age, goTitle, target: t };
    this.fill(s);
    return s;
  }

  /** Writes a note's text from its target: for a highlight who, " is highlighting: <label>" and the age apart, so
   *  only the first two are cut; the whole text in the tooltip. */
  private fill(s: Shown): void {
    const t = s.target;
    const set = (e: HTMLElement, v: string) => {
      if (e.textContent !== v) e.textContent = v;
    };
    const highlight = t.kind === "highlight" && t.who !== undefined;
    set(s.who, highlight ? t.who! : "");
    set(s.what, highlight ? (t.label ? ` is highlighting: ${t.label}` : " is highlighting") : t.text);
    const age = t.came === undefined ? "" : ageText(performance.now() - t.came);
    set(s.age, age);
    const title = `${t.text}${age ? ` \u00B7 ${age}` : ""}${s.ended ? " \u00B7 ended" : ""}\n${s.goTitle}`;
    if (s.go.title !== title) s.go.title = title;
  }

  /** The log shows while it has entries, fading ones too; folded, as the number of entries. */
  private sync(): void {
    this.log.hidden = this.entries.childElementCount === 0;
    if (this.logged.size && this.ticker === undefined) {
      this.ticker = window.setInterval(() => {
        for (const s of this.logged.values()) this.fill(s);
      }, AGE_TICK);
    } else if (!this.logged.size && this.ticker !== undefined) {
      window.clearInterval(this.ticker);
      this.ticker = undefined;
    }
    const n = this.logged.size;
    this.expand.textContent = String(n);
    this.expand.setAttribute("aria-label", `Open the log of highlights, ${n} ${n === 1 ? "entry" : "entries"}`);
  }

  private fade(from: Map<string, Shown>, key: string, s: Shown): void {
    from.delete(key);
    s.el.classList.add("gone");
    s.el.querySelectorAll("button").forEach((b) => (b.disabled = true));
    window.setTimeout(() => {
      s.el.remove();
      this.sync();
    }, FADE_MS);
  }
}
