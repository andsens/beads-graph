// Drawing the scene on canvas, and hit-testing against the same geometry.
import type { Camera } from "./camera";
import { RING, type Point } from "./layout";
import type { ModelNode } from "./model";
import type { Scene } from "./scene";
import type { Palette } from "./theme";
import type { Session } from "./types";

export interface RenderState {
  selected?: string;
  hovered?: string;
  /** Node to pulse after a focus, with the time the pulse started. */
  pulse?: { id: string; start: number };
  sessions: Map<string, Session[]>;
}

const SESSION_URGENCY = ["waiting", "failed", "running", "idle", "done"];

/** Radius in layout units. */
export function nodeRadius(m: ModelNode): number {
  if (m.satelliteOf) return 4.5;
  let r = m.node.type === "epic" ? 15 : m.node.type === "feature" ? 11 : 8;
  if (!m.parent && m.children.length > 0) r += 5;
  if (m.visual === "done") r *= 0.75;
  return r;
}

function screenRadius(m: ModelNode, cam: Camera): number {
  return Math.max(2, nodeRadius(m) * cam.k);
}

export function hitTest(scene: Scene, cam: Camera, sx: number, sy: number): string | undefined {
  const model = scene.model;
  if (!model) return undefined;
  const order = scene.drawOrder();
  let best: string | undefined;
  let bestD = Infinity;
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i]!;
    const p = scene.pos.get(id);
    if (!p || model.nodes.get(id)!.hidden) continue;
    const s = cam.toScreen(p);
    const d = Math.hypot(s.x - sx, s.y - sy);
    const r = screenRadius(model.nodes.get(id)!, cam) + 4;
    if (d <= r && d < bestD) {
      best = id;
      bestD = d;
    }
  }
  return best;
}

export function topSession(list: Session[] | undefined): Session | undefined {
  if (!list?.length) return undefined;
  return [...list].sort((a, b) => urgency(a.state) - urgency(b.state))[0];
}

function urgency(s: string): number {
  const i = SESSION_URGENCY.indexOf(s);
  return i < 0 ? SESSION_URGENCY.length : i;
}

export function render(ctx: CanvasRenderingContext2D, scene: Scene, cam: Camera, pal: Palette, st: RenderState, now: number): void {
  const { width, height } = cam;
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, width, height);
  const model = scene.model;
  if (!model) return;

  const order = scene.drawOrder();
  const S = (id: string) => cam.toScreen(scene.pos.get(id) ?? { x: 0, y: 0 });
  const FADED = 0.3;
  const alpha = (id: string) => (scene.alpha.get(id) ?? 1) * (model.nodes.get(id)?.faded ? FADED : 1);

  // Ring guides around each sun with planets: depth reads as distance.
  ctx.lineWidth = 1;
  ctx.strokeStyle = pal.ringGuide;
  for (const sun of scene.ideal?.suns ?? []) {
    const m = model.nodes.get(sun.id)!;
    if (m.children.length === 0 || m.hidden) continue;
    const c = S(sun.id);
    const maxRing = model.maxRing.get(sun.id) ?? 0;
    for (let i = 1; i <= maxRing; i++) {
      const r = i * RING * cam.k;
      if (r < 6) continue;
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // Tree spokes: parent to child, faint.
  ctx.strokeStyle = pal.edgeTree;
  ctx.lineWidth = 1;
  ctx.setLineDash([]);
  ctx.beginPath();
  for (const id of order) {
    const m = model.nodes.get(id)!;
    if (!m.parent || m.satelliteOf || m.faded || m.hidden || model.nodes.get(m.parent)!.hidden) continue;
    const a = S(m.parent);
    const b = S(id);
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
  }
  ctx.stroke();

  // Graph edges: blocks solid with an arrow towards the dependent (work flows outwards), the rest dashed.
  for (const e of model.edges) {
    if (e.type === "parent-child") continue;
    const from = model.nodes.get(e.from)!;
    const to = model.nodes.get(e.to)!;
    if (from.hidden || to.hidden) continue;
    const a = S(e.to);
    const b = S(e.from);
    const quiet = from.visual === "done" && to.visual === "done";
    const blocks = e.type === "blocks";
    ctx.globalAlpha = Math.min(alpha(e.from), alpha(e.to)) * (quiet ? 0.35 : blocks ? 0.9 : 0.6);
    ctx.strokeStyle = blocks ? pal.edgeBlocks : pal.edgeRelated;
    ctx.lineWidth = blocks ? 1.4 : 1;
    ctx.setLineDash(blocks ? [] : [4, 4]);
    const rb = screenRadius(from, cam);
    const ra = screenRadius(to, cam);
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < ra + rb + 2) continue;
    const ux = dx / len, uy = dy / len;
    const sx = a.x + ux * ra, sy = a.y + uy * ra;
    const ex = b.x - ux * (rb + 2), ey = b.y - uy * (rb + 2);
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(ex, ey);
    ctx.stroke();
    if (blocks) {
      ctx.setLineDash([]);
      ctx.fillStyle = pal.edgeBlocks;
      ctx.beginPath();
      ctx.moveTo(ex, ey);
      ctx.lineTo(ex - ux * 8 - uy * 4, ey - uy * 8 + ux * 4);
      ctx.lineTo(ex - ux * 8 + uy * 4, ey - uy * 8 - ux * 4);
      ctx.closePath();
      ctx.fill();
    }
  }
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;

  // Nodes.
  for (const id of order) {
    const m = model.nodes.get(id)!;
    if (m.hidden) continue;
    const c = S(id);
    const r = screenRadius(m, cam);
    if (c.x < -50 || c.y < -50 || c.x > width + 50 || c.y > height + 50) continue;
    ctx.globalAlpha = alpha(id);
    drawNode(ctx, m, c, r, pal, now);
    if (m.waitsOnMe) drawMeMarker(ctx, c, r, pal);
    const sess = st.sessions.get(id);
    if (sess?.length) drawSessionBadge(ctx, c, r, sess, pal, now);
    if (st.selected === id || st.hovered === id) {
      ctx.strokeStyle = pal.selection;
      ctx.lineWidth = st.selected === id ? 2 : 1;
      ctx.beginPath();
      ctx.arc(c.x, c.y, r + 4, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;

  if (st.pulse) {
    const t = (now - st.pulse.start) / 1200;
    const p = scene.pos.get(st.pulse.id);
    const m = model.nodes.get(st.pulse.id);
    if (t >= 0 && t < 1 && p && m) {
      const c = cam.toScreen(p);
      ctx.strokeStyle = pal.me;
      ctx.globalAlpha = 1 - t;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(c.x, c.y, screenRadius(m, cam) + 6 + t * 40, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  drawLabels(ctx, scene, cam, pal, st);
}

function drawNode(ctx: CanvasRenderingContext2D, m: ModelNode, c: Point, r: number, pal: Palette, now: number): void {
  const circle = (rad: number) => {
    ctx.beginPath();
    ctx.arc(c.x, c.y, rad, 0, Math.PI * 2);
  };
  if (m.satelliteOf || m.node.type === "decision") {
    // Decisions: small, a diamond so they read as a different kind of thing.
    const open = m.node.status !== "closed";
    ctx.fillStyle = m.openDecision ? pal.me : open ? pal.waiting : pal.done;
    ctx.beginPath();
    ctx.moveTo(c.x, c.y - r * 1.25);
    ctx.lineTo(c.x + r * 1.25, c.y);
    ctx.lineTo(c.x, c.y + r * 1.25);
    ctx.lineTo(c.x - r * 1.25, c.y);
    ctx.closePath();
    ctx.fill();
    return;
  }
  switch (m.visual) {
    case "done":
      ctx.fillStyle = pal.done;
      circle(r);
      ctx.fill();
      break;
    case "active": {
      const breathe = 0.5 + 0.5 * Math.sin(now / 450);
      ctx.fillStyle = pal.active;
      ctx.save();
      ctx.globalAlpha *= 0.18 + 0.12 * breathe;
      circle(r + 5 + 2 * breathe);
      ctx.fill();
      ctx.restore();
      circle(r);
      ctx.fill();
      break;
    }
    case "ready":
      ctx.fillStyle = pal.ready;
      ctx.save();
      ctx.globalAlpha *= 0.2;
      circle(r + 5);
      ctx.fill();
      ctx.restore();
      circle(r);
      ctx.fill();
      break;
    case "waiting":
      ctx.save();
      ctx.globalAlpha *= 0.75;
      ctx.fillStyle = pal.bg;
      circle(r);
      ctx.fill();
      ctx.strokeStyle = pal.waiting;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();
      break;
    case "deferred":
      ctx.save();
      ctx.globalAlpha *= 0.6;
      ctx.fillStyle = pal.bg;
      circle(r);
      ctx.fill();
      ctx.strokeStyle = pal.deferred;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([2.5, 2.5]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
      break;
  }
}

function drawMeMarker(ctx: CanvasRenderingContext2D, c: Point, r: number, pal: Palette): void {
  // A small flag at the upper left: this waits on you.
  const x = c.x - r * 0.75 - 3, y = c.y - r * 0.75 - 3;
  ctx.fillStyle = pal.me;
  ctx.strokeStyle = pal.bg;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(x, y, 4.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
}

function drawSessionBadge(ctx: CanvasRenderingContext2D, c: Point, r: number, sessions: Session[], pal: Palette, now: number): void {
  const top = topSession(sessions)!;
  const color = pal.session[top.state] ?? pal.session.idle!;
  const x = c.x + r * 0.75 + 5, y = c.y - r * 0.75 - 5;
  const label = sessions.length > 1 ? String(sessions.length) : "";
  ctx.font = "600 9px system-ui, sans-serif";
  const w = Math.max(12, label ? ctx.measureText(label).width + 8 : 12);
  if (top.state === "waiting") {
    const t = (now % 1400) / 1400;
    ctx.save();
    ctx.globalAlpha *= 0.4 * (1 - t);
    ctx.fillStyle = color;
    roundRect(ctx, x - w / 2 - 4 * t, y - 6 - 4 * t, w + 8 * t, 12 + 8 * t, 6 + 4 * t);
    ctx.fill();
    ctx.restore();
  }
  ctx.fillStyle = color;
  ctx.strokeStyle = pal.bg;
  ctx.lineWidth = 1.5;
  roundRect(ctx, x - w / 2, y - 6, w, 12, 6);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = pal.bg;
  if (label) {
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, x, y + 0.5);
  } else {
    // A play mark: a session works here.
    ctx.beginPath();
    ctx.moveTo(x - 2, y - 3);
    ctx.lineTo(x + 3, y);
    ctx.lineTo(x - 2, y + 3);
    ctx.closePath();
    ctx.fill();
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function labelPriority(m: ModelNode, st: RenderState): number {
  if (st.selected === m.node.id || st.hovered === m.node.id) return 0;
  if (m.faded) return 9;
  if (!m.parent && !m.satelliteOf && m.children.length > 0) return 1;
  if (st.sessions.has(m.node.id) || m.waitsOnMe) return 2;
  switch (m.visual) {
    case "active": return 3;
    case "ready": return 4;
    case "waiting": return 5;
    case "deferred": return 6;
    default: return m.satelliteOf ? 8 : 7;
  }
}

function drawLabels(ctx: CanvasRenderingContext2D, scene: Scene, cam: Camera, pal: Palette, st: RenderState): void {
  const model = scene.model!;
  const candidates: { m: ModelNode; pri: number }[] = [];
  for (const id of scene.drawOrder()) {
    const m = model.nodes.get(id)!;
    if (m.hidden) continue;
    const pri = labelPriority(m, st);
    const r = nodeRadius(m) * cam.k;
    // Level of detail: the closer you zoom, the more labels show.
    const show = pri === 0 || (pri === 1 && cam.k > 0.12) || (pri <= 4 && r >= 4) || r >= 6.5 || (m.satelliteOf && r >= 3.5);
    if (show) candidates.push({ m, pri });
  }
  candidates.sort((a, b) => a.pri - b.pri);
  const placed: [number, number, number, number][] = [];
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (const { m, pri } of candidates) {
    const p = scene.pos.get(m.node.id);
    if (!p) continue;
    const c = cam.toScreen(p);
    if (c.x < -200 || c.y < -50 || c.x > cam.width + 200 || c.y > cam.height + 50) continue;
    const r = screenRadius(m, cam);
    const big = pri === 1;
    ctx.font = `${big ? "600 13px" : m.satelliteOf ? "10.5px" : "11.5px"} system-ui, sans-serif`;
    const max = pri === 0 ? 70 : big ? 40 : 32;
    let text = m.node.title.length > max ? m.node.title.slice(0, max - 1).trimEnd() + "…" : m.node.title;
    if (pri === 0) text = `${m.node.id} · ${text}`;
    const w = ctx.measureText(text).width;
    const h = big ? 16 : 14;
    const box: [number, number, number, number] = [c.x - w / 2 - 2, c.y + r + 3, c.x + w / 2 + 2, c.y + r + 3 + h];
    if (pri !== 0 && placed.some((q) => box[0] < q[2] && box[2] > q[0] && box[1] < q[3] && box[3] > q[1])) continue;
    placed.push(box);
    ctx.globalAlpha = (scene.alpha.get(m.node.id) ?? 1) * (m.visual === "done" || m.visual === "deferred" ? 0.7 : 1) * (m.faded && pri !== 0 ? 0.45 : 1);
    ctx.lineWidth = 3;
    ctx.strokeStyle = pal.bg;
    ctx.lineJoin = "round";
    ctx.strokeText(text, c.x, box[1]);
    ctx.fillStyle = m.visual === "done" || m.visual === "deferred" ? pal.textMuted : pal.text;
    ctx.fillText(text, c.x, box[1]);
  }
  ctx.globalAlpha = 1;
}
