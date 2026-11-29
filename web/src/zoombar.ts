// The zoom bar in the lower left (aim-fal.54): − and +, a pip for every zoom step between them, Fit and the legend
// toggle. The pips run from the farthest zoom out to the closest in, one per step of the zoom keys and buttons (0.8),
// counted from 100%; those up to the current zoom are filled, the one nearest it stands out (no 100% marker:
// Anders, it isn't the actual size of anything). A click on the pips zooms there, centred where the view is, with the fly-to animation; a drag along them
// zooms as it goes.
import { ZOOM_MAX, ZOOM_MIN, type Camera } from "./camera";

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
    track.addEventListener("pointermove", (e) => {
      if (!down) return;
      const k = at(e);
      if (Math.abs(Math.log(k / this.cam.k)) < 1e-6) return;
      this.cam.moveTo(this.cam.x, this.cam.y, k, true);
      this.onMove();
    });
    const up = () => (down = false);
    track.addEventListener("pointerup", up);
    track.addEventListener("pointercancel", up);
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
