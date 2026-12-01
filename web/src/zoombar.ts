// The zoom bar in the lower left (aim-fal.54): − and +, a pip for every zoom step between them, Fit and the legend
// toggle. The pips run from the farthest zoom out to the closest in, one per step of the zoom keys and buttons (0.8),
// counted from 100%; those up to the current zoom are filled, the one nearest it stands out (no 100% marker:
// Anders, it isn't the actual size of anything). A click on the pips zooms there, centred where the view is, with the fly-to animation; a drag along them
// zooms as it goes. Under the pointer the pips swell like a dock (aim-fal.89): most at the pointer, less with distance.
import { ZOOM_MAX, ZOOM_MIN, type Camera } from "./camera";
import { SWELL, swell } from "./pip-swell";
import { devControl } from "./dev-controls";

/** One step of the zoom keys and buttons. */
export const ZOOM_STEP = 1.25;

const FIRST = Math.ceil(Math.log(ZOOM_MIN) / Math.log(ZOOM_STEP));
const LAST = Math.floor(Math.log(ZOOM_MAX) / Math.log(ZOOM_STEP));

/** The zoom of step n, counted from 100%. */
function stepK(n: number): number {
  return Math.pow(ZOOM_STEP, n);
}

export class ZoomBar {
  private pips: HTMLElement[] = [];
  private shownK = NaN;

  constructor(private track: HTMLElement, private cam: Camera, private onMove: () => void) {
    for (let n = FIRST; n <= LAST; n++) {
      const pip = document.createElement("span");
      pip.className = "pip";
      this.pips.push(pip);
      track.append(pip);
    }
    track.setAttribute("aria-valuemin", String(Math.round(stepK(FIRST) * 100)));
    track.setAttribute("aria-valuemax", String(Math.round(stepK(LAST) * 100)));
    let down = false;
    const at = (e: PointerEvent): number => {
      // The pip nearest the pointer, by its centre.
      let best = 0, bestD = Infinity;
      this.pips.forEach((p, i) => {
        const r = p.getBoundingClientRect();
        const d = Math.abs(e.clientX - (r.left + r.right) / 2);
        if (d < bestD) (best = i), (bestD = d);
      });
      return stepK(FIRST + best);
    };
    track.addEventListener("pointerdown", (e) => {
      down = true;
      track.setPointerCapture(e.pointerId);
      this.cam.moveTo(this.cam.x, this.cam.y, at(e));
      this.onMove();
      e.stopPropagation();
    });
    // The swell follows the pointer along the bar and settles when it leaves; the heights are in style.css.
    track.addEventListener("pointermove", (e) => {
      for (const p of this.pips) {
        const r = p.getBoundingClientRect();
        const v = swell(e.clientX - (r.left + r.right) / 2);
        p.style.setProperty("--swell", v ? v.toFixed(3) : "0");
      }
      if (!down) return;
      const k = at(e);
      if (Math.abs(Math.log(k / this.cam.k)) < 1e-6) return;
      this.cam.moveTo(this.cam.x, this.cam.y, k, true);
      this.onMove();
    });
    const up = () => (down = false);
    track.addEventListener("pointerup", up);
    track.addEventListener("pointercancel", up);
    track.addEventListener("pointerleave", () => {
      for (const p of this.pips) p.style.removeProperty("--swell");
    });
  }

  /** Shows the zoom of the camera; cheap when it hasn't changed. */
  update(): void {
    const k = this.cam.k;
    if (k === this.shownK) return;
    this.shownK = k;
    const s = Math.log(k) / Math.log(ZOOM_STEP);
    const near = Math.round(s);
    this.pips.forEach((p, i) => {
      const n = FIRST + i;
      p.classList.toggle("on", n <= s + 1e-6);
      p.classList.toggle("here", n === near);
    });
    const pct = Math.round(k * 100);
    this.track.setAttribute("aria-valuenow", String(pct));
    this.track.title = `Zoom ${pct}%: click a pip to zoom there`;
  }
}

/** What folds into the overflow menu, least used first; the legend toggle goes last. − and + never fold. */
const FOLD_ORDER = ["marker", "everything", "reorder", "fit", "legend-toggle"];

/**
 * Keeps every button of the bar reachable however narrow the view (aim-fal.77). The bar gets the width left of the
 * minimap; when it doesn't fit, the pips close up, then go, then the buttons in FOLD_ORDER move one by one into a
 * menu behind "…" that opens upwards. When even − + … don't fit beside the minimap, the bar sits above the minimap
 * and gets the whole width. The buttons themselves move, so their handlers and their hidden state stay as they are.
 * The legend and the Rearrange menu open above the bar wherever it is (`--zoombar-top`).
 */
export class BarFit {
  private more: HTMLButtonElement;
  private menu: HTMLElement;
  private spots = new Map<HTMLElement, Comment>();
  private fitting = false;

  constructor(private bar: HTMLElement, private minimap: HTMLElement) {
    this.more = document.getElementById("zoombar-more") as HTMLButtonElement;
    this.menu = document.getElementById("zoombar-menu")!;
    this.more.addEventListener("click", () => this.open(this.menu.hidden !== false));
    // A pick from the menu closes it; the button's own handler has run by then.
    this.menu.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("button")) this.open(false);
    });
    document.addEventListener("pointerdown", (e) => {
      if (!this.menu.hidden && !this.menu.contains(e.target as Node) && !this.more.contains(e.target as Node)) this.open(false);
    }, true);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !this.menu.hidden) this.open(false);
    });
    window.addEventListener("resize", () => this.fit());
    // A button that shows or hides (Everything, Rearrange, Note) changes what fits.
    const watch = new MutationObserver(() => this.fit());
    for (const id of FOLD_ORDER) watch.observe(document.getElementById(id)!, { attributes: true, attributeFilter: ["hidden"] });
    void document.fonts?.ready.then(() => this.fit());
    this.fit();
  }

  private open(on: boolean): void {
    this.menu.hidden = !on;
    this.more.setAttribute("aria-expanded", String(on));
    if (!on) return;
    // Under the "…", kept inside the window.
    const w = this.menu.offsetWidth;
    const x = Math.min(this.more.getBoundingClientRect().left, window.innerWidth - 10 - w);
    this.menu.style.left = `${Math.max(10, Math.round(x))}px`;
  }

  private fold(el: HTMLElement): void {
    if (this.spots.has(el)) return;
    const spot = document.createComment(el.id);
    el.replaceWith(spot);
    this.spots.set(el, spot);
    this.menu.append(el);
  }

  private unfoldAll(): void {
    for (const [el, spot] of this.spots) spot.replaceWith(el);
    this.spots.clear();
  }

  /** Lays the bar out for the width there is. */
  fit(): void {
    if (this.fitting) return;
    this.fitting = true;
    try {
      this.layout();
    } finally {
      this.fitting = false;
    }
    const top = this.bar.getBoundingClientRect().top;
    document.documentElement.style.setProperty("--zoombar-top", `${Math.round(window.innerHeight - top + 8)}px`);
  }

  private layout(): void {
    const bar = this.bar;
    const left = 10, gap = 10;
    const mm = this.minimap.getBoundingClientRect();
    const besideMinimap = mm.width > 0 ? mm.left - gap - left : window.innerWidth - 2 * left;
    const whole = window.innerWidth - 2 * left;
    // Each step makes the bar narrower; stop at the first that fits.
    const steps: (() => void)[] = [
      () => bar.classList.add("tight"),
      () => bar.classList.add("no-pips"),
      // A hidden button takes no room and stays where it is.
      ...FOLD_ORDER.map((id) => () => {
        const el = document.getElementById(id)!;
        if (el.hidden) return;
        this.fold(el);
        this.more.hidden = false;
      }),
    ];
    const reset = () => {
      this.unfoldAll();
      bar.classList.remove("tight", "no-pips");
      this.more.hidden = true;
    };
    const tryWithin = (room: number): boolean => {
      reset();
      if (bar.offsetWidth <= room) return true;
      for (const step of steps) {
        step();
        if (bar.offsetWidth <= room) return true;
      }
      return false;
    };
    bar.classList.remove("lifted");
    if (tryWithin(besideMinimap)) return this.tidy();
    bar.classList.add("lifted");
    tryWithin(whole);
    this.tidy();
  }

  /** The "…" shows only with something folded behind it; with nothing there, its menu closes. */
  private tidy(): void {
    this.more.hidden = this.spots.size === 0;
    if (this.spots.size === 0) this.open(false);
  }
}

// Dev controls for Anders to tune the swell while aim-fal.89 is open (aim-fal.78). The peaks go to style.css as
// --pip-peak and --pip-here-peak; the defaults match its fallbacks. Once he settles, the values become the defaults
// and these go.
const pipPeak = (name: string) => (v: number) => document.documentElement.style.setProperty(name, `${v}px`);
devControl({ kind: "slider", id: "swell.reach", job: "aim-fal.89", label: "Swell: reach either side (px)", min: 4, max: 60, step: 1, default: SWELL.reach, set: (v) => (SWELL.reach = v) });
devControl({ kind: "slider", id: "swell.peak", job: "aim-fal.89", label: "Swell: pip height under the pointer (px, rest 6)", min: 6, max: 22, step: 0.5, default: 16, set: pipPeak("--pip-peak") });
devControl({ kind: "slider", id: "swell.here", job: "aim-fal.89", label: "Swell: current pip at its peak (px, rest 12)", min: 12, max: 22, step: 0.5, default: 20, set: pipPeak("--pip-here-peak") });
