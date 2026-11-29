// The whole graph in a corner, with the viewport on it. Drag in it to move the view.
import type { Camera } from "./camera";
import type { Scene } from "./scene";
import type { Palette } from "./theme";

export class Minimap {
  private ctx: CanvasRenderingContext2D;
  private box: [number, number, number, number] = [0, 0, 1, 1];
  private scale = 1;
  private ox = 0;
  private oy = 0;

  constructor(private canvas: HTMLCanvasElement, private cam: Camera, private onMove: () => void) {
    this.ctx = canvas.getContext("2d")!;
    let down = false;
    const move = (e: PointerEvent) => {
      const r = canvas.getBoundingClientRect();
      const w = this.toWorld(e.clientX - r.left, e.clientY - r.top);
      this.cam.moveTo(w.x, w.y, this.cam.k, true);
      this.onMove();
    };
    canvas.addEventListener("pointerdown", (e) => {
      down = true;
      canvas.setPointerCapture(e.pointerId);
      move(e);
      e.stopPropagation();
    });
    canvas.addEventListener("pointermove", (e) => down && move(e));
    canvas.addEventListener("pointerup", () => (down = false));
    canvas.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
  }

  private toWorld(mx: number, my: number) {
    return { x: (mx - this.ox) / this.scale + this.box[0], y: (my - this.oy) / this.scale + this.box[1] };
  }

  draw(scene: Scene, pal: Palette): void {
    const dpr = window.devicePixelRatio || 1;
    const cw = this.canvas.clientWidth, ch = this.canvas.clientHeight;
    if (this.canvas.width !== Math.round(cw * dpr) || this.canvas.height !== Math.round(ch * dpr)) {
      this.canvas.width = Math.round(cw * dpr);
      this.canvas.height = Math.round(ch * dpr);
    }
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    const model = scene.model;
    // The nodes only when they moved (or theme or size changed); panning redraws just the viewport box.
    const key = `${scene.version}|${pal.bg}|${cw}x${ch}@${dpr}`;
    if (key !== this.layerKey) {
      if (!this.drawLayer(scene, pal, cw, ch, dpr)) return;
      this.layerKey = key;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(this.layer, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!model) return;
    const tx = (x: number) => (x - this.box[0]) * this.scale + this.ox;
    const ty = (y: number) => (y - this.box[1]) * this.scale + this.oy;
    const a = this.cam.toWorld(0, 0), z = this.cam.toWorld(this.cam.width, this.cam.height);
    ctx.fillStyle = pal.minimapView;
    ctx.strokeStyle = pal.ready;
    ctx.lineWidth = 1;
    ctx.fillRect(tx(a.x), ty(a.y), (z.x - a.x) * this.scale, (z.y - a.y) * this.scale);
    ctx.strokeRect(tx(a.x), ty(a.y), (z.x - a.x) * this.scale, (z.y - a.y) * this.scale);
  }

  private layer = document.createElement("canvas");
  private layerKey = "";

  private drawLayer(scene: Scene, pal: Palette, cw: number, ch: number, dpr: number): boolean {
    this.layer.width = Math.round(cw * dpr);
    this.layer.height = Math.round(ch * dpr);
    const ctx = this.layer.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = pal.bg;
    ctx.globalAlpha = 0.92;
    ctx.fillRect(0, 0, cw, ch);
    ctx.globalAlpha = 1;
    const b = scene.bounds();
    const model = scene.model;
    if (!b || !model) return false;
    const pad = 30;
    this.box = [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad];
    const bw = this.box[2] - this.box[0], bh = this.box[3] - this.box[1];
    this.scale = Math.min(cw / bw, ch / bh);
    this.ox = (cw - bw * this.scale) / 2;
    this.oy = (ch - bh * this.scale) / 2;
    const tx = (x: number) => (x - this.box[0]) * this.scale + this.ox;
    const ty = (y: number) => (y - this.box[1]) * this.scale + this.oy;
    for (const [id, p] of scene.pos) {
      const m = model.nodes.get(id);
      if (!m || m.foldedInto) continue;
      ctx.fillStyle =
        m.visual === "active" ? pal.active : m.visual === "ready" ? pal.ready : m.visual === "done" ? pal.done : pal.waiting;
      ctx.globalAlpha = (m.visual === "deferred" ? 0.4 : m.satelliteOf ? 0.5 : 0.9) * (m.faded ? 0.35 : 1) * (m.dim ? 0.18 : 1);
      const r = !m.parent && m.children.length ? 2.5 : m.satelliteOf ? 0.8 : 1.4;
      ctx.fillRect(tx(p.x) - r, ty(p.y) - r, r * 2, r * 2);
    }
    ctx.globalAlpha = 1;
    return true;
  }
}
