// Notes at the top (aim-fal.45): one per highlight out of view and per running placer whose frame is out of view.
// A click on a note pans and zooms there; the note then fades, as it does when its target comes into view, runs out,
// or is closed with its "x". A highlight closed or visited stays without a note; a placer gets one again once its
// frame leaves the view again, and after an "x" only once it runs again.
import type { Target } from "./attention";

/** At most this many notes at once, the newest last. */
const MAX = 3;
/** How long a note takes to fade out (style.css, #notes .note.gone). */
const FADE_MS = 400;
/** A clicked note fades once the camera got there (Camera.moveTo takes 550 ms). */
const AFTER_MOVE = 600;

interface Shown {
  el: HTMLElement;
  text: HTMLElement;
  target: Target;
  /** Clicked: it stays until the move is done, then fades. */
  going?: boolean;
}

export class Notes {
  private shown = new Map<string, Shown>();
  /** Keys closed with "x" or visited: no note for them. */
  private dismissed = new Set<string>();

  constructor(
    private root: HTMLElement,
    private go: (t: Target) => void,
  ) {}

  /** Shows a note for each target not dismissed, and fades out the notes whose target left the list. */
  update(targets: Target[]): void {
    const want = targets.filter((t) => !this.dismissed.has(t.key)).slice(-MAX);
    const keys = new Set(want.map((t) => t.key));
    for (const [key, s] of this.shown) if (!keys.has(key) && !s.going) this.fade(key, s);
    for (const t of want) {
      const s = this.shown.get(t.key);
      if (s) {
        s.target = t;
        if (s.text.textContent !== t.text) s.text.textContent = t.text;
      } else this.show(t);
    }
  }

  /** A placer that stopped: an "x" on its note no longer holds. */
  forget(keep: (key: string) => boolean): void {
    for (const key of this.dismissed) if (!keep(key)) this.dismissed.delete(key);
  }

  private show(t: Target): void {
    const el = document.createElement("div");
    el.className = `note ${t.kind}`;
    el.setAttribute("role", "status");
    const text = document.createElement("button");
    text.className = "go";
    text.textContent = t.text;
    text.title = t.kind === "placer" ? "Show where the placer works" : "Show the highlight";
    const close = document.createElement("button");
    close.className = "icon close";
    close.textContent = "×";
    close.title = "Dismiss";
    close.setAttribute("aria-label", "Dismiss");
    const s: Shown = { el, text, target: t };
    text.addEventListener("click", () => {
      s.going = true;
      this.go(s.target);
      window.setTimeout(() => {
        // A highlight once seen needs no note again; a placer moves on, so its note may come back.
        if (s.target.kind === "highlight") this.dismissed.add(s.target.key);
        if (this.shown.get(s.target.key) === s) this.fade(s.target.key, s);
      }, AFTER_MOVE);
    });
    close.addEventListener("click", () => {
      this.dismissed.add(s.target.key);
      this.fade(s.target.key, s);
    });
    el.append(text, close);
    this.root.append(el);
    this.shown.set(t.key, s);
  }

  private fade(key: string, s: Shown): void {
    this.shown.delete(key);
    s.el.classList.add("gone");
    s.el.querySelectorAll("button").forEach((b) => (b.disabled = true));
    window.setTimeout(() => s.el.remove(), FADE_MS);
  }
}
