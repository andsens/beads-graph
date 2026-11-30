// Where work happens (aim-fal.73): the core holds a lock per job that writes the layout and sends the locks whole with
// `event: locks`; the overlay draws each as a viewfinder frame round its nodes, with its holder and age ("Placer
// (aim-fal) is rearranging · 4m"), gliding as its nodes move, fading once it is released, and the log lists it. These
// replace the frames reconstructed from a placer's layout calls (aim-fal.34, aim-fal.41) and the "placer working"
// notes (aim-fal.45). Of `event: attention` the overlay keeps the rings on the nodes a call placed or moved.
//
// Highlights (aim-fal.45): an agent points the user to part of the graph with `graph_highlight`; the core sends
// `event: highlight`, the overlay draws it as a viewfinder frame with the agent's label, until it runs out. Its
// countdown starts only once the user is active on the graph (aim-fal.47, Anders: "no fade out until you move the
// mouse"), so one that comes while they are away is still there when they are back; pointing at the log pauses it. An agent
// may have several at once. A highlight that comes out of view gets an entry in the log at the top (aim-fal.47), and
// every lock an entry there too (notes.ts). The band towards a frame out of view flies there on a click (aim-fal.50).
import type { Camera } from "./camera";
import type { Point } from "./layout";
import type { Scene } from "./scene";
import type { Palette } from "./theme";
import type { Session } from "./types";

/** The data of `event: attention` (contract section 2). */
export interface AttentionEvent {
  agent: string;
  tool: string;
  box: { x0: number; y0: number; x1: number; y1: number };
  ids: string[];
  more?: number;
  moving?: boolean;
}

/** The data of `event: highlight` (contract section 6), and an entry of `GET /api/highlights`: a new highlight, or
 *  (`clear`) the IDs of highlights dropped. */
export type HighlightEvent =
  | {
      id: string;
      agent: string;
      box: { x0: number; y0: number; x1: number; y1: number };
      ids: string[];
      label?: string;
      from?: string;
      seconds: number;
      /** How many seconds ago it came: only in `GET /api/highlights`, for a view that opens later. */
      age?: number;
      clear?: undefined;
    }
  | { clear: string[] };

/** A lock of `GET /api/locks` and `event: locks` (contract section 2, aim-fal.73). */
export interface LockInfo {
  id: string;
  holder: string;
  /** Who holds it, as the host named it: the agent's title. */
  name?: string;
  job: string;
  scope: string;
  ids?: string[];
  /** Seconds since it was taken, when the core sent it. */
  age: number;
  /** The bounds of the outlines of its placed nodes; absent when none is placed. */
  box?: Box;
}

/** The locks of `GET /api/locks` or `event: locks`; undefined for anything else (empty data: fetch them whole). */
export function parseLocks(v: unknown): LockInfo[] | undefined {
  const list = (v as { locks?: unknown } | null)?.locks;
  if (!Array.isArray(list)) return undefined;
  const out: LockInfo[] = [];
  for (const x of list) {
    const l = x as Partial<LockInfo> | null;
    if (!l || typeof l.id !== "string" || !l.id || typeof l.holder !== "string" || !l.holder) continue;
    const b = l.box;
    const box = b && [b.x0, b.y0, b.x1, b.y1].every(Number.isFinite) ? { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 } : undefined;
    out.push({
      id: l.id,
      holder: l.holder,
      name: typeof l.name === "string" && l.name.trim() ? l.name.trim() : undefined,
      job: typeof l.job === "string" ? l.job : "manual",
      scope: typeof l.scope === "string" ? l.scope : "",
      ids: Array.isArray(l.ids) ? l.ids.filter((i): i is string => typeof i === "string") : undefined,
      age: Number.isFinite(l.age) && l.age! > 0 ? l.age! : 0,
      box,
    });
  }
  return out;
}

/** Something an entry in the log points to: a highlight still showing, or a lock that holds. `key` stays the same for
 *  as long as it means the same thing: one highlight (its ID), one lock (`l:<ID>`). */
export interface Target {
  key: string;
  kind: "highlight" | "lock";
  text: string;
  /** Where a click flies; a lock with no placed node has none. */
  box?: Box;
  /** Its box lies wholly out of view, and for a highlight also did when it came: one that came in view never gets an
   *  entry, also when the user pans away from it (Anders, aim-fal.47). */
  out: boolean;
  /** Who highlights or holds the lock, and what follows ("is highlighting: <label>", "is rearranging"); when it came
   *  (performance.now()), for the entry's age (aim-fal.71). */
  who?: string;
  what?: string;
  label?: string;
  came?: number;
}

interface Highlight {
  agent: string;
  box: Box;
  /** The box the core sent, padded; `box` is this grown round the bases of the roots it names (aim-fal.70). */
  core: Box;
  ids: string[];
  label?: string;
  from?: string;
  /** How long it holds once its countdown starts, or (paused) what it had left. */
  ms: number;
  /** When this view got it, and when it starts to fade: unset until the user is active, and while the countdown is
   *  paused. */
  start: number;
  /** When it came to the core, for its age (aim-fal.71): `start`, less the `age` of a highlight from the list. */
  came: number;
  until?: number;
  /** Its box was in view when the view first looked: no log entry, ever. */
  cameInView?: boolean;
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** The frame of a lock: where it glides from and to (none while none of its nodes is placed), when the glide started,
 *  when the lock was taken, and once it was released, when its frame started to fade. */
interface LockFrame {
  lock: LockInfo;
  /** The box the core sent, padded; `to` is this grown round the base of the idea it locks (aim-fal.70). */
  core?: Box;
  from?: Box;
  to?: Box;
  moved: number;
  came: number;
  ended?: number;
}

/** A frame or highlight fades out over this long. */
const FADE = 2000;
const GLIDE = 350;
/** The ring on a node a call placed or moved. */
const RING = 1400;
/** Layout units around the box, so a frame round one node doesn't sit on it. */
const PAD = 26;

export function parseAttention(data: string): AttentionEvent | undefined {
  try {
    const e = JSON.parse(data) as AttentionEvent;
    const b = e?.box;
    if (!b || ![b.x0, b.y0, b.x1, b.y1].every(Number.isFinite)) return undefined;
    return { ...e, agent: typeof e.agent === "string" && e.agent ? e.agent : "placer", ids: Array.isArray(e.ids) ? e.ids : [] };
  } catch {
    return undefined;
  }
}

export function parseHighlight(v: unknown): HighlightEvent | undefined {
  const c = (v as { clear?: unknown } | null)?.clear;
  if (Array.isArray(c)) return { clear: c.filter((x): x is string => typeof x === "string") };
  const e = v as Extract<HighlightEvent, { id: string }> | null;
  if (!e || typeof e.id !== "string" || !e.id || typeof e.agent !== "string" || !e.agent) return undefined;
  const b = e.box;
  if (!b || ![b.x0, b.y0, b.x1, b.y1].every(Number.isFinite)) return undefined;
  const text = (t: unknown) => (typeof t === "string" && t.trim() ? t.trim() : undefined);
  return {
    id: e.id,
    agent: e.agent,
    box: b,
    ids: Array.isArray(e.ids) ? e.ids.filter((x): x is string => typeof x === "string") : [],
    label: text(e.label),
    from: text(e.from),
    seconds: Number.isFinite(e.seconds) && e.seconds > 0 ? e.seconds : 30,
    age: Number.isFinite(e.age) && e.age! > 0 ? e.age : 0,
  };
}

export class Attention {
  /** The locks the core holds, by ID, and those released, fading. */
  private locks = new Map<string, LockFrame>();
  /** The highlights, by their ID from the core, oldest first. */
  private highlights = new Map<string, Highlight>();
  private rings = new Map<string, number>();
  /** The user points at the log: no countdown runs (Anders, aim-fal.47: "Mousing over the log should pause the
   *  countdown"). */
  private paused = false;

  /** The bounds of the base of a root drawn as its base, in layout units; none for any other node. Set by the view. */
  baseBounds: (id: string) => Box | undefined = () => undefined;

  /** A highlight's box grown round the bases of the roots it names: a highlight on a root drawn as its base frames the
   *  base, not the spot of the root inside it (aim-fal.70). */
  private grown(core: Box, ids: string[]): Box {
    const b = { ...core };
    for (const id of ids) {
      const r = this.baseBounds(id);
      if (!r) continue;
      b.x0 = Math.min(b.x0, r.x0 - PAD);
      b.y0 = Math.min(b.y0, r.y0 - PAD);
      b.x1 = Math.max(b.x1, r.x1 + PAD);
      b.y1 = Math.max(b.y1, r.y1 + PAD);
    }
    return b;
  }

  /** The bases changed (they came, or a project collapsed or expanded): the highlights and locks frame them again. */
  rebox(): void {
    for (const h of this.highlights.values()) h.box = this.grown(h.core, h.ids);
    for (const f of this.locks.values()) if (f.core) f.from = f.to = this.grown(f.core, lockRoots(f.lock));
  }

  /** A layout call: the nodes it placed or moved get a ring. Where it looked no longer gets a frame of its own: the
   *  frame of the caller's lock shows where it works (aim-fal.73). */
  add(e: AttentionEvent, now: number): void {
    if (e.moving) for (const id of e.ids) this.rings.set(id, now);
  }

  /** The locks as the core holds them now, whole. A new lock's frame appears round its nodes, one whose nodes moved
   *  glides there, and one no longer listed fades out from where it is. Answers whether a frame changed. */
  setLocks(list: LockInfo[], now: number): boolean {
    let changed = false;
    const next = new Set(list.map((l) => l.id));
    for (const [id, f] of this.locks) {
      if (next.has(id) || f.ended !== undefined) continue;
      f.ended = now;
      changed = true;
    }
    for (const l of list) {
      const core = l.box ? { x0: l.box.x0 - PAD, y0: l.box.y0 - PAD, x1: l.box.x1 + PAD, y1: l.box.y1 + PAD } : undefined;
      // An idea's lock frames its base, as a highlight on its root does.
      const to = core ? this.grown(core, lockRoots(l)) : undefined;
      const f = this.locks.get(l.id);
      if (!f || f.ended !== undefined) {
        this.locks.set(l.id, { lock: l, core, from: to, to, moved: now, came: now - l.age * 1000 });
        changed = true;
        continue;
      }
      f.lock = l;
      f.core = core;
      if (to && (!f.to || !sameBox(f.to, to))) {
        f.from = f.to ? glide(f, now) : to;
        f.to = to;
        f.moved = now;
        changed = true;
      } else if (!to && f.to) {
        f.from = f.to = undefined;
        changed = true;
      }
    }
    return changed;
  }

  /** An agent highlights, or (`clear`) highlights were dropped, by their agent or in a view. A new highlight holds
   *  until the user is active (`active`). The same ID again (the event and `GET /api/highlights` both had it) changes
   *  nothing. */
  highlight(e: HighlightEvent, now: number): void {
    if (e.clear) {
      for (const id of e.clear) this.end(id, now);
      return;
    }
    if (this.highlights.has(e.id)) return;
    const core = { x0: e.box.x0 - PAD, y0: e.box.y0 - PAD, x1: e.box.x1 + PAD, y1: e.box.y1 + PAD };
    this.highlights.set(e.id, { agent: e.agent, box: this.grown(core, e.ids), core, ids: e.ids, label: e.label, from: e.from, ms: e.seconds * 1000, start: now, came: now - (e.age ?? 0) * 1000 });
    for (const id of e.ids) this.rings.set(id, now);
  }

  /** The user is active on the graph: every highlight still holding starts its countdown. Answers when the ones that
   *  started now begin to fade, so the overlay can be woken then; a held highlight keeps no frame loop going. */
  active(now: number): number[] {
    const at: number[] = [];
    if (this.paused) return at;
    for (const h of this.highlights.values()) {
      if (h.until !== undefined) continue;
      h.until = now + h.ms;
      at.push(h.until);
    }
    return at;
  }

  /** The user points at the log: every countdown running holds where it is. Answers whether one did. */
  pause(now: number): boolean {
    this.paused = true;
    let any = false;
    for (const h of this.highlights.values()) {
      if (h.until === undefined || h.until <= now) continue;
      h.ms = h.until - now;
      h.until = undefined;
      any = true;
    }
    return any;
  }

  /** The pointer left the log: the countdowns run again, from what they had left, and the held ones start, as on
   *  activity. Answers when they begin to fade. */
  resume(now: number): number[] {
    this.paused = false;
    return this.active(now);
  }

  /** The highlight `key` ends now (an "x" in the log, or dropped elsewhere): it fades from where it is. Answers
   *  whether it was showing. */
  end(key: string, now: number): boolean {
    const h = this.highlights.get(key);
    if (!h || (h.until !== undefined && h.until <= now)) return false;
    h.until = now;
    return true;
  }

  /** Every highlight ends now ("Clear all"). Answers whether one was showing. */
  endAll(now: number): boolean {
    let any = false;
    for (const key of this.highlights.keys()) if (this.end(key, now)) any = true;
    return any;
  }

  /** What entries in the log point to: every highlight still showing, in view or not, and every lock that holds. */
  targets(cam: Camera, sessions: Session[], now: number): Target[] {
    const out: Target[] = [];
    for (const [key, h] of this.highlights) {
      if (h.until !== undefined && now >= h.until) continue;
      const off = offscreen(cam, h.box);
      h.cameInView ??= !off;
      const w = who(h, sessions);
      out.push({ key, kind: "highlight", text: highlightText(h, sessions), box: h.box, out: off && !h.cameInView, who: w, what: h.label ? ` is highlighting: ${h.label}` : " is highlighting", label: h.label, came: h.came });
    }
    for (const [id, f] of this.locks) {
      if (f.ended !== undefined) continue;
      const w = lockWho(f.lock, sessions);
      const what = ` is ${lockVerb(f.lock.job)}`;
      out.push({ key: `l:${id}`, kind: "lock", text: `${w}${what}`, box: f.to, out: !f.to || offscreen(cam, f.to), who: w, what, came: f.came });
    }
    return out;
  }

  /** How strongly a lock's frame shows: full while it holds, then fading. */
  private lockStrength(f: LockFrame, now: number): number {
    return f.ended === undefined ? 1 : Math.max(0, 1 - (now - f.ended) / FADE);
  }

  /** A highlight or a lock shows: its tag tells its age, so the overlay redraws now and then (aim-fal.71). */
  get highlighting(): boolean {
    return this.highlights.size > 0 || this.locks.size > 0;
  }

  /** Nothing to draw: the overlay needs no frames for this. */
  get idle(): boolean {
    return this.locks.size === 0 && this.rings.size === 0 && this.highlights.size === 0;
  }

  /** The frames out of view, whose bands on the canvas edge fly to them on a click (Anders, on aim-fal.50): lock
   *  frames, keyed `l:<ID>`, and highlights, keyed by their ID; the screen point the band points at, and the box a
   *  click frames. */
  framesOut(cam: Camera, now: number): { key: string; at: Point; box: Box }[] {
    const out: { key: string; at: Point; box: Box }[] = [];
    for (const [id, f] of this.locks) {
      if (!f.to || this.lockStrength(f, now) <= 0) continue;
      const s = frameOnScreen(cam, glide(f, now));
      if (s.out) out.push({ key: `l:${id}`, at: { x: s.cx, y: s.cy }, box: f.to });
    }
    for (const [key, h] of this.highlights) {
      if (h.until !== undefined && now >= h.until) continue;
      const s = frameOnScreen(cam, h.box);
      if (s.out) out.push({ key, at: { x: s.cx, y: s.cy }, box: h.box });
    }
    return out;
  }

  /** Draws the frames and rings, and hands each frame out of view to `offscreen` (screen point, strength).
   *  Answers whether anything still animates; a lock frame that holds still is drawn again only with the scene. */
  draw(
    ctx: CanvasRenderingContext2D,
    scene: Scene,
    cam: Camera,
    pal: Palette,
    sessions: Session[],
    now: number,
    /** Starts a path round node `id` at screen point `c`, its outline grown by `grow` pixels; false when unknown. */
    outline: (id: string, c: Point, grow: number) => boolean,
    /** A frame out of view: the screen point its band points at, how strongly, and its key (`l:<ID>` for a lock,
     *  else the highlight). */
    offscreen: (at: Point, strength: number, key: string) => void,
  ): boolean {
    let animating = false;
    for (const [id, f] of this.locks) {
      const strength = this.lockStrength(f, now);
      if (strength <= 0) {
        this.locks.delete(id);
        continue;
      }
      if (f.ended !== undefined || now - f.moved < GLIDE) animating = true;
      if (!f.to) continue;
      const { cx, cy, hw, hh, out } = frameOnScreen(cam, glide(f, now));
      if (out) {
        offscreen({ x: cx, y: cy }, strength, `l:${id}`);
        continue;
      }
      // The tag says who works there, on what, and since when (aim-fal.73), as a highlight's tag does (aim-fal.71).
      const tag = `${lockWho(f.lock, sessions)} is ${lockVerb(f.lock.job)} \u00B7 ${ageText(now - f.came)}`;
      drawFrame(ctx, cx - hw, cy - hh, 2 * hw, 2 * hh, tag, pal.attention, pal.bg, strength);
    }
    for (const [key, h] of this.highlights) {
      const strength = h.until === undefined || now < h.until ? 1 : 1 - (now - h.until) / FADE;
      if (strength <= 0) {
        this.highlights.delete(key);
        continue;
      }
      if ((h.until !== undefined && now >= h.until) || now - h.start < GLIDE) animating = true;
      // It opens from a little larger, so it catches the eye.
      const grow = Math.max(0, 1 - (now - h.start) / GLIDE) ** 3 * 40;
      const a = cam.toScreen({ x: h.box.x0, y: h.box.y0 });
      const z = cam.toScreen({ x: h.box.x1, y: h.box.y1 });
      const cx = (a.x + z.x) / 2, cy = (a.y + z.y) / 2;
      const hw = Math.max(18, (z.x - a.x) / 2) + grow, hh = Math.max(18, (z.y - a.y) / 2) + grow;
      if (cx + hw < 0 || cy + hh < 0 || cx - hw > cam.width || cy - hh > cam.height) {
        offscreen({ x: cx, y: cy }, strength, key);
        continue;
      }
      // The tag says how long ago it came, too (Anders, aim-fal.71: "The age is relevant in the highlight").
      drawFrame(ctx, cx - hw, cy - hh, 2 * hw, 2 * hh, `${highlightText(h, sessions)} \u00B7 ${ageText(now - h.came)}`, pal.attention, pal.bg, strength);
    }
    for (const [id, t] of this.rings) {
      const age = (now - t) / RING;
      // A ring on a node folded into a collapsed idea (aim-fal.55) goes round the idea's node.
      const at = scene.model?.nodes.get(id)?.foldedInto ?? id;
      const p = scene.pos.get(at);
      if (age >= 1 || !p) {
        if (age >= 1) this.rings.delete(id);
        continue;
      }
      animating = true;
      const c = cam.toScreen(p);
      // A root drawn as its base: the ring goes round the base, which may show while the root's spot is out of view.
      if (!scene.baseIds.has(at) && (c.x < -40 || c.y < -40 || c.x > cam.width + 40 || c.y > cam.height + 40)) continue;
      ctx.save();
      ctx.strokeStyle = pal.attention;
      ctx.globalAlpha = 0.9 * (1 - age);
      ctx.lineWidth = 2.5;
      if (outline(at, c, 4 + 6 * age)) ctx.stroke();
      ctx.restore();
    }
    return animating;
  }
}

/** Whether a box in layout units lies wholly outside the view. */
function offscreen(cam: Camera, b: Box): boolean {
  const a = cam.toScreen({ x: b.x0, y: b.y0 });
  const z = cam.toScreen({ x: b.x1, y: b.y1 });
  return z.x < 0 || z.y < 0 || a.x > cam.width || a.y > cam.height;
}

/** What a highlight says, on its frame and in its log entry (Anders, aim-fal.47): "X is highlighting", with the
 *  agent's text when it gave one ("An area should be possible too"). */
function highlightText(h: Highlight, sessions: Session[]): string {
  return h.label ? `${who(h, sessions)} is highlighting: ${h.label}` : `${who(h, sessions)} is highlighting`;
}

function who(h: Highlight, sessions: Session[]): string {
  return h.from ?? speaker(h.agent, sessions);
}

/** How long ago something came, short (aim-fal.71): "just now" for the first minute, then "4m", "2h", "3d". */
export function ageText(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** Who highlights, when the agent didn't say: its node's session, else "an agent". */
function speaker(agent: string, sessions: Session[]): string {
  const s = sessions.find((x) => x.id === agent);
  return s?.nodeId ? `agent on ${s.nodeId}` : "an agent";
}

/** A frame on screen: its centre and half sizes, at least a small square so a frame round one node at a low zoom
 *  still reads as one, and whether it lies wholly out of view. */
function frameOnScreen(cam: Camera, b: Box): { cx: number; cy: number; hw: number; hh: number; out: boolean } {
  const a = cam.toScreen({ x: b.x0, y: b.y0 });
  const z = cam.toScreen({ x: b.x1, y: b.y1 });
  const cx = (a.x + z.x) / 2, cy = (a.y + z.y) / 2;
  const hw = Math.max(18, (z.x - a.x) / 2), hh = Math.max(18, (z.y - a.y) / 2);
  return { cx, cy, hw, hh, out: cx + hw < 0 || cy + hh < 0 || cx - hw > cam.width || cy - hh > cam.height };
}

/** Where a lock's frame is now, gliding from its last box to its new one. Only for a frame with a box. */
function glide(f: LockFrame, now: number): Box {
  const to = f.to!;
  const from = f.from ?? to;
  const t = Math.min(1, (now - f.moved) / GLIDE);
  const e = 1 - (1 - t) ** 3;
  const mix = (a: number, b: number) => a + (b - a) * e;
  return { x0: mix(from.x0, to.x0), y0: mix(from.y0, to.y0), x1: mix(from.x1, to.x1), y1: mix(from.y1, to.y1) };
}

function sameBox(a: Box, b: Box): boolean {
  return Math.abs(a.x0 - b.x0) < 0.5 && Math.abs(a.y0 - b.y0) < 0.5 && Math.abs(a.x1 - b.x1) < 0.5 && Math.abs(a.y1 - b.y1) < 0.5;
}

/** The roots whose base a lock's frame takes in: the idea it locks, or the nodes it names. */
function lockRoots(l: LockInfo): string[] {
  if (l.scope.startsWith("idea:")) return [l.scope.slice(5)];
  return l.ids ?? [];
}

/** Who holds a lock: the name the host gave it (a placer's title), else the agent's node session, else "an agent". */
function lockWho(l: LockInfo, sessions: Session[]): string {
  return l.name ?? speaker(l.holder, sessions);
}

/** What a lock's job does, after "is" (Anders, aim-fal.73: "Placer (aim-0bsd1) is rearranging"). */
export function lockVerb(job: string): string {
  switch (job) {
    case "rearrange":
      return "rearranging";
    case "placement":
      return "placing new nodes";
    case "icons":
      return "drawing icons";
    default:
      return "arranging";
  }
}

/** A viewfinder: a faint outline with stronger corner brackets, and a small tag above the top-left corner. */
function drawFrame(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, tag: string, color: string, ink: string, strength: number): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.06 * strength;
  ctx.fillRect(x, y, w, h);
  ctx.globalAlpha = 0.35 * strength;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  ctx.globalAlpha = 0.85 * strength;
  ctx.lineWidth = 2;
  ctx.lineCap = "round";
  const L = Math.min(18, w / 3, h / 3);
  ctx.beginPath();
  for (const [px, py, sx, sy] of [
    [x, y, 1, 1],
    [x + w, y, -1, 1],
    [x + w, y + h, -1, -1],
    [x, y + h, 1, -1],
  ] as const) {
    ctx.moveTo(px + sx * L, py);
    ctx.lineTo(px, py);
    ctx.lineTo(px, py + sy * L);
  }
  ctx.stroke();
  ctx.font = "600 10px system-ui, sans-serif";
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const tw = ctx.measureText(tag).width;
  const ty = y - 10 < 8 ? y + 10 : y - 10;
  ctx.globalAlpha = 0.85 * strength;
  roundRect(ctx, x, ty - 7, tw + 10, 14, 7);
  ctx.fill();
  ctx.globalAlpha = strength;
  ctx.fillStyle = ink;
  ctx.fillText(tag, x + 5, ty + 0.5);
  ctx.restore();
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
