// Drawing the scene on canvas, and hit-testing against the same geometry.
import type { Camera } from "./camera";
import type { Point } from "./layout";
import { attach, bends, cutAtHead, headBase, mixPoint, polyline, reversed, routeKey, spline, subSteps, trace, trim, visible as routeVisible, type Bends } from "./route";
import type { ModelNode } from "./model";
import type { Scene } from "./scene";
import { palettes, type Palette } from "./theme";
import { BLOB_DIM, BLOB_MOVING, blobMix, blobState, Blobs } from "./blobs";
import type { Session } from "./types";
import type { Attention } from "./attention";
import type { Note } from "./dev";
import type { Motion, Rect, Sprites } from "./sprites";
import { activeRank } from "./active-labels";
import { boxAt, boxFont, boxIsBig, boxPath, boxPlain, boxTextShows, isBox, lineHeight, rimAlong, type Box } from "./boxes";
import { ARCH, ARCH_LEVELS, archAt, archDashes, archDepth, archLevelDepth, CrossingIndex, drawShadow, RISE, RISE_LEVELS, riseHeight, riseLevelHeight, riseLine, risePointAt, riseRuns, overSplit, FADE_STEPS, ShapeGrid, type ArchFrame, type Lift, type Shape, type Stroke, type WorldEdge } from "./depth";

export interface RenderState {
  selected?: string;
  hovered?: string;
  /** Node to pulse after a focus, with the time the pulse started. */
  pulse?: { id: string; start: number };
  sessions: Map<string, Session[]>;
  /** Dev mode: where notes were made with the marker tool. Shown for nodes in the scope; a note on no node only in
   *  the everything scope. */
  notes?: Note[];
  /** The everything scope is showing. */
  everything?: boolean;
  /** The camera is moving: the blobs may reuse their last raster; a full frame follows when it stops. Edges keep
   *  their dashes while moving (Anders, on aim-fal.58: "When panning, dashed lines become solid, that seems wrong"). */
  moving?: boolean;
  /** Where placers look (aim-fal.34). */
  attention?: Attention;
  /** Rings that no longer pulse, by quietKey or decisionKey: their node's card or panel was opened (aim-fal.36). */
  quiet?: (key: string) => boolean;
  /** The node whose band on the canvas edge is under the pointer: a click flies there (aim-fal.50). */
  hoveredBand?: string;
  /** The placer frame (`p:<agent>`) whose band on the canvas edge is under the pointer: a click flies there. */
  hoveredFrame?: string;
  /** The edge end under the pointer (aim-fal.51): its knob at `node` grows and names `far`, where a click flies. */
  hoveredEnd?: { node: string; far: string };
  /** Every node casts a small shadow, running and waiting ones deeper (aim-fal.57); `?elevation=0` turns it off. */
  elevation?: boolean;
  /** Edges break where one crosses under another or under a box (aim-fal.58); `?crossings=0` turns it off. */
  crossings?: boolean;
  /** Related edges at rest too (`?related=selected` for only at the focused node). */
  relatedAll?: boolean;
  /** Related edges dip under the plane in an arch (aim-fal.76); `?arch=0` draws them flat on the surface. */
  arch?: boolean;
  /** Blocks edges arch up over the plane (aim-fal.85); `?lift=0` draws them flat on the surface. */
  lift?: boolean;
}

/** Radius in layout units: of a decision, half the diagonal of its diamond over 1.25; of a box, a size for the
 *  places that only need one (the label rules, frames, the card's fallback). */
export function nodeRadius(m: ModelNode): number {
  if (m.satelliteOf || (m.node.type === "decision" && !m.named)) return 4.5;
  if (m.node.type === "decision") return (m.sun ? 13 : 8) * (m.visual === "done" ? 0.75 : 1);
  let r = m.node.type === "epic" ? 15 : m.node.type === "feature" ? 11 : 8;
  if (!m.parent && m.children.length > 0) r += 5;
  if (m.visual === "done") r *= 0.75;
  return r;
}

/** The row a node's title label takes below the node, from the node's centre, in CSS pixels: `r` is the node's
 *  screen radius, `big` the larger label of a sun. The card keeps clear of it. */
export function labelRow(r: number, big = false): { top: number; bottom: number } {
  const top = r + 3;
  return { top, bottom: top + (big ? 16 : 14) };
}

function screenRadius(m: ModelNode, cam: Camera): number {
  return Math.max(2, nodeRadius(m) * cam.k);
}

/** Half the width and height of a node in layout units, as drawn with its title readable: its box, or the diamond of
 *  a decision. */
export function worldHalfSize(m: ModelNode): { hw: number; hh: number } {
  if (!isBox(m)) {
    const d = nodeRadius(m) * 1.25;
    return { hw: d, hh: d };
  }
  // At a zoom where the title shows, the box scales with the zoom.
  const k = 100;
  const b = boxAt(m, k);
  return { hw: b.hw / k, hh: b.hh / k };
}

/** The box of a work node (aim-fal.25); none for a decision, which is a diamond. */
export function screenBox(m: ModelNode, cam: Camera): Box | undefined {
  return isBox(m) ? boxAt(m, cam.k) : undefined;
}

/** A node's outline, grown by `grow` pixels: its box, or the diamond of a decision (half diagonal 1.25 r, its sides
 *  moved out by `grow`). A box keeps its corners rounded by `corner` pixels, by default as round as a box grown that far
 *  would be. Starts a new path. */
export function outlinePath(ctx: CanvasRenderingContext2D, c: Point, r: number, box: Box | undefined, grow: number, corner?: number): void {
  ctx.beginPath();
  if (box) boxPath(ctx, c.x, c.y, box, grow, corner);
  else {
    const d = r * 1.25 + grow * Math.SQRT2;
    ctx.moveTo(c.x, c.y - d);
    ctx.lineTo(c.x + d, c.y);
    ctx.lineTo(c.x, c.y + d);
    ctx.lineTo(c.x - d, c.y);
    ctx.closePath();
  }
}

/** How far a status ring sits outside a box, in CSS pixels (tighter since Anders, on aim-fal.25), and the selection
 *  outline outside that. */
const BOX_RING = 3;
const BOX_SELECTION = 6;

export function hitTest(scene: Scene, cam: Camera, sx: number, sy: number): string | undefined {
  const model = scene.model;
  if (!model) return undefined;
  const order = scene.drawOrder();
  let best: string | undefined;
  let bestD = Infinity;
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i]!;
    const p = scene.pos.get(id);
    if (!p) continue;
    const s = cam.toScreen(p);
    const d = Math.hypot(s.x - sx, s.y - sy);
    const m = model.nodes.get(id)!;
    if (m.foldedInto) continue;
    const box = screenBox(m, cam);
    const inside = box
      ? Math.abs(s.x - sx) <= box.hw + 4 && Math.abs(s.y - sy) <= box.hh + 4
      : d <= screenRadius(m, cam) + 4;
    if (inside && d < bestD && !scene.baseIds.has(id)) {
      best = id;
      bestD = d;
    }
  }
  return best ?? baseTitleAt(sx, sy);
}

/** Where the base titles were drawn in the last frame, on screen: the only part of a base that takes clicks
 *  (Anders, 2026-11-29: the base itself isn't interactive; a click on its title opens the root's card). */
let baseTitles: { id: string; x0: number; y0: number; x1: number; y1: number }[] = [];

/** The project root whose base title is under screen point (sx, sy), if any. */
export function baseTitleAt(sx: number, sy: number): string | undefined {
  for (let i = baseTitles.length - 1; i >= 0; i--) {
    const t = baseTitles[i]!;
    if (sx >= t.x0 && sx <= t.x1 && sy >= t.y0 && sy <= t.y1) return t.id;
  }
  return undefined;
}

/** Where the card of a project root goes beside (aim-fal.46; Anders, 2026-11-30: "the base card should open next to
 *  the text"): the title on its base's top edge as drawn in the last frame, on screen; where the base had no room for
 *  its title, the top-most point of its outline. None for a root that isn't drawn as a base. */
export function baseTitleBox(scene: Scene, cam: Camera, id: string): { x0: number; y0: number; x1: number; y1: number } | undefined {
  if (!scene.baseIds.has(id)) return undefined;
  const t = baseTitles.find((b) => b.id === id);
  if (t) return t;
  const b = scene.bases.find((x) => x.id === id);
  if (!b?.outline.length) return undefined;
  let top = b.outline[0]!;
  for (const p of b.outline) if (p[1] < top[1]) top = p;
  const s = cam.toScreen({ x: top[0], y: top[1] });
  return { x0: s.x - 3, y0: s.y - 9, x1: s.x + 3, y1: s.y + 9 };
}

/** Whether `root` is a project root and `m` a node on its base (aim-fal.46): an edge between them isn't drawn. */
function onOwnBase(scene: Scene, root: string, m: ModelNode): boolean {
  return scene.baseIds.has(root) && m.root === root && m.node.id !== root;
}

/** An edge as drawn while ideas are collapsed (aim-fal.55): each end on a collapsed idea moved to the idea's node;
 *  none when both ends are on the same one. The edge itself when neither end is. */
function foldEdge<E extends { from: string; to: string; type: string }>(model: { nodes: Map<string, ModelNode> }, e: E): E | undefined {
  const from = model.nodes.get(e.from)?.foldedInto, to = model.nodes.get(e.to)?.foldedInto;
  if (!from && !to) return e;
  const f = from ?? e.from, t = to ?? e.to;
  return f === t ? undefined : { ...e, from: f, to: t };
}

/** The point of a base outline nearest to `toward`, on screen: where an edge at a project root ends (aim-fal.46). */
function baseAnchor(scene: Scene, cam: Camera, id: string, toward: Point): Point | undefined {
  const b = scene.bases.find((x) => x.id === id);
  if (!b) return undefined;
  let best: Point | undefined;
  let bestD = Infinity;
  for (const [x, y] of b.outline) {
    const s = cam.toScreen({ x, y });
    const d = (s.x - toward.x) ** 2 + (s.y - toward.y) ** 2;
    if (d < bestD) {
      best = s;
      bestD = d;
    }
  }
  return best;
}


/** Below this screen radius a diamond is drawn plain, filled, batched by colour (level of detail); boxes turn plain by
 *  zoom (boxPlain). */
const TINY = 2.6;
const FADED = 0.3;
/** Outside the scope (aim-fal.28): there for orientation, out of the way, still visible (Anders, on aim-fal.36: at
 *  0.12 they could not be seen). */
const DIM = 0.28;
/** Edges at the hovered or selected node (aim-fal.37): line width, and the opacity of emphasised tree spokes. */
const HOT_WIDTH = 2.2;
const HOT_SPOKE_ALPHA = 0.75;
/** How a blocks edge draws at zoom `k` (aim-fal.38): line width and arrowhead [length, half-width] in screen px, and
 *  a factor on its opacity at rest. Anchored at zoom 0.8 (1.3px, an 8 px head); zoomed in, line and head grow with
 *  the zoom, by less than it and up to a cap, so the arrow gains heft without outgrowing the boxes. Zoomed out, the
 *  line thins towards a hairline and fades, and the head shrinks with the zoom (at most a quarter of the width of a
 *  task box) and goes once it would be under ARROW_MIN, about zoom 0.3, where task boxes are 18 px wide and turn into
 *  plain rectangles: an arrow never shows above the nodes it joins. A hovered or selected node's edges stay a step above. */
export function blocksLook(k: number, hot: boolean): { width: number; arrow: [number, number] | undefined; fade: number } {
  const s = k / 0.8;
  const rest = Math.min(3.2, Math.max(0.5, 1.3 * s ** 0.7));
  const len = Math.min(15, 8 * s ** 0.6, 15 * k) * (hot ? 1.25 : 1);
  return {
    width: hot ? rest + 1.3 : rest,
    arrow: len >= ARROW_MIN ? [len, len / 2] : undefined,
    fade: hot ? 1 : Math.min(1, Math.max(0.3, k / 0.6)),
  };
}
const ARROW_MIN = 4.5;

/** The scene: everything that stands still. Drawn only when something changed (camera, graph, positions,
 *  selection, sessions, theme); moving rings go on sprites (renderMoving), frames and pulses on the overlay
 *  (renderOverlay). */
export function render(ctx: CanvasRenderingContext2D, scene: Scene, cam: Camera, pal: Palette, st: RenderState): void {
  const { width, height } = cam;
  // Transparent: the background (colour, dot grid, vignette) is CSS under the canvas, drawn by the compositor
  // (background.ts, aim-fal.30); a full-canvas fill costs about as much as the rest of a frame at 1300 nodes.
  ctx.clearRect(0, 0, width, height);
  const model = scene.model;
  if (!model) return blobs.hide();

  const order = scene.drawOrder();
  // Screen positions once per frame.
  const scr = new Map<string, Point>();
  for (const id of order) scr.set(id, cam.toScreen(scene.pos.get(id) ?? { x: 0, y: 0 }));
  const S = (id: string) => scr.get(id)!;
  const alpha = (id: string) => {
    const m = model.nodes.get(id);
    return (scene.alpha.get(id) ?? 1) * (m?.faded ? FADED : 1) * (m?.dim ? DIM : 1);
  };
  const M = 60;
  const onScreen = (p: Point, pad = M) => p.x >= -pad && p.y >= -pad && p.x <= width + pad && p.y <= height + pad;
  const segVisible = (a: Point, b: Point) =>
    !((a.x < -M && b.x < -M) || (a.y < -M && b.y < -M) || (a.x > width + M && b.x > width + M) || (a.y > height + M && b.y > height + M));

  ctx.lineWidth = 1;

  // Zoomed out, blobs under everything in place of the rings (aim-fal.36); the rings fade out as the blobs come in.
  const mix = blobMix(cam.k);
  const ringMix = 1 - mix;
  if (mix > 0.005) {
    const states = new Map<string, number>();
    for (const id of order) {
      const m = model.nodes.get(id)!;
      if (scene.baseIds.has(id) || m.foldedInto) continue;
      const sess = st.sessions.get(id);
      const ring = nodeRing(m, sess, st.quiet);
      const s = blobState(m, ring?.state);
      // Out of the scope: a faint blob, never pulsing (aim-fal.36).
      if (s >= 0) states.set(id, s | (m.dim ? BLOB_DIM : ring?.moving ? BLOB_MOVING : 0));
    }
    blobs.show(scene, cam, pal, pal === palettes.dark, states, mix, !!st.moving);
  } else blobs.hide();

  // Tree spokes: parent to child, faint, one path; those with an end outside the scope dim, in a second one. Spokes
  // at the hovered or selected node are emphasised (aim-fal.37): the solid edge colour, thicker, in passes of their own.
  // Gathered first and stroked after the graph edges are gathered too, so either can break where it passes under the
  // other (aim-fal.58).
  const spokeGroups: { hot: boolean; dim: boolean; strokes: Stroke[] }[] = [];
  // A routed edge draws as a curve (aim-fal.82.1), sampled finer on screen the further in the zoom.
  const sub = subSteps(cam.k);
  for (const hot of [false, true]) {
    for (const dimPass of [false, true]) {
      const strokes: Stroke[] = [];
      spokeGroups.push({ hot, dim: dimPass, strokes });
      for (const id of order) {
        const m = model.nodes.get(id)!;
        if (!m.parent || m.satelliteOf || m.faded || m.foldedInto || scene.baseIds.has(m.parent)) continue;
        if ((isFocused(st, id) || isFocused(st, m.parent)) !== hot) continue;
        if ((m.dim || model.nodes.get(m.parent)!.dim) !== dimPass) continue;
        const a = S(m.parent);
        const b = S(id);
        // A parent link is the edge child -> parent in graph JSON: its route runs from the child.
        const key = routeKey(id, m.parent);
        const via = scene.routes.get(key);
        const stroke = { key: `p|${key}`, rank: edgeRank(hot, dimPass, 2), width: hot ? HOT_WIDTH : 1, a: m.parent, b: id, keepEnd: 0 };
        if (!via) {
          if (!segVisible(a, b)) continue;
          strokes.push({ ...stroke, line: [a, b] });
          continue;
        }
        const pts = polyline(a, via.map((p) => cam.toScreen(p)).reverse(), b);
        if (!routeVisible(pts, width, height, M)) continue;
        // A routed edge ends on a box side where its end segment comes in square to it.
        const n = pts.length;
        pts[0] = attach(a, screenBox(model.nodes.get(m.parent)!, cam), pts[1]!).at;
        pts[n - 1] = attach(b, screenBox(m, cam), pts[n - 2]!).at;
        strokes.push({ ...stroke, line: spline(pts, bendsFor(scene, id, m.parent), sub), sub });
      }
    }
  }

  // Graph edges: blocks solid with an arrow towards the dependent (work flows outwards), the rest dashed and only at
  // the selected or hovered node (aim-fal.22: they carry the least structure and made most of the clutter).
  // Those at the hovered or selected node are emphasised (aim-fal.37): fully opaque (within their fade or dimming)
  // and thicker. Batched into one path per style and opacity.
  const groups = new Map<string, { blocks: boolean; hot: boolean; alpha: number; width: number; lines: Stroke[]; arrows: number[] }>();
  // Related edges as arches (aim-fal.76), batched by opacity and emphasis, then by depth level and layer.
  archOn = !!st.arch;
  const frame = archFrame(cam);
  const arches = new Map<string, ArchGroup>();
  // Blocks edges lifted over the plane (aim-fal.85), batched by opacity and emphasis, then by height level.
  liftOn = !!st.lift;
  const lifted = new Map<string, LiftGroup>();
  // From the zoom at which box titles read, a lifted edge fades where it passes over a box it doesn't end at
  // (aim-fal.88), as the boxes show on screen.
  const over = st.lift && boxTextShows(cam.k) ? overGrid(ctx, scene, cam, order, S, width, height, st) : undefined;
  // An edge at a node on a collapsed idea ends at the idea's node instead (aim-fal.55); one inside it isn't drawn, and
  // several between the same two ends are drawn once.
  const folded = new Set<string>();
  for (const edge of model.edges) {
    if (edge.type === "parent-child") continue;
    const e = foldEdge(model, edge);
    if (!e) continue;
    if (e !== edge) {
      const k = `${e.type} ${e.from} ${e.to}`;
      if (folded.has(k)) continue;
      folded.add(k);
    }
    if (e.type !== "blocks" && !st.relatedAll && !isFocused(st, e.from) && !isFocused(st, e.to)) continue;
    const from = model.nodes.get(e.from)!;
    const to = model.nodes.get(e.to)!;
    // An edge between a project root and a node on its own base is implicit: the node sits in it (Anders, 2026-11-29).
    if (onOwnBase(scene, e.from, to) || onOwnBase(scene, e.to, from)) continue;
    const a = S(e.to);
    const b = S(e.from);
    // Drawn from `to` towards `from`, where the arrow is; the route is stored from `from`.
    const via = scene.routes.get(routeKey(e.from, e.to));
    const pts = polyline(a, via?.map((p) => cam.toScreen(p)).reverse(), b);
    // An end at a project root ends on the rim of its base, at the point nearest the other end (aim-fal.46).
    const baseTo = scene.baseIds.has(e.to), baseFrom = scene.baseIds.has(e.from);
    // A root whose base hasn't come yet (page load) has nothing to end on: its edges come with the base.
    if ((baseTo && !scene.baseOf(e.to)) || (baseFrom && !scene.baseOf(e.from))) continue;
    if (st.arch && e.type !== "blocks") {
      gatherArch(arches, frame, e, from, to, a, b, baseTo, baseFrom, alpha, st, scene, cam, width, height, M);
      continue;
    }
    if (baseTo) pts[0] = baseAnchor(scene, cam, e.to, pts[1]!) ?? pts[0]!;
    if (baseFrom) pts[pts.length - 1] = baseAnchor(scene, cam, e.from, pts[pts.length - 2]!) ?? pts[pts.length - 1]!;
    const lift = st.lift && e.type === "blocks";
    if (lift ? !liftVisible(pts, frame, width, height, M) : via ? !routeVisible(pts, width, height, M) : !segVisible(pts[0]!, pts[pts.length - 1]!)) continue;
    const boxFrom = screenBox(from, cam), boxTo = screenBox(to, cam);
    // A routed edge ends on a box side where its end segment comes in square to it (aim-fal.25); there it needs no
    // cut at the outline.
    let sideA = baseTo, sideB = baseFrom;
    if (via?.length) {
      const n = pts.length;
      const ea = attach(a, boxTo, pts[1]!), eb = attach(b, boxFrom, pts[n - 2]!);
      if (!baseTo) [pts[0], sideA] = [ea.at, ea.side];
      if (!baseFrom) [pts[n - 1], sideB] = [eb.at, eb.side];
    }
    const quiet = from.visual === "done" && to.visual === "done";
    const blocks = e.type === "blocks";
    const hot = isFocused(st, e.from) || isFocused(st, e.to);
    const look = blocks ? blocksLook(cam.k, hot) : undefined;
    // At rest a blocks edge draws in its own colour, between the faint parent links and the hovered emphasis, so a
    // chain and its direction read on a tinted base (aim-fal.38).
    const al = Math.round(Math.min(alpha(e.from), alpha(e.to)) * (hot ? 1 : quiet ? 0.5 : blocks ? 1 : 0.6) * (look?.fade ?? 1) * 20) / 20;
    if (al <= 0) continue;
    // Each end meets its node's outline (box or diamond) along its own segment: towards the first or last bend, or
    // the other node when straight.
    const n = pts.length;
    const dir = (p: Point, q: Point): [number, number] => {
      const l = Math.hypot(q.x - p.x, q.y - p.y) || 1;
      return [(q.x - p.x) / l, (q.y - p.y) / l];
    };
    const [ax, ay] = dir(pts[0]!, pts[1]!);
    const [bx, by] = dir(pts[n - 2]!, pts[n - 1]!);
    const ra = sideA ? 0 : boxTo ? rimAlong(boxTo, ax, ay) : screenRadius(to, cam);
    const rb = sideB ? 0 : boxFrom ? rimAlong(boxFrom, bx, by) : screenRadius(from, cam);
    // An arrow's tip on the outline (aim-fal.88: Anders found the heads badly drawn), at the outer edge of a border
    // stroke up to 2 px wide; other ends stop short of it.
    const arrow = look?.arrow && (via || Math.hypot(b.x - a.x, b.y - a.y) > 14) ? look.arrow : undefined;
    const cutLine = trim(pts, ra, rb + (arrow ? 1 : 2));
    if (!cutLine) continue;
    const line = via?.length ? spline(cutLine, bendsFor(scene, e.from, e.to), sub) : cutLine;
    const lineWidth = look ? look.width : hot ? HOT_WIDTH : 1;
    if (lift) {
      gatherLift(lifted, frame, line, hot, al, lineWidth, arrow, over, e.to, e.from);
      continue;
    }
    const key = `${blocks ? 1 : 0}|${hot ? 1 : 0}|${al}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { blocks, hot, alpha: al, width: lineWidth, lines: [], arrows: [] }));
    const dimmed = !!(from.dim || to.dim);
    // The head along the end of the curve, its base on the line an arrow length back from the tip; the line stops
    // there. As before for a straight edge (centres more than 14 apart); a routed one gets its arrow whatever its last
    // leg.
    const head = arrow && headBase(line, arrow[0]);
    g.lines.push({
      key: `${e.type}|${routeKey(e.from, e.to)}`,
      line: head ? cutAtHead(line, head, mixPoint) : line,
      rank: edgeRank(hot, dimmed, blocks ? 3 : 1),
      width: lineWidth,
      a: e.to,
      b: e.from,
      keepEnd: head ? 2 : 0,
      sub: via?.length ? sub : 1,
    });
    if (head) pushHead(g.arrows, line[line.length - 1]!, head.u, arrow!);
  }
  // Where edges cross, the lower breaks around the upper; an edge breaks around a box it runs through (aim-fal.58).
  const all = [...spokeGroups.flatMap((g) => g.strokes), ...[...groups.values()].flatMap((g) => g.lines)];
  const cut = st.crossings ? crossingsFor(scene, !!st.arch, !!st.lift).cut(all, (id) => screenShape(model.nodes.get(id), S(id), cam, scene)) : undefined;
  const traceAll = (strokes: Stroke[]) => {
    for (const s of strokes) for (const piece of cut?.get(s) ?? [s.line]) trace(ctx, piece);
  };
  // The deep middle of the arches under the bases, then the bases; the rest of the arches under the surface edges.
  drawArches(ctx, pal, arches, true);
  baseTitles = [];
  const topIcons = scene.bases.length ? drawBases(ctx, scene, cam, pal, st, mix) : [];
  if (SECTION_FRAMES && scene.sections.length) drawSections(ctx, scene, cam, pal, scr);
  drawArches(ctx, pal, arches, false);
  drawLiftShadows(ctx, pal, lifted);
  ctx.setLineDash([]);
  for (const g of spokeGroups) {
    if (!g.strokes.length) continue;
    ctx.strokeStyle = g.hot ? pal.edgeBlocks : pal.edgeTree;
    ctx.lineWidth = g.hot ? HOT_WIDTH : 1;
    ctx.globalAlpha = (g.dim ? DIM : 1) * (g.hot ? HOT_SPOKE_ALPHA : 1);
    ctx.beginPath();
    traceAll(g.strokes);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.lineWidth = 1;
  for (const g of groups.values()) {
    ctx.globalAlpha = g.alpha;
    const quietBlocks = g.blocks && !g.hot;
    ctx.strokeStyle = quietBlocks ? pal.edgeBlocksRest : g.blocks ? pal.edgeBlocks : pal.edgeRelated;
    ctx.lineWidth = g.width;
    ctx.setLineDash(g.blocks ? [] : [4, 4]);
    ctx.beginPath();
    traceAll(g.lines);
    ctx.stroke();
    if (g.arrows.length) {
      ctx.setLineDash([]);
      ctx.fillStyle = quietBlocks ? pal.edgeBlocksRest : pal.edgeBlocks;
      ctx.beginPath();
      for (let k = 0; k < g.arrows.length; k += 6) {
        ctx.moveTo(g.arrows[k]!, g.arrows[k + 1]!);
        ctx.lineTo(g.arrows[k + 2]!, g.arrows[k + 3]!);
        ctx.lineTo(g.arrows[k + 4]!, g.arrows[k + 5]!);
        ctx.closePath();
      }
      ctx.fill();
    }
  }
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;

  // Shadows under every node, deeper under those with a running or waiting session (aim-fal.57), fading out with the
  // rings as the blobs come in. Under all nodes, so a node casts no shadow over its neighbours' boxes.
  if (st.elevation && ringMix > 0.01) {
    const dpr = window.devicePixelRatio || 1;
    const dark = pal === palettes.dark;
    for (const id of order) {
      if (scene.baseIds.has(id)) continue;
      const m = model.nodes.get(id);
      if (!m || m.foldedInto) continue;
      const c = S(id);
      const box = screenBox(m, cam);
      if (!onScreen(c, 50 + (box ? Math.max(box.hw, box.hh) : 20))) continue;
      drawShadow(ctx, c, box, screenRadius(m, cam) * 1.25, liftOf(st.sessions.get(id)), dark, alpha(id) * ringMix, dpr);
    }
  }

  // Nodes. Tiny ones (zoomed out) as plain shapes at their true size, batched by colour; the rest drawn in full.
  const tiny = new Map<string, number[]>();
  // Rings that stand still, round a box or a diamond: stroked one by one.
  const shapeRings: { c: Point; r: number; box?: Box; color: string; a: number }[] = [];
  for (const id of order) {
    if (scene.baseIds.has(id)) continue;
    const m = model.nodes.get(id)!;
    if (m.foldedInto) continue;
    const c = S(id);
    // Cull by the node's own size: a wide box near the edge shows while its centre is well outside the view.
    const cull = screenBox(m, cam);
    if (!onScreen(c, 50 + (cull ? Math.max(cull.hw, cull.hh) : screenRadius(m, cam)))) continue;
    const r = screenRadius(m, cam);
    const box = screenBox(m, cam);
    const sess = st.sessions.get(id);
    const plain = !m.collapsed && (box ? boxPlain(cam.k) : r < TINY) && !sess?.length && !m.openDecision && st.selected !== id && st.hovered !== id;
    // A ring that stands still goes with the scene, batched by colour; the moving ones are on the overlay.
    const ring = nodeRing(m, sess, st.quiet);
    if (ring && !ring.moving && ringMix > 0.01) {
      shapeRings.push({ c, r, box, color: ringColor(pal, ring.state), a: alpha(id) * ringMix });
    }
    if (plain) {
      // Tiny nodes keep their kind's shape and size (filled boxes, diamonds for decisions), batched by shape and colour.
      const [color, a] = tinyStyle(m, pal);
      const key = `${box ? "b" : "d"}|${color}|${Math.round(a * alpha(id) * 20) / 20}`;
      let l = tiny.get(key);
      if (!l) tiny.set(key, (l = []));
      l.push(c.x, c.y, box ? box.hw : r, box ? box.hh : r);
      continue;
    }
    ctx.globalAlpha = alpha(id);
    // One node that fails to draw is skipped, not the rest of the frame: the boxes and titles after it, the labels.
    guarded(ctx, "node", id, () => {
      if (m.collapsed && box) drawCollapsed(ctx, scene, m, c, box, pal, st);
      else drawNode(ctx, m, c, r, pal, box);
      // The title inside the box, drawn with it so a box on top covers the text below; none out of the scope.
      if (box?.lines && !m.collapsed && (!m.dim || st.selected === id)) drawBoxTitle(ctx, m, c, box, pal, st);
    });
    if (st.selected === id || st.hovered === id) {
      ctx.strokeStyle = pal.selection;
      ctx.lineWidth = st.selected === id ? 2 : 1;
      outlinePath(ctx, c, r, box, box ? BOX_SELECTION : 4);
      ctx.stroke();
    }
  }
  for (const [key, l] of tiny) {
    const [shape, color, a] = key.split("|") as [string, string, string];
    ctx.globalAlpha = Number(a);
    ctx.fillStyle = color;
    ctx.beginPath();
    for (let k = 0; k < l.length; k += 4) {
      const x = l[k]!, y = l[k + 1]!, r = l[k + 2]!;
      if (shape === "b") {
        ctx.rect(x - r, y - l[k + 3]!, 2 * r, 2 * l[k + 3]!);
      } else {
        const d = r * 1.25;
        ctx.moveTo(x, y - d);
        ctx.lineTo(x + d, y);
        ctx.lineTo(x, y + d);
        ctx.lineTo(x - d, y);
        ctx.closePath();
      }
    }
    ctx.fill();
  }
  // The rings that stand still (aim-fal.36): finished, and waiting or failed ones whose card was opened.
  for (const b of shapeRings) {
    ctx.globalAlpha = b.a;
    ctx.strokeStyle = b.color;
    ctx.lineWidth = b.r < 4 && !b.box ? 1 : 2;
    ctx.lineJoin = "round";
    outlinePath(ctx, b.c, b.r, b.box, b.box ? BOX_RING : ringGrow(b.r));
    ctx.stroke();
  }
  // Zoomed out, the project icons over the nodes (Anders, on aim-fal.46), coming in with the blobs.
  for (const t of topIcons) {
    ctx.globalAlpha = t.a;
    ctx.drawImage(t.img, t.x, t.y, t.s, t.s);
  }
  ctx.globalAlpha = 1;
  // The lifted blocks edges over everything on the plane (aim-fal.85): nodes, bases, icons; under labels and knobs.
  drawLifted(ctx, pal, lifted);

  drawLabels(ctx, scene, cam, pal, st, scr);
  drawEdgeEnds(ctx, scene, cam, pal, st);
  if (st.notes?.length) {
    const shown = st.notes.filter((n) => (n.nodeId ? model.nodes.has(n.nodeId) && !model.nodes.get(n.nodeId)!.dim : st.everything));
    if (shown.length) drawNotes(ctx, scene, cam, pal, shown);
  }
}

/** The blob layer and its cache. */
const blobs = new Blobs(document.getElementById("blobs")!);

/** How far a node lifts by its sessions (aim-fal.57): waiting (it needs you) above running; anything else flat. */
export function liftOf(list: Session[] | undefined): Lift {
  if (list?.some((s) => s.state === "waiting")) return 2;
  if (list?.some((s) => s.state === "running")) return 1;
  return 0;
}

/** Which of two crossing edges lies above (aim-fal.58): an emphasised edge (at the hovered or selected node) above
 *  the rest, then one inside the scope above a dim one, then by kind: blocks above parent links above related. Ties
 *  go by edge key (Stroke.key), so the choice is stable. */
function edgeRank(hot: boolean, dim: boolean, kind: 1 | 2 | 3): number {
  return (hot ? 100 : 0) + (dim ? 0 : 10) + kind;
}

/** A node shape on screen, for the gaps of edges that pass under it; none for a project root (drawn as its base). */
function screenShape(m: ModelNode | undefined, c: Point | undefined, cam: Camera, scene: Scene): Shape | undefined {
  if (!m || !c || m.foldedInto || scene.baseIds.has(m.node.id)) return undefined;
  const box = screenBox(m, cam);
  if (box) return { c, hw: box.hw, hh: box.hh, diamond: false };
  const d = screenRadius(m, cam) * 1.25;
  return { c, hw: d, hh: d, diamond: true };
}

/** Related edges as arches (aim-fal.76) this frame: set by render, read by edgeEnds for the knobs. */
let archOn = false;

/** Arches with one opacity and emphasis: dashes by depth level, under the bases and above them. */
interface ArchGroup {
  alpha: number;
  width: number;
  under: Point[][][];
  over: Point[][][];
}

function archFrame(cam: Camera): ArchFrame {
  return { cx: cam.width / 2, cy: cam.height / 2, k: cam.k, eye: ARCH.eye };
}

/** A related edge from screen point `a` (at `to`) to `b` (at `from`) as an arch, its dashes into `arches`. */
function gatherArch(
  arches: Map<string, ArchGroup>,
  frame: ArchFrame,
  e: { from: string; to: string },
  from: ModelNode,
  to: ModelNode,
  a: Point,
  b: Point,
  baseTo: boolean,
  baseFrom: boolean,
  alpha: (id: string) => number,
  st: RenderState,
  scene: Scene,
  cam: Camera,
  width: number,
  height: number,
  margin: number,
): void {
  // Straight from end to end: the arch goes under whatever a route on the surface would go round.
  let p = a, q = b;
  if (baseTo) p = baseAnchor(scene, cam, e.to, q) ?? p;
  if (baseFrom) q = baseAnchor(scene, cam, e.from, p) ?? q;
  const len = Math.hypot(q.x - p.x, q.y - p.y);
  if (len < 1) return;
  const ux = (q.x - p.x) / len, uy = (q.y - p.y) / len;
  const boxTo = screenBox(to, cam), boxFrom = screenBox(from, cam);
  const ra = baseTo ? 0 : boxTo ? rimAlong(boxTo, ux, uy) : screenRadius(to, cam);
  const rb = baseFrom ? 0 : boxFrom ? rimAlong(boxFrom, -ux, -uy) : screenRadius(from, cam);
  const line = trim([p, q], ra, rb + 2);
  if (!line) return;
  const [s, t] = line as [Point, Point];
  // Off screen: the arch lies within its chord and the chord drawn at its deepest point (pulled towards the window
  // middle by the perspective), hung lower by at most its depth times the drop.
  const zmax = archDepth(s, t, frame);
  const sag = zmax * ARCH.drop;
  const k = frame.eye > 0 ? frame.eye / (frame.eye + zmax) : 1;
  const xs = [s.x, t.x, frame.cx + (s.x - frame.cx) * k, frame.cx + (t.x - frame.cx) * k];
  const ys = [s.y, t.y, frame.cy + (s.y - frame.cy) * k, frame.cy + (t.y - frame.cy) * k];
  if (Math.max(...xs) < -margin || Math.min(...xs) > width + margin || Math.max(...ys) + sag < -margin || Math.min(...ys) > height + margin) return;
  const quiet = from.visual === "done" && to.visual === "done";
  const hot = isFocused(st, e.from) || isFocused(st, e.to);
  // A little stronger at the surface than a flat related edge (0.6), as it fades towards its deepest point.
  const al = Math.round(Math.min(alpha(e.from), alpha(e.to)) * (hot ? 1 : quiet ? 0.6 : 0.8) * 20) / 20;
  if (al <= 0) return;
  const key = `${hot ? 1 : 0}|${al}`;
  let g = arches.get(key);
  if (!g) {
    const levels = () => Array.from({ length: ARCH_LEVELS }, () => [] as Point[][]);
    arches.set(key, (g = { alpha: al, width: hot ? HOT_WIDTH : 1, under: levels(), over: levels() }));
  }
  const group = g;
  archDashes(s, t, frame, (pts, level, under) => (under ? group.under : group.over)[level]!.push(pts));
}

/** The arch dashes under the bases (`under`) or above them: each depth level thinner and fainter than the one above. */
function drawArches(ctx: CanvasRenderingContext2D, pal: Palette, arches: Map<string, ArchGroup>, under: boolean): void {
  if (!arches.size) return;
  ctx.setLineDash([]);
  ctx.strokeStyle = pal.edgeRelated;
  for (const g of arches.values()) {
    const levels = under ? g.under : g.over;
    for (let level = 0; level < ARCH_LEVELS; level++) {
      const dashes = levels[level]!;
      if (!dashes.length) continue;
      const u = archLevelDepth(level);
      ctx.globalAlpha = g.alpha * (1 - ARCH.fade * u);
      ctx.lineWidth = g.width * (1 - ARCH.shrink * u);
      ctx.beginPath();
      for (const d of dashes) {
        ctx.moveTo(d[0]!.x, d[0]!.y);
        for (let i = 1; i < d.length; i++) ctx.lineTo(d[i]!.x, d[i]!.y);
      }
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
  ctx.lineWidth = 1;
}

/** Blocks edges as lifted arches (aim-fal.85) this frame: set by render, read by edgeEnds for the knobs. */
let liftOn = false;

/** Lifted edges with one opacity and emphasis: runs of the line and of its shadow by height level, and arrow heads. */
interface LiftGroup {
  hot: boolean;
  alpha: number;
  width: number;
  runs: Point[][][];
  /** The runs over a box (aim-fal.88), by fade step (0 to FADE_STEPS − 1), then by height level; made when needed. */
  faint: Point[][][][];
  shadows: Point[][][];
  arrows: number[];
}

/** Whether a polyline on screen, lifted, may show: its bounds, and those of its points pushed out from the window
 *  middle as far as its middle lifts, against the window grown by `margin`. */
function liftVisible(pts: Point[], f: ArchFrame, width: number, height: number, margin: number): boolean {
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
  const h = riseHeight(len, f);
  const s = f.eye > 0 ? f.eye / (f.eye - h) : 1;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) {
    for (const [x, y] of [[p.x, p.y], [f.cx + (p.x - f.cx) * s, f.cy + (p.y - f.cy) * s]] as const) {
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y + h * RISE.drop);
    }
  }
  return !(x1 < -margin || y1 < -margin || x0 > width + margin || y0 > height + margin);
}

/** A blocks edge (its trimmed line on screen, from the blocker to the dependent) lifted into `lifted`, with its arrow
 *  head along the end of the curve. */
function gatherLift(
  lifted: Map<string, LiftGroup>,
  frame: ArchFrame,
  line: Point[],
  hot: boolean,
  al: number,
  width: number,
  arrow: [number, number] | undefined,
  over: ShapeGrid | undefined,
  a: string,
  b: string,
): void {
  // A routed line comes as its curve on the plane already (aim-fal.82.1).
  const risen = riseLine(line, frame);
  if (!risen) return;
  // The head along the end of the lifted curve; the line and its shadow stop at its base.
  const tip = risen.pts[risen.pts.length - 1]!;
  const head = arrow && headBase(risen.pts, arrow[0]);
  const r = head
    ? {
        pts: cutAtHead(risen.pts, head, mixPoint),
        u: cutAtHead(risen.u, head, (p, q, t) => p + (q - p) * t),
        shadow: cutAtHead(risen.shadow, head, mixPoint),
      }
    : risen;
  const key = `${hot ? 1 : 0}|${al}`;
  let g = lifted.get(key);
  if (!g) {
    const levels = () => Array.from({ length: RISE_LEVELS }, () => [] as Point[][]);
    lifted.set(key, (g = { hot, alpha: al, width, runs: levels(), faint: [], shadows: levels(), arrows: [] }));
  }
  const group = g;
  const cut = over && overSplit(r.pts, r.u, over, a, b);
  if (cut)
    riseRuns(
      cut.pts,
      cut.u,
      (run, level, fade) => {
        if (fade >= FADE_STEPS) return void group.runs[level]!.push(run);
        const f = (group.faint[fade] ??= Array.from({ length: RISE_LEVELS }, () => []));
        f[level]!.push(run);
      },
      cut.fade,
    );
  else riseRuns(r.pts, r.u, (run, level) => group.runs[level]!.push(run));
  if (RISE.shadow > 0) riseRuns(r.shadow, r.u, (run, level) => group.shadows[level]!.push(run));
  if (head) pushHead(g.arrows, tip, head.u, arrow!);
}

/** An arrow head `[length, half width]` into `arrows`: its tip at `tip`, pointing along `u`, the middle of its base one
 *  length back on the line, where the line stops (headBase, cutAtHead). */
function pushHead(arrows: number[], tip: Point, u: [number, number], [l, half]: [number, number]): void {
  const [ux, uy] = u;
  const bx = tip.x - ux * l, by = tip.y - uy * l;
  arrows.push(tip.x, tip.y, bx - uy * half, by + ux * half, bx + uy * half, by - ux * half);
}

/** Traces runs of polylines into the current path. */
function traceRuns(ctx: CanvasRenderingContext2D, runs: Point[][]): void {
  for (const d of runs) {
    ctx.moveTo(d[0]!.x, d[0]!.y);
    for (let i = 1; i < d.length; i++) ctx.lineTo(d[i]!.x, d[i]!.y);
  }
}

/** The shadows of the lifted edges on the plane: wider and fainter the higher the line above them. */
function drawLiftShadows(ctx: CanvasRenderingContext2D, pal: Palette, lifted: Map<string, LiftGroup>): void {
  if (!lifted.size || RISE.shadow <= 0) return;
  const dark = pal === palettes.dark;
  ctx.setLineDash([]);
  ctx.strokeStyle = "#000";
  // Butt ends, so the runs of neighbouring levels meet without overlapping (round ends left darker dots there).
  ctx.lineJoin = "round";
  for (const g of lifted.values()) {
    for (let level = 0; level < RISE_LEVELS; level++) {
      const runs = g.shadows[level]!;
      if (!runs.length) continue;
      const u = riseLevelHeight(level);
      ctx.globalAlpha = g.alpha * RISE.shadow * (dark ? 0.7 : 0.22) * (1 - 0.6 * u);
      ctx.lineWidth = g.width * (1.5 + 3 * u);
      ctx.beginPath();
      traceRuns(ctx, runs);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
  ctx.lineWidth = 1;
  ctx.lineJoin = "miter";
}

/** The layer the lifted edges draw into (aim-fal.88), the size of the canvas; made when first needed. */
let liftLayer: HTMLCanvasElement | undefined;

/** The lifted edges: each height level a little wider and stronger than the one below, then the arrow heads.
 *  A line is many pieces (height levels, fade steps over boxes, the head) meeting end to end. Drawn straight onto the
 *  canvas, each seam showed: round ends overlap into a brighter dot where the line is see-through (as the rest colour
 *  always is), butt ends leave a darker notch, as their edge pixels each cover only part. So the pieces of one colour
 *  go into a layer as a mask, added up ("lighter"): at a seam the two parts add up to the whole pixel, as along one
 *  stroke. The mask then takes the colour and goes onto the canvas; the rest colour first, the emphasis over it. */
function drawLifted(ctx: CanvasRenderingContext2D, pal: Palette, lifted: Map<string, LiftGroup>): void {
  if (!lifted.size) return;
  const canvas = ctx.canvas;
  const layer = (liftLayer ??= document.createElement("canvas"));
  if (layer.width !== canvas.width || layer.height !== canvas.height) {
    layer.width = canvas.width;
    layer.height = canvas.height;
  }
  const l = layer.getContext("2d")!;
  const m = ctx.getTransform();
  for (const hot of [false, true]) {
    const groups = [...lifted.values()].filter((g) => g.hot === hot);
    if (!groups.length) continue;
    // Only the part of the layer the lines cover is cleared and copied: the bounds of their points, grown by the
    // widest line, in canvas pixels.
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, wide = 0;
    const grow = (x: number, y: number) => {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    };
    for (const g of groups) {
      wide = Math.max(wide, g.width * (1 + RISE.grow));
      for (const level of g.runs) for (const d of level) for (const p of d) grow(p.x, p.y);
      for (const step of g.faint) for (const level of step ?? []) for (const d of level) for (const p of d) grow(p.x, p.y);
      for (let k = 0; k < g.arrows.length; k += 2) grow(g.arrows[k]!, g.arrows[k + 1]!);
    }
    const px0 = Math.max(0, Math.floor((x0 - wide) * m.a + m.e)), py0 = Math.max(0, Math.floor((y0 - wide) * m.d + m.f));
    const px1 = Math.min(layer.width, Math.ceil((x1 + wide) * m.a + m.e)), py1 = Math.min(layer.height, Math.ceil((y1 + wide) * m.d + m.f));
    if (px1 <= px0 || py1 <= py0) continue;
    const w = px1 - px0, h = py1 - py0;
    l.setTransform(1, 0, 0, 1, 0, 0);
    l.globalCompositeOperation = "source-over";
    l.clearRect(px0, py0, w, h);
    l.setTransform(m);
    l.globalCompositeOperation = "lighter";
    l.strokeStyle = l.fillStyle = "#fff";
    l.lineJoin = "round";
    l.lineCap = "butt";
    for (const g of groups) liftMask(l, g);
    // The mask takes the colour, then goes onto the canvas at the colour's own opacity ("source-atop" keeps to the
    // rectangle, where "source-in" would make the browser composite the whole layer).
    const [rgb, see] = splitAlpha(hot ? pal.edgeBlocks : pal.edgeBlocksRest);
    l.setTransform(1, 0, 0, 1, 0, 0);
    l.globalCompositeOperation = "source-atop";
    l.globalAlpha = 1;
    l.fillStyle = rgb;
    l.fillRect(px0, py0, w, h);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = see;
    ctx.drawImage(layer, px0, py0, w, h, px0, py0, w, h);
    ctx.restore();
  }
  l.globalCompositeOperation = "source-over";
}

/** A palette colour as its opaque colour and its opacity: `rgba(r,g,b,a)` as `rgb(r,g,b)` and a, any other as itself
 *  and 1. */
function splitAlpha(color: string): [string, number] {
  const m = /^rgba\(\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([\d.]+)\s*\)$/.exec(color);
  return m ? [`rgb(${m[1]},${m[2]},${m[3]})`, Number(m[4])] : [color, 1];
}

/** One group of lifted edges into the mask of drawLifted, each piece at its opacity. */
function liftMask(l: CanvasRenderingContext2D, g: LiftGroup): void {
  for (let level = 0; level < RISE_LEVELS; level++) {
    const runs = g.runs[level]!;
    if (!runs.length) continue;
    const u = riseLevelHeight(level);
    l.globalAlpha = Math.min(1, g.alpha * (1 + RISE.bright * u));
    l.lineWidth = g.width * (1 + RISE.grow * u);
    l.beginPath();
    traceRuns(l, runs);
    l.stroke();
  }
  // Over a box, fading in steps (aim-fal.88).
  g.faint.forEach((byLevel, step) => {
    const share = overBoxShare(step);
    for (let level = 0; level < RISE_LEVELS; level++) {
      const runs = byLevel[level]!;
      if (!runs.length) continue;
      const u = riseLevelHeight(level);
      l.globalAlpha = Math.min(1, g.alpha * (1 + RISE.bright * u)) * share;
      l.lineWidth = g.width * (1 + RISE.grow * u);
      l.beginPath();
      traceRuns(l, runs);
      l.stroke();
    }
  });
  if (g.arrows.length) {
    // As strong as the line at the surface, where it meets the head.
    l.globalAlpha = Math.min(1, g.alpha * (1 + RISE.bright * riseLevelHeight(0)));
    l.beginPath();
    for (let k = 0; k < g.arrows.length; k += 6) {
      l.moveTo(g.arrows[k]!, g.arrows[k + 1]!);
      l.lineTo(g.arrows[k + 2]!, g.arrows[k + 3]!);
      l.lineTo(g.arrows[k + 4]!, g.arrows[k + 5]!);
      l.closePath();
    }
    l.fill();
  }
}

/** How strong a lifted edge shows where it passes over the text of a box (aim-fal.88), as a share of its opacity
 *  elsewhere. */
const OVER_BOX = 0.2;

/** The share of its opacity a lifted edge keeps at fade step `step` over a box: full at the border, eased down to
 *  OVER_BOX where the text starts (Anders, 2026-12-01: "a fading progression that starts at the border and reaches
 *  max when the actual text starts"). */
function overBoxShare(step: number): number {
  const f = step / FADE_STEPS;
  return OVER_BOX + (1 - OVER_BOX) * f * f * (3 - 2 * f);
}

/** The boxes on screen this frame that lifted edges fade over (aim-fal.88), each with where its content starts: every
 *  box but project roots (drawn as their bases). Diamonds keep their titles below them, in labels drawn over the edges. */
function overGrid(ctx: CanvasRenderingContext2D, scene: Scene, cam: Camera, order: string[], S: (id: string) => Point, width: number, height: number, st: RenderState): ShapeGrid {
  const shapes = new Map<string, Shape>();
  for (const id of order) {
    const m = scene.model!.nodes.get(id)!;
    if (m.foldedInto || scene.baseIds.has(id)) continue;
    const box = screenBox(m, cam);
    if (!box) continue;
    const c = S(id);
    if (c.x + box.hw < 0 || c.y + box.hh < 0 || c.x - box.hw > width || c.y - box.hh > height) continue;
    shapes.set(id, { c, hw: box.hw, hh: box.hh, diamond: false, text: boxContent(ctx, m, c, box, st) });
  }
  return new ShapeGrid(shapes);
}

/** Where the content of a box starts and ends on screen, as drawBoxTitle and drawCollapsed draw it: the block of its
 *  title lines (their widest line by the glyphs' height), with a collapsed idea's icon on the left. Its centre when
 *  nothing is drawn inside. */
function boxContent(ctx: CanvasRenderingContext2D, m: ModelNode, c: Point, box: Box, st: RenderState): [number, number, number, number] {
  const shown = box.lines?.length && (m.collapsed || !m.dim || st.selected === m.node.id) ? box.lines : undefined;
  const px = box.fontPx ?? 0;
  const half = shown ? ((shown.length - 1) * lineHeight(px)) / 2 + px * 0.4 : 0;
  let wide = 0;
  if (shown) {
    const font = boxFont(px, m.collapsed ? !m.faded : boxIsBig(m));
    for (const t of shown) wide = Math.max(wide, Math.min(textWidth(ctx, font, t), box.maxW ?? Infinity));
  }
  if (m.collapsed) {
    const s = box.icon ?? 0;
    const pad = Math.min((box.hh * 2 - s) / 2, s * 0.2);
    const x0 = c.x - box.hw + pad;
    const top = Math.max(half, s / 2);
    return [x0, c.y - top, x0 + s + pad + wide, c.y + top];
  }
  return [c.x - wide / 2, c.y - half, c.x + wide / 2, c.y + half];
}

const crossings = new CrossingIndex();

/** The crossing index for the layout drawn now, built again when the graph or the layout changed. While nodes
 *  move (a reflow) the last one stays: every candidate is checked on screen again, so a stale index can only miss a
 *  gap, never cut a wrong one. */
/** Node shapes in layout units, for the crossing index and the bends of routed edges; none for a project root. */
function worldShapes(scene: Scene): Map<string, Shape> {
  const shapes = new Map<string, Shape>();
  for (const [id, m] of scene.model!.nodes) {
    const p = scene.pos.get(id);
    if (!p || m.foldedInto || scene.baseIds.has(id)) continue;
    const { hw, hh } = worldHalfSize(m);
    shapes.set(id, { c: p, hw, hh, diamond: !isBox(m) });
  }
  return shapes;
}

/** How far a curve keeps off a node it must not run into, in layout units. */
const BEND_CLEAR = 2;

/** The bends of routed edges by route key, worked out as needed and kept as long as the crossing index keeps its
 *  edges: until positions or routes change, never while the layout moves. */
const bendCache: { model?: object; version: number; map: Map<string, Bends>; grid?: ShapeGrid } = { version: -1, map: new Map() };

/** How the routed edge from `from` to `to` (as stored) curves, in the order it draws: from `to`. Each leg swings out
 *  less where the full curve would run into a node its straight leg keeps out of (aim-fal.82.1). Undefined without a
 *  route. */
function bendsFor(scene: Scene, from: string, to: string): Bends | undefined {
  const key = routeKey(from, to);
  const via = scene.routes.get(key);
  const a = scene.pos.get(to), b = scene.pos.get(from);
  if (!via?.length || !a || !b || !scene.model) return undefined;
  if (bendCache.model !== scene.model || (bendCache.version !== scene.version && !scene.busy)) {
    bendCache.model = scene.model;
    bendCache.version = scene.version;
    bendCache.map = new Map();
    bendCache.grid = undefined;
  }
  let got = bendCache.map.get(key);
  if (got) return got;
  const grid = (bendCache.grid ??= new ShapeGrid(worldShapes(scene)));
  const pts = polyline(a, [...via].reverse(), b);
  got = bends(pts, (curve, i) => {
    const leg = new Set<string>();
    grid.hits(pts[i]!, pts[i + 1]!, BEND_CLEAR, (id) => leg.add(id));
    let clear = true;
    for (let k = 0; clear && k + 1 < curve.length; k++) {
      grid.hits(curve[k]!, curve[k + 1]!, BEND_CLEAR, (id) => {
        if (id !== from && id !== to && !leg.has(id)) clear = false;
      });
    }
    return clear;
  });
  bendCache.map.set(key, got);
  return got;
}

function crossingsFor(scene: Scene, arch: boolean, lift: boolean): CrossingIndex {
  const model = scene.model!;
  if (crossings.model === model && crossings.arch === arch && crossings.lift === lift && (crossings.version === scene.version || scene.busy)) return crossings;
  const shapes = worldShapes(scene);
  const edges: WorldEdge[] = [];
  const worldAnchor = (id: string, toward: Point): Point | undefined => {
    const b = scene.bases.find((x) => x.id === id);
    let best: Point | undefined, bestD = Infinity;
    for (const [x, y] of b?.outline ?? []) {
      const d = (x - toward.x) ** 2 + (y - toward.y) ** 2;
      if (d < bestD) [best, bestD] = [{ x, y }, d];
    }
    return best;
  };
  const add = (key: string, from: string, to: string) => {
    const a = scene.pos.get(to), b = scene.pos.get(from);
    if (!a || !b) return;
    const pts = polyline(a, scene.routes.get(routeKey(from, to))?.slice().reverse(), b);
    if (scene.baseIds.has(to)) pts[0] = worldAnchor(to, pts[1]!) ?? pts[0]!;
    if (scene.baseIds.has(from)) pts[pts.length - 1] = worldAnchor(from, pts[pts.length - 2]!) ?? pts[pts.length - 1]!;
    // A routed edge as its curve, sampled as the screen samples it before cutting each step into `sub`.
    edges.push({ key, pts: pts.length > 2 ? spline(pts, bendsFor(scene, from, to)) : pts, a: to, b: from });
  };
  // The same edges the scene may draw, whatever the focus: parent links and graph edges, in the order drawn.
  for (const [id, m] of model.nodes) {
    if (m.parent && !m.satelliteOf && !m.foldedInto && !scene.baseIds.has(m.parent)) add(`p|${routeKey(id, m.parent)}`, id, m.parent);
  }
  const folded = new Set<string>();
  for (const edge of model.edges) {
    if (edge.type === "parent-child") continue;
    const e = foldEdge(model, edge);
    if (!e) continue;
    if (e !== edge) {
      const k = `${e.type} ${e.from} ${e.to}`;
      if (folded.has(k)) continue;
      folded.add(k);
    }
    const from = model.nodes.get(e.from), to = model.nodes.get(e.to);
    if (!from || !to || onOwnBase(scene, e.from, to) || onOwnBase(scene, e.to, from)) continue;
    // Arches lie under every surface edge and box (aim-fal.76): no gaps for them, none in them.
    if (arch && e.type !== "blocks") continue;
    // Lifted edges lie over every surface edge and box (aim-fal.85): no gaps for them, none in them.
    if (lift && e.type === "blocks") continue;
    add(`${e.type}|${routeKey(e.from, e.to)}`, e.from, e.to);
  }
  crossings.build(edges, shapes);
  crossings.model = model;
  crossings.version = scene.version;
  crossings.arch = arch;
  crossings.lift = lift;
  return crossings;
}

/** How strong a base's icon shows, and the font of its title on the top edge. */
const ICON_ALPHA = 0.2;
/** How strong the part of a base's icon outside the base shows, as a share of the part inside. */
const ICON_OUTSIDE = 0.4;
/** Zoomed out, how strong the icon shows over the nodes: see-through enough that the blobs under the scene, and the
 *  pulses of running, waiting and failed work, still show through it. */
const ICON_TOP = 0.45;
/** A base in its own colour: the fill and the border, by theme. */
const BASE_FILL_LIGHT = 0.1;
const BASE_FILL_DARK = 0.13;
const BASE_STROKE_LIGHT = 0.35;
const BASE_STROKE_DARK = 0.4;
/** The rim of a base in its accent colour (Anders, 2026-11-30: "Could we have it decide on base and accent color?!"),
 *  by theme, and its width in CSS pixels: a little stronger than a plain border, so the pair reads together. */
const BASE_ACCENT_LIGHT = 0.6;
const BASE_ACCENT_DARK = 0.65;
const BASE_ACCENT_WIDTH = 1.5;
const BASE_FONT = "600 12px system-ui, sans-serif";

/** Traces a base outline on screen as a smooth closed curve: quadratic pieces through the midpoints of its sides. */
function basePath(ctx: CanvasRenderingContext2D, pts: Point[]): void {
  const n = pts.length;
  const mid = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const start = mid(pts[n - 1]!, pts[0]!);
  ctx.beginPath();
  ctx.moveTo(start.x, start.y);
  for (let i = 0; i < n; i++) {
    const p = pts[i]!, q = mid(p, pts[(i + 1) % n]!);
    ctx.quadraticCurveTo(p.x, p.y, q.x, q.y);
  }
  ctx.closePath();
}

/** Starts a path along the outline of the base of root `id` on screen, grown by `grow` pixels outwards from the
 *  middle of its bounds: what a highlight ring, the arrival pulse and the selection draw on a root drawn as its base
 *  (aim-fal.70). False when the root isn't drawn as a base or its outline hasn't come. */
export function baseOutlinePath(ctx: CanvasRenderingContext2D, scene: Scene, cam: Camera, id: string, grow = 0): boolean {
  const b = scene.baseOf(id);
  if (!b || b.outline.length < 3) return false;
  const pts = b.outline.map(([x, y]) => cam.toScreen({ x, y }));
  if (grow) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) {
      x0 = Math.min(x0, p.x);
      y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x);
      y1 = Math.max(y1, p.y);
    }
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const sx = 1 + grow / Math.max(1, (x1 - x0) / 2), sy = 1 + grow / Math.max(1, (y1 - y0) / 2);
    for (const p of pts) {
      p.x = cx + (p.x - cx) * sx;
      p.y = cy + (p.y - cy) * sy;
    }
  }
  basePath(ctx, pts);
  return true;
}

/** The top-most point of the outline of the base of root `id`, in layout units, where its title sits; none when the
 *  root isn't drawn as a base or its outline hasn't come. */
function baseTop(scene: Scene, id: string): Point | undefined {
  const b = scene.baseOf(id);
  if (!b?.outline.length) return undefined;
  let top = b.outline[0]!;
  for (const p of b.outline) if (p[1] < top[1]) top = p;
  return { x: top[0], y: top[1] };
}

/** The status of the sessions on a root drawn as its base (aim-fal.70): shown as a dot before its title, never as a
 *  ring round a box. None without sessions or an open decision; a closed root's own status isn't news. */
function baseRing(m: ModelNode, list: Session[] | undefined, quiet?: (key: string) => boolean): Ring | undefined {
  if (!list?.length && !m.openDecision) return undefined;
  return nodeRing(m, list, quiet);
}

/** A project icon to draw over the nodes, zoomed out: where on screen, its size, and how strong. */
interface OverIcon {
  img: CanvasImageSource;
  x: number;
  y: number;
  s: number;
  a: number;
}

/** The dot before a base title that shows the sessions on its root (aim-fal.70): its radius, and the gap to the text,
 *  in CSS pixels. */
const BASE_DOT = 3.5;
const BASE_DOT_GAP = 5;

/** A base title waiting to be laid out: its base on screen (x0 to x1, the top-most point), the room its own top edge
 *  gives, and the session dot before it. */
interface PendingTitle {
  id: string;
  m: ModelNode;
  x0: number;
  x1: number;
  top: Point;
  room: number;
  ring: Ring | undefined;
  strength: number;
  dot: number;
}

/** A base title laid out: its lines, the last on the top edge and the one before it above, and its box on screen. */
interface PlacedTitle extends PendingTitle {
  lines: string[];
  cx: number;
  box: { x0: number; y0: number; x1: number; y1: number };
}

/** How wide a base title may run on one line, past its base, in CSS pixels; a longer one goes onto two lines, each at
 *  most this wide (Anders, on aim-fal.46: "Sometimes the ellipsis feel a bit overzealous"). Only a title that doesn't
 *  fit two such lines is cut. */
const BASE_TITLE_MAX = 240;
/** The line height of a base title on two lines, and the gap a title keeps from the next, in CSS pixels. */
const BASE_TITLE_LINE = 14;
const BASE_TITLE_GAP = 6;

/** `text` cut with an ellipsis to at most `max` pixels wide at the base font; the text itself where it fits. */
function cutTo(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (textWidth(ctx, BASE_FONT, text) <= max) return text;
  let chars = Array.from(text);
  while (chars.length > 1 && textWidth(ctx, BASE_FONT, chars.join("") + "…") > max) chars = chars.slice(0, -1);
  return chars.join("").trimEnd() + "…";
}

/** The ways to set a base title, best first: on one line as wide as it is; on two lines split where the wider is
 *  narrowest; on two lines within its own base, the second cut where it runs out. Each line at most `max` wide; the
 *  last line holds the session dot as well, `dot` wide. */
function titleShapes(ctx: CanvasRenderingContext2D, text: string, room: number, dot: number): string[][] {
  const w = (s: string) => textWidth(ctx, BASE_FONT, s);
  const shapes: string[][] = [];
  const max = Math.max(room, BASE_TITLE_MAX);
  if (w(text) + dot <= room) return [[text]];
  if (w(text) + dot <= max) shapes.push([text]);
  const words = text.split(/\s+/).filter(Boolean);
  // Two lines, split between words where the wider line is narrowest.
  let best: string[] | undefined, bestW = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(" "), b = words.slice(i).join(" ");
    const m = Math.max(w(a), w(b) + dot);
    if (m < bestW) [best, bestW] = [[a, b], m];
  }
  if (best && bestW <= max) shapes.push(best);
  else if (best) shapes.push([cutTo(ctx, best[0]!, max), cutTo(ctx, best[1]!, max - dot)]);
  // Within its own base: the first line filled word by word, the rest on the second, cut where it runs out.
  let first = "", i = 0;
  while (i < words.length && w(first ? `${first} ${words[i]}` : words[i]!) <= room) first = first ? `${first} ${words[i++]}` : words[i++]!;
  if (!first) shapes.push([cutTo(ctx, text, room - dot)]);
  else if (i === words.length) shapes.push([first]);
  else shapes.push([first, cutTo(ctx, words.slice(i).join(" "), room - dot)]);
  return shapes;
}

/** Lays out the base titles of a frame: each as wide or on as many lines as it reads in full, where that doesn't run
 *  into the title of another base; else within its own base, wrapped and cut. Every title first holds its narrowest
 *  shape, then takes the best that clears the others as they stand. */
function placeBaseTitles(ctx: CanvasRenderingContext2D, pending: PendingTitle[]): PlacedTitle[] {
  const widthOf = (t: PendingTitle, lines: string[]) =>
    Math.max(textWidth(ctx, BASE_FONT, lines[lines.length - 1]!) + t.dot, ...lines.slice(0, -1).map((l) => textWidth(ctx, BASE_FONT, l)));
  const place = (t: PendingTitle, lines: string[], shift = 0): PlacedTitle => {
    const w = widthOf(t, lines);
    // Within the base where it fits there, clear of the ends; centred on the base where it is wider, or moved aside by
    // `shift` to clear a neighbour.
    const cx = w <= t.room ? Math.min(Math.max(t.top.x, t.x0 + 12 + w / 2), t.x1 - 12 - w / 2) : (t.x0 + t.x1) / 2 + shift;
    const y0 = t.top.y - 9 - (lines.length - 1) * BASE_TITLE_LINE;
    return { ...t, lines, cx, box: { x0: cx - w / 2 - 3, y0, x1: cx + w / 2 + 3, y1: t.top.y + 9 } };
  };
  const shapes = pending.map((t) => titleShapes(ctx, t.m.node.title, t.room, t.dot));
  const placed = pending.map((t, i) => place(t, shapes[i]![shapes[i]!.length - 1]!));
  const clear = (a: PlacedTitle["box"], j: number) =>
    placed.every((p, k) => {
      if (k === j) return true;
      const b = p.box, g = BASE_TITLE_GAP;
      return a.x1 + g <= b.x0 || b.x1 + g <= a.x0 || a.y1 <= b.y0 || b.y1 <= a.y0;
    });
  placed.forEach((_, j) => {
    const t = pending[j]!;
    for (const lines of shapes[j]!.slice(0, -1)) {
      // Centred on its base, else slid aside by up to a third of its width, as long as it still spans the base middle.
      const w = widthOf(t, lines), step = w / 6;
      const shifts = w > t.room ? [0, step, -step, 2 * step, -2 * step] : [0];
      const p = shifts.map((d) => place(t, lines, d)).find((q) => clear(q.box, j));
      if (p) {
        placed[j] = p;
        return;
      }
    }
  });
  return placed;
}

/** Draws a laid-out base title, cut out of the border, with the session dot before its last line (aim-fal.70), and
 *  keeps its box for clicks. */
function drawBaseTitle(ctx: CanvasRenderingContext2D, t: PlacedTitle, pal: Palette): void {
  const { m, top, dot, lines } = t;
  ctx.font = BASE_FONT;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  lines.forEach((text, i) => {
    const y = top.y - (lines.length - 1 - i) * BASE_TITLE_LINE;
    const last = i === lines.length - 1;
    const w = textWidth(ctx, BASE_FONT, text) + (last ? dot : 0);
    if (last && t.ring) {
      const dx = t.cx - w / 2 + BASE_DOT;
      ctx.globalAlpha = t.strength;
      ctx.beginPath();
      ctx.arc(dx, y, BASE_DOT + 2, 0, Math.PI * 2);
      ctx.fillStyle = pal.bg;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(dx, y, BASE_DOT, 0, Math.PI * 2);
      ctx.fillStyle = ringColor(pal, t.ring.state);
      ctx.fill();
    }
    const x = t.cx + (last ? dot / 2 : 0);
    ctx.globalAlpha = t.strength * (m.faded ? 0.6 : 1);
    ctx.lineWidth = 4;
    ctx.strokeStyle = pal.bg;
    ctx.strokeText(text, x, y);
    ctx.fillStyle = m.visual === "done" ? pal.textMuted : pal.text;
    ctx.fillText(text, x, y);
  });
  baseTitles.push({ id: t.id, ...t.box });
}

/** Project bases (aim-fal.46): each root drawn as a smooth shape under its descendants, in a neutral placeholder
 *  fill (the colour is undecided), with the project icon large and translucent over it (dimmer past the outline)
 *  and the title on the top edge. Drawn first, under edges and nodes; a base takes its root's scope (dim out of the scope, faded as context). The
 *  selected or hovered root outlines its base. Returns the icons to draw over the nodes as `mix` (the blobs') rises. */
function drawBases(
  ctx: CanvasRenderingContext2D,
  scene: Scene,
  cam: Camera,
  pal: Palette,
  st: RenderState,
  mix: number,
): OverIcon[] {
  const model = scene.model!;
  const over: OverIcon[] = [];
  const titles: PendingTitle[] = [];
  ctx.lineJoin = "round";
  for (const b of scene.bases) {
    const m = model.nodes.get(b.id);
    // A collapsed idea that isn't open is drawn as its node (aim-fal.55), with the other nodes.
    if (!m || !scene.baseIds.has(b.id)) continue;
    const pts = b.outline.map(([x, y]) => cam.toScreen({ x, y }));
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) {
      x0 = Math.min(x0, p.x);
      y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x);
      y1 = Math.max(y1, p.y);
    }
    if (x1 < 0 || y1 < 0 || x0 > cam.width || y0 > cam.height || x1 - x0 < 2) continue;
    const strength = (m.dim ? DIM : 1) * (m.faded ? FADED : 1);
    ctx.globalAlpha = strength;
    basePath(ctx, pts);
    // The colour chosen with the icon, faint (Anders, 2026-11-29: "Let Haiku decide together with the icon"); the
    // neutral placeholder without one.
    const color = scene.baseColors.get(b.id);
    const dark = pal === palettes.dark;
    ctx.fillStyle = color ? withAlpha(color, dark ? BASE_FILL_DARK : BASE_FILL_LIGHT) : pal.baseFill;
    ctx.fill();
    // The rim in the accent colour where the icon came with one, else in the base colour.
    const accent = color && scene.baseAccents.get(b.id);
    ctx.lineWidth = accent ? BASE_ACCENT_WIDTH : 1;
    ctx.strokeStyle = accent
      ? withAlpha(accent, dark ? BASE_ACCENT_DARK : BASE_ACCENT_LIGHT)
      : color
        ? withAlpha(color, dark ? BASE_STROKE_DARK : BASE_STROKE_LIGHT)
        : pal.baseStroke;
    ctx.stroke();
    const icon = scene.icons.get(b.id);
    if (icon && x1 - x0 > 24) {
      // As large as fits the base's bounds, centred. Not cut off at the outline (Anders, 2026-11-30: "Have them not be
      // cut off by the area, but outside the area they are somewhat dimmer"): drawn dim whole, then again clipped to
      // the base, by as much as brings the inside up to the full strength over the dim copy.
      // Zoomed out it moves over the nodes, evenly strong (Anders, on aim-fal.46: "When zooming out, there is a
      // transition from them being in the background to them overlaying the nodes (and the previously mentioned
      // dimness disappearing)"): over the band where the blobs come in, the copy behind fades out and the one on top in.
      const s = Math.min(x1 - x0, y1 - y0) * 0.78;
      const ix = (x0 + x1) / 2 - s / 2, iy = (y0 + y1) / 2 - s / 2;
      const inside = strength * ICON_ALPHA * (1 - mix), outside = inside * ICON_OUTSIDE;
      if (inside > 0.005) {
        ctx.globalAlpha = outside;
        ctx.drawImage(icon, ix, iy, s, s);
        ctx.save();
        basePath(ctx, pts);
        ctx.clip();
        ctx.globalAlpha = (inside - outside) / (1 - outside);
        ctx.drawImage(icon, ix, iy, s, s);
        ctx.restore();
      }
      if (mix > 0.005) over.push({ img: icon, x: ix, y: iy, s, a: strength * ICON_TOP * mix });
    }
    // The selected root outlines its base; hovering shows nothing (Anders, 2026-11-29).
    if (st.selected === b.id) {
      ctx.globalAlpha = 1;
      ctx.strokeStyle = pal.selection;
      ctx.lineWidth = 2;
      basePath(ctx, pts);
      ctx.stroke();
    }
    // The title on the top edge, at the top-most point, cut out of the border; only where the base has room. Laid out
    // once every base is drawn, so a title can reach past a narrow base without colliding with a neighbour.
    const room = x1 - x0 - 24;
    if (room < 40 || m.dim) continue;
    let top = pts[0]!;
    for (const p of pts) if (p.y < top.y) top = p;
    const ring = baseRing(m, st.sessions.get(b.id), st.quiet);
    titles.push({ id: b.id, m, x0, x1, top, room, ring, strength, dot: ring ? BASE_DOT * 2 + BASE_DOT_GAP : 0 });
  }
  for (const t of placeBaseTitles(ctx, titles)) drawBaseTitle(ctx, t, pal);
  ctx.globalAlpha = 1;
  ctx.lineWidth = 1;
  return over;
}

/** Whether section frames are drawn. Off while they are on hold (aim-fal.44); the code stays to switch back on. */
const SECTION_FRAMES = false;

/** Room a section frame leaves around its nodes, in CSS pixels: to the sides and top, and below for the titles. */
const SECTION_PAD = 14;
const SECTION_TITLE_ROOM = 16;
const SECTION_FONT = "600 11px system-ui, sans-serif";

/** Section frames (aim-fal.44): a rounded box around each section's nodes where they are drawn now, so it follows
 *  live layout changes, with the label on its top edge. Drawn first, under edges and nodes. A frame takes the
 *  strongest of its nodes' scope: dim when all of them are out of the scope, faded when all are context. */
function drawSections(ctx: CanvasRenderingContext2D, scene: Scene, cam: Camera, pal: Palette, scr: Map<string, Point>): void {
  const model = scene.model!;
  const titles = cam.k > 0.3;
  ctx.font = SECTION_FONT;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.lineJoin = "round";
  for (const sec of scene.sections) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    let strength = 0;
    for (const id of sec.ids) {
      const m = model.nodes.get(id);
      const c = scr.get(id);
      if (!m || !c) continue;
      // A box (aim-fal.25) holds its title; a circle has it below, in the room the frame leaves at its bottom.
      const box = screenBox(m, cam);
      const r = screenRadius(m, cam);
      const hw = box ? box.hw : r, hh = box ? box.hh : r;
      x0 = Math.min(x0, c.x - hw);
      y0 = Math.min(y0, c.y - hh);
      x1 = Math.max(x1, c.x + hw);
      y1 = Math.max(y1, c.y + hh);
      strength = Math.max(strength, (m.dim ? DIM : 1) * (m.faded ? FADED : 1));
    }
    if (!Number.isFinite(x0)) continue;
    const pad = SECTION_PAD;
    x0 -= pad;
    y0 -= pad + (titles ? 6 : 0);
    x1 += pad;
    y1 += pad + (titles ? SECTION_TITLE_ROOM : 0);
    if (x1 < 0 || y1 < 0 || x0 > cam.width || y0 > cam.height) continue;
    const w = x1 - x0, h = y1 - y0;
    ctx.globalAlpha = strength;
    ctx.beginPath();
    ctx.roundRect(x0, y0, w, h, Math.min(14, w / 4, h / 4));
    ctx.fillStyle = pal.sectionFill;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = pal.sectionStroke;
    ctx.stroke();
    // The label on the top edge, cut out of the border by a stroke in the background colour; left out when the
    // frame is too narrow for a few letters of it.
    const room = w - 28;
    if (room < 24) continue;
    let text = sec.label;
    if (textWidth(ctx, SECTION_FONT, text) > room) {
      while (text.length > 1 && textWidth(ctx, SECTION_FONT, text + "…") > room) text = text.slice(0, -1);
      text = text.trimEnd() + "…";
    }
    ctx.font = SECTION_FONT;
    ctx.lineWidth = 4;
    ctx.strokeStyle = pal.bg;
    ctx.strokeText(text, x0 + 14, y0);
    ctx.fillStyle = pal.textMuted;
    ctx.fillText(text, x0 + 14, y0);
  }
  ctx.globalAlpha = 1;
  ctx.lineWidth = 1;
}

/** Drawn as a diamond: decisions, satellites or not. */
function isDecision(m: ModelNode): boolean {
  return !!m.satelliteOf || m.node.type === "decision";
}

function tinyStyle(m: ModelNode, pal: Palette): [string, number] {
  if (isDecision(m)) return [m.openDecision ? pal.me : m.node.status !== "closed" ? pal.waiting : pal.done, 1];
  switch (m.visual) {
    case "done": return [pal.done, 1];
    case "active": return [pal.active, 1];
    case "ready": return [pal.ready, 1];
    case "waiting": return [pal.waiting, 0.6];
    default: return [pal.deferred, 0.45];
  }
}

export interface OverlayResult {
  /** Something animates on screen: draw the overlay again. */
  live: boolean;
}

/** What keeps moving at rest (aim-fal.56): the moving status rings in view and the glow at the canvas edge towards
 *  those out of view. Each on a small canvas of its own (sprites.ts). `live` (the camera or the nodes move): each
 *  drawn as it is at `now`; otherwise as a sheet that the compositor plays. Answers whether there are any, and
 *  whether some still wait for their sheets. */
export function renderMoving(sprites: Sprites, scene: Scene, cam: Camera, pal: Palette, st: RenderState, now: number, dpr: number, live: boolean): { any: boolean; pending: boolean } {
  sprites.begin();
  const model = scene.model;
  if (!model) return sprites.end();
  const inView = (p: Point, pad: number) => p.x >= -pad && p.y >= -pad && p.x <= cam.width + pad && p.y <= cam.height + pad;
  // Moving rings fade with the still ones as the blobs come in (aim-fal.36); faded out, they cost no frames.
  const ringMix = 1 - blobMix(cam.k);

  for (const id of ringCandidates(model, st)) {
    const m = model.nodes.get(id);
    const ring = m && nodeRing(m, st.sessions.get(id), st.quiet);
    const p = scene.pos.get(id);
    // Rings that stand still are on the scene; a root drawn as its base shows its sessions on its title instead.
    if (!ring?.moving || !m || m.dim || m.foldedInto || !p || scene.baseIds.has(id)) continue;
    const c = cam.toScreen(p);
    const r = screenRadius(m, cam);
    const box = screenBox(m, cam);
    const seen = inView(c, (box ? box.hw : r) + 30);
    // In view and faded out: nothing to draw. Out of view: its band on the edge pulses (below).
    if (!seen || ringMix <= 0.01) continue;
    const color = ringColor(pal, ring.state);
    const motion = activityMotion(ring, box, `${ring.state} ${color} ${ringMix.toFixed(3)} ${box ? `${box.hw} ${box.hh}` : r}`);
    sprites.draw(`ring\n${id}`, activityBounds(c, r, box), dpr, now, live, motion, (ctx, t) => {
      ctx.globalAlpha = ringMix;
      drawActivity(ctx, c, r, box, ring, pal, t);
      ctx.globalAlpha = 1;
    });
  }
  drawEdgePulses(sprites, cam, pal, st, edgePulses(scene, cam, st), now, dpr, live);
  return sprites.end();
}

/** What moves on the overlay for a while and then settles: placer frames, the focus pulse. Drawn on its own canvas
 *  above the scene, and only for the nodes it touches. */
export function renderOverlay(ctx: CanvasRenderingContext2D, scene: Scene, cam: Camera, pal: Palette, st: RenderState, now: number): OverlayResult {
  ctx.clearRect(0, 0, cam.width, cam.height);
  const model = scene.model;
  if (!model) return { live: false };
  let fast = false;
  if (st.attention && !st.attention.idle) {
    const all = [...st.sessions.values()].flat();
    const outline = (id: string, c: Point, grow: number) => {
      const m = model.nodes.get(id);
      if (!m) return false;
      // A root drawn as its base: the ring goes round the base (aim-fal.70); none before its outline comes.
      if (scene.baseIds.has(id)) return baseOutlinePath(ctx, scene, cam, id, grow);
      outlinePath(ctx, c, screenRadius(m, cam), screenBox(m, cam), grow);
      return true;
    };
    // A frame out of view: the edge band points at it, like activity, fading with the frame.
    // The band of a frame under the pointer stands out as a node band does: a click flies there.
    const off = (s: Point, strength: number, key: string) => {
      const hover = key === st.hoveredFrame;
      drawEdgeBand(ctx, cam.width, cam.height, perimeterAt(cam.width, cam.height, s), pal.attention, {
        alpha: Math.min(1, 0.45 * strength + (hover ? 0.4 : 0)),
        half: FRAME_BAND_HALF,
        across: 10 * (hover ? 2.2 : 1),
      });
    };
    if (st.attention.draw(ctx, scene, cam, pal, all, now, outline, off)) fast = true;
  }

  if (st.pulse) {
    const t = (now - st.pulse.start) / 1200;
    const p = scene.pos.get(st.pulse.id);
    const m = model.nodes.get(st.pulse.id);
    if (t < 1) fast = true;
    if (t >= 0 && t < 1 && p && m && scene.baseIds.has(st.pulse.id)) {
      // A root drawn as its base (aim-fal.70): the pulse grows out of the base outline, in the selection colour, or
      // its session's where it has one (the dot before its title).
      const ring = baseRing(m, st.sessions.get(st.pulse.id), st.quiet);
      ctx.strokeStyle = ring ? ringColor(pal, ring.state) : pal.selection;
      ctx.globalAlpha = 1 - t;
      ctx.lineWidth = 3;
      if (baseOutlinePath(ctx, scene, cam, st.pulse.id, 2 + t * 40)) ctx.stroke();
      ctx.globalAlpha = 1;
    } else if (t >= 0 && t < 1 && p && m) {
      const c = cam.toScreen(p);
      // In the colour and style of the border of the node (Anders, on aim-fal.50: "unless there's an active outline,
      // the highlighter should use the border color and style of the node. So purple or blue, or dashed white"):
      // its status ring where it has one (dashed while running), else its own border (dashed when deferred).
      const box = screenBox(m, cam);
      const ring = nodeRing(m, st.sessions.get(st.pulse.id), st.quiet);
      const look = nodeLook(m, pal, !box);
      const [color, dash, width] = ring
        ? [ringColor(pal, ring.state), ring.state === "running" ? (box ? [10, 8] : [5, 4]) : undefined, 2]
        : [m.openDecision && !box ? pal.me : look.stroke ?? pal.selection, look.dash, look.width];
      ctx.strokeStyle = color;
      ctx.globalAlpha = 1 - t;
      ctx.lineWidth = 3;
      // The dash keeps its proportions at the width of the pulse.
      if (dash) ctx.setLineDash(dash.map((d) => (d * 3) / width));
      // It grows out of the selection outline the node has and keeps its shape (Anders, on aim-fal.50: "should match
      // whatever border there is already"): a box keeps the corners of that outline, a diamond stays a diamond.
      const from = box ? BOX_SELECTION : 4;
      outlinePath(ctx, c, screenRadius(m, cam), box, from + t * 40, 4 + BOX_SELECTION);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }
  }
  return { live: fast };
}

/** Marker-tool notes: a small pin where each was made, riding along with its node. */
function drawNotes(ctx: CanvasRenderingContext2D, scene: Scene, cam: Camera, pal: Palette, notes: Note[]): void {
  ctx.save();
  ctx.font = "600 10px system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  for (const n of notes) {
    const at = n.nodeId ? scene.pos.get(n.nodeId) : undefined;
    const p = at && n.dx !== undefined && n.dy !== undefined ? { x: at.x + n.dx, y: at.y + n.dy } : { x: n.x, y: n.y };
    const s = cam.toScreen(p);
    if (s.x < -20 || s.y < -30 || s.x > cam.width + 20 || s.y > cam.height + 20) continue;
    ctx.fillStyle = pal.selection;
    ctx.strokeStyle = pal.bg;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(s.x, s.y);
    ctx.arc(s.x, s.y - 11, 6, Math.PI * 0.75, Math.PI * 2.25);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = pal.bg;
    ctx.beginPath();
    ctx.arc(s.x, s.y - 11, 2.2, 0, Math.PI * 2);
    ctx.fill();
    if (cam.k > 0.5) {
      ctx.lineWidth = 3;
      ctx.strokeText(n.id, s.x + 8, s.y - 11);
      ctx.fillStyle = pal.selection;
      ctx.fillText(n.id, s.x + 8, s.y - 11);
    }
  }
  ctx.restore();
}

/** The status ring of a node (Anders, on aim-fal.36). Waiting (orange): a session waits for you, or the node is an
 *  open decision. Failed (red): a session failed. Running: a session runs. Finished (purple): the issue is closed.
 *  Idle (blue, the ready colour): a session waits for a prompt; a closed issue stays purple. Finished again: a session
 *  on it finished (done). In-progress nodes without a session: none. In that order of precedence. `moving`: running
 *  always turns; waiting and failed pulse until the node's card has been opened (`quiet`, per session and what it asks
 *  or reports, and per decision); finished and idle never move. */
export type Ring = { state: "running" | "waiting" | "failed" | "idle" | "finished"; moving: boolean };
export function nodeRing(m: ModelNode, list: Session[] | undefined, quiet?: (key: string) => boolean): Ring | undefined {
  const loud = (s: Session) => !quiet?.(quietKey(s));
  const waiting = list?.filter((s) => s.state === "waiting") ?? [];
  const decision = m.openDecision && m.node.status !== "closed";
  if (waiting.length || decision) {
    return { state: "waiting", moving: waiting.some(loud) || (decision && !quiet?.(decisionKey(m.node.id))) };
  }
  const failed = list?.filter((s) => s.state === "failed") ?? [];
  if (failed.length) return { state: "failed", moving: failed.some(loud) };
  if (list?.some((s) => s.state === "running")) return { state: "running", moving: true };
  if (m.node.status === "closed") return { state: "finished", moving: false };
  if (list?.some((s) => s.state === "idle")) return { state: "idle", moving: false };
  if (list?.some((s) => s.state === "done")) return { state: "finished", moving: false };
  return undefined;
}

/** The colour of a ring state. */
export function ringColor(pal: Palette, state: Ring["state"]): string {
  if (state === "idle") return pal.ready;
  if (state === "finished") return pal.finished;
  return pal.session[state] ?? pal.finished;
}

/** What makes a waiting or failed session's ring quiet once seen: the session and what it asks or reports, so a new
 *  question or a new failure pulses again. */
export function quietKey(s: Session): string {
  return `${s.state}\n${s.id}\n${s.state === "waiting" ? JSON.stringify(s.questions ?? []) : s.error ?? ""}`;
}
export function decisionKey(id: string): string {
  return `decision\n${id}`;
}

/** The nodes that may have a moving ring: those with sessions, and open decisions. */
const decisionIds = new WeakMap<object, string[]>();
function ringCandidates(model: { nodes: Map<string, ModelNode> }, st: RenderState): Iterable<string> {
  let d = decisionIds.get(model);
  if (!d) decisionIds.set(model, (d = [...model.nodes.values()].filter((m) => m.openDecision).map((m) => m.node.id)));
  return new Set([...st.sessions.keys(), ...d]);
}

/** How far a still or pulsing ring sits outside a diamond: 5 px on a full-size one, closer on small ones. */
function ringGrow(r: number): number {
  return r >= 6 ? 5 : Math.max(1.5, Math.min(5, r * 0.6 + 1));
}

/** The status ring (aim-fal.36). Running: dashes running along the outline. Waiting: a solid ring all round that
 *  pulses slowly and strongly (Anders: stronger than b99db6b had it). Failed: a solid ring that pulses faster. Both
 *  stand still once quiet. */
function drawActivity(ctx: CanvasRenderingContext2D, c: Point, r: number, box: Box | undefined, ring: Ring, pal: Palette, now: number): void {
  const { state } = ring;
  ctx.save();
  ctx.strokeStyle = ringColor(pal, state);
  if (state === "running") {
    ctx.lineWidth = 2;
    ctx.globalAlpha *= 0.85;
    ctx.setLineDash(box ? [10, 8] : [5, 4]);
    ctx.lineDashOffset = -(now / 40);
    outlinePath(ctx, c, r, box, box ? BOX_RING : ringGrow(r));
    ctx.stroke();
    ctx.restore();
    return;
  }
  // 0 to 1 and back: waiting slowly, failed faster.
  const waiting = state === "waiting";
  const b = 0.5 - 0.5 * Math.cos((now / (waiting ? 1800 : 1100)) * Math.PI * 2);
  const [w0, w1, a0] = waiting ? [2, 3.8, 0.4] : [2, 3.6, 0.55];
  ctx.lineWidth = w0 + (w1 - w0) * b;
  ctx.globalAlpha *= a0 + (1 - a0) * b;
  ctx.lineJoin = "round";
  outlinePath(ctx, c, r, box, box ? BOX_RING : ringGrow(r));
  ctx.stroke();
  ctx.restore();
}

/** One period of drawActivity for `ring` and how many frames it gets at rest, 25 to 40 ms each: the dashes of
 *  a running ring move one pattern length (18 px on a box, 9 on a diamond) in 720 or 360 ms; a waiting ring pulses
 *  in 1800 ms, a failed one in 1100. */
function activityMotion(ring: Ring, box: Box | undefined, look: string): Motion {
  if (ring.state === "running") return box ? { period: 720, frames: 24, look } : { period: 360, frames: 12, look };
  return ring.state === "waiting" ? { period: 1800, frames: 45, look } : { period: 1100, frames: 44, look };
}

/** The area drawActivity paints for a ring round (c, r, box), at its widest: the outline grown as the ring is, plus
 *  half its widest line and a pixel or two for joins and anti-aliasing. */
function activityBounds(c: Point, r: number, box: Box | undefined): Rect {
  let hw: number, hh: number;
  if (box) {
    hw = box.hw + BOX_RING;
    hh = box.hh + BOX_RING;
  } else hw = hh = r * 1.25 + ringGrow(r) * Math.SQRT2;
  // Widest line 3.8; a mitred corner of a diamond reaches its half width times sqrt 2 out.
  const pad = 3.8 * Math.SQRT2 + 2;
  return { x0: c.x - hw - pad, y0: c.y - hh - pad, x1: c.x + hw + pad, y1: c.y + hh + pad };
}

/** A band on the canvas edge towards a node with a moving ring out of view: where on the perimeter, how far along
 *  the edge either way it reaches, and the ring state. */
interface EdgePulse {
  id: string;
  u: number;
  half: number;
  state: Ring["state"];
}

function edgePulses(scene: Scene, cam: Camera, st: RenderState): EdgePulse[] {
  const model = scene.model;
  if (!model) return [];
  const { width: w, height: h } = cam;
  const out: EdgePulse[] = [];
  for (const id of ringCandidates(model, st)) {
    const m = model.nodes.get(id);
    const ring = m && nodeRing(m, st.sessions.get(id), st.quiet);
    const p = scene.pos.get(id);
    // Every moving ring out of view pulses in the band, in its colour (Anders, on aim-fal.36); a still one is no news.
    if (!m || m.dim || m.foldedInto || !ring?.moving || !p) continue;
    // A root drawn as its base: the band points at the title on its top edge, where its sessions show.
    const base = scene.baseIds.has(id);
    const top = base ? baseTop(scene, id) : undefined;
    if (base && !top) continue;
    const s = cam.toScreen(top ?? p);
    const margin = base ? 8 : (screenBox(m, cam)?.hw ?? screenRadius(m, cam)) + 8;
    if (s.x >= -margin && s.x <= w + margin && s.y >= -margin && s.y <= h + margin) continue;
    out.push({ id, u: perimeterAt(w, h, s), half: ring.state !== "running" ? 120 : 90, state: ring.state });
  }
  return out;
}

/** How deep into the canvas a band on its edge takes clicks, in CSS pixels. */
export const BAND_HIT = 22;

/** The node whose edge band is under screen point (sx, sy), if any: the band whose centre lies nearest along the
 *  edge, within its reach (aim-fal.50). */
export function edgeBandAt(scene: Scene, cam: Camera, st: RenderState, sx: number, sy: number): string | undefined {
  return bandAt(cam, sx, sy, edgePulses(scene, cam, st));
}

/** How far along the canvas edge either way the band towards a frame out of view reaches. */
const FRAME_BAND_HALF = 100;

/** The frame (a placer or a highlight) whose band on the canvas edge is under screen point (sx, sy), if any (aim-fal.50): its key and the
 *  box a click flies to. */
export function frameBandAt(cam: Camera, st: RenderState, sx: number, sy: number, now: number): { key: string; box: { x0: number; y0: number; x1: number; y1: number } } | undefined {
  if (!st.attention) return undefined;
  const frames = st.attention.framesOut(cam, now);
  const key = bandAt(cam, sx, sy, frames.map((f) => ({ id: f.key, u: perimeterAt(cam.width, cam.height, f.at), half: FRAME_BAND_HALF })));
  return frames.find((f) => f.key === key);
}

/** Of `bands` on the canvas edge, the one under screen point (sx, sy): the one whose centre lies nearest along the
 *  edge, within its reach. */
function bandAt(cam: Camera, sx: number, sy: number, bands: { id: string; u: number; half: number }[]): string | undefined {
  const { width: w, height: h } = cam;
  const dTop = sy, dRight = w - sx, dBottom = h - sy, dLeft = sx;
  const d = Math.min(dTop, dRight, dBottom, dLeft);
  if (d < 0 || d > BAND_HIT || !bands.length) return undefined;
  // The point projected onto its nearest side, as a perimeter position (clockwise from the top-left corner).
  const u = d === dTop ? sx : d === dRight ? w + sy : d === dBottom ? w + h + (w - sx) : 2 * w + h + (h - sy);
  const P = 2 * (w + h);
  let best: string | undefined;
  let bestD = Infinity;
  for (const b of bands) {
    const along = Math.min(Math.abs(u - b.u), P - Math.abs(u - b.u));
    if (along <= b.half && along < bestD) {
      best = b.id;
      bestD = along;
    }
  }
  return best;
}

/** Activity out of view: the canvas edge glows towards each active node, in its animation colour. The band under
 *  the pointer stands out: brighter and deeper, still pulsing. Each band on a sprite of its own. */
function drawEdgePulses(sprites: Sprites, cam: Camera, pal: Palette, st: RenderState, pulses: EdgePulse[], now: number, dpr: number, live: boolean): void {
  const { width: w, height: h } = cam;
  for (const b of pulses) {
    // Waiting and failed need you: a stronger band than running.
    const waiting = b.state !== "running";
    const hover = b.id === st.hoveredBand;
    const across = (waiting ? 12 : 9) * (hover ? 2.2 : 1);
    const bounds = edgeBandBounds(w, h, b.u, b.half, across * 1.15);
    if (!bounds) continue;
    const color = ringColor(pal, b.state);
    // One period of the sine: 1040 ms waiting, 1800 running, about 40 ms a frame at rest.
    const motion = waiting
      ? { period: 1040, frames: 26, look: `${color} w ${hover} ${b.u.toFixed(2)} ${w} ${h}` }
      : { period: 1800, frames: 45, look: `${color} r ${hover} ${b.u.toFixed(2)} ${w} ${h}` };
    sprites.draw(`band\n${b.id}`, bounds, dpr, now, live, motion, (ctx, t) => {
      const phase = (Math.sin((t / (waiting ? 520 : 900)) * Math.PI) + 1) / 2;
      drawEdgeBand(ctx, w, h, b.u, color, {
        alpha: Math.min(1, (waiting ? 0.5 : 0.28) + (waiting ? 0.35 : 0.2) * phase + (hover ? 0.4 : 0)),
        half: b.half,
        across: across * (0.85 + 0.3 * phase),
      });
    });
  }
}

/** Where the ray from the canvas centre towards screen point `s` leaves the canvas, as a distance along its
 *  perimeter (clockwise from the top-left corner): it moves smoothly round the corners as the direction turns, and
 *  so does the band (aim-fal.17). */
function perimeterAt(w: number, h: number, s: Point): number {
  const cx = w / 2, cy = h / 2;
  const dx = s.x - cx, dy = s.y - cy;
  const tx = dx !== 0 ? (dx > 0 ? w - cx : -cx) / dx : Infinity;
  const ty = dy !== 0 ? (dy > 0 ? h - cy : -cy) / dy : Infinity;
  if (tx <= ty) {
    const y = cy + dy * tx;
    return dx > 0 ? w + y : 2 * w + h + (h - y);
  }
  const x = cx + dx * ty;
  return dy > 0 ? w + h + (w - x) : x;
}

/** The canvas sides in perimeter order, for a band `across` deep: start, length, the edge point at a distance along
 *  the side, the inward normal, and the clip trapezoid that mitres it against its neighbours at the corners. */
function bandSides(w: number, h: number, across: number) {
  const D = across * 3; // depth of the clip trapezoids
  return [
    { start: 0, len: w, at: (t: number): [number, number] => [t, 0], n: [0, 1], clip: [[0, 0], [w, 0], [w - D, D], [D, D]] },
    { start: w, len: h, at: (t: number): [number, number] => [w, t], n: [-1, 0], clip: [[w, 0], [w, h], [w - D, h - D], [w - D, D]] },
    { start: w + h, len: w, at: (t: number): [number, number] => [w - t, h], n: [0, -1], clip: [[w, h], [0, h], [D, h - D], [w - D, h - D]] },
    { start: 2 * w + h, len: h, at: (t: number): [number, number] => [0, h - t], n: [1, 0], clip: [[0, h], [0, 0], [D, D], [D, h - D]] },
  ] as const;
}

/** The area a band drawn by drawEdgeBand around `u` covers, at most `across` deep: the stretch of each side it
 *  reaches, from the edge inwards. Nothing when it reaches no side. */
function edgeBandBounds(w: number, h: number, u: number, half: number, across: number): Rect | undefined {
  const P = 2 * (w + h);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const side of bandSides(w, h, across)) {
    for (const shift of [-P, 0, P]) {
      const a = Math.max(side.start, u - half + shift);
      const b = Math.min(side.start + side.len, u + half + shift);
      if (a >= b) continue;
      for (const t of [a, b]) {
        const [ex, ey] = side.at(t - side.start);
        for (const [x, y] of [[ex, ey], [ex + side.n[0] * across, ey + side.n[1] * across]] as const) {
          x0 = Math.min(x0, x);
          y0 = Math.min(y0, y);
          x1 = Math.max(x1, x);
          y1 = Math.max(y1, y);
        }
      }
    }
  }
  if (x0 > x1) return undefined;
  // Strips are at least half a pixel wide, and anti-aliasing reaches a pixel further.
  return { x0: Math.max(0, x0 - 1), y0: Math.max(0, y0 - 1), x1: Math.min(w, x1 + 1), y1: Math.min(h, y1 + 1) };
}

/** A band clinging to the canvas edge around perimeter position `u`: brightest on the edge and at `u`, fading
 *  inwards over `across` and along the edge over `half` either way, bending round corners. Each side is drawn in
 *  short strips under a gradient that fades inwards, and clipped to its half of the corner diagonals, so two
 *  sides meet in a mitre without a bright square where they overlap. */
function drawEdgeBand(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  u: number,
  color: string,
  o: { alpha: number; half: number; across: number },
): void {
  const P = 2 * (w + h);
  const sides = bandSides(w, h, o.across);
  const STEP = 1.5;
  for (const side of sides) {
    // The band's stretch [u - half, u + half], wrapped round the perimeter, against this side.
    for (const shift of [-P, 0, P]) {
      const a = Math.max(side.start, u - o.half + shift);
      const b = Math.min(side.start + side.len, u + o.half + shift);
      if (a >= b) continue;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(side.clip[0][0], side.clip[0][1]);
      for (let k = 1; k < 4; k++) ctx.lineTo(side.clip[k]![0], side.clip[k]![1]);
      ctx.closePath();
      ctx.clip();
      const [ex, ey] = side.at(0);
      const g = ctx.createLinearGradient(ex, ey, ex + side.n[0] * o.across, ey + side.n[1] * o.across);
      g.addColorStop(0, withAlpha(color, o.alpha));
      g.addColorStop(0.35, withAlpha(color, o.alpha * 0.55));
      g.addColorStop(1, withAlpha(color, 0));
      ctx.fillStyle = g;
      for (let p = a; p < b; p += STEP) {
        const q = Math.min(b, p + STEP);
        // Soft ends: a bell along the band, full at u, nothing at u +- half.
        const d = Math.abs((p + q) / 2 - (u + shift)) / o.half;
        const bell = Math.cos((Math.min(1, d) * Math.PI) / 2) ** 2;
        if (bell <= 0.01) continue;
        ctx.globalAlpha = bell;
        const [x0, y0] = side.at(p - side.start);
        const [x1, y1] = side.at(q - side.start);
        // The strip from the edge inwards; at a corner it reaches into the corner square, which the clip mitres.
        const left = Math.min(x0, x1, x0 + side.n[0] * o.across);
        const right = Math.max(x0, x1, x0 + side.n[0] * o.across);
        const top = Math.min(y0, y1, y0 + side.n[1] * o.across);
        const bottom = Math.max(y0, y1, y0 + side.n[1] * o.across);
        ctx.fillRect(left, top, Math.max(right - left, 0.5), Math.max(bottom - top, 0.5));
      }
      ctx.restore();
    }
  }
  ctx.globalAlpha = 1;
}

function withAlpha(hex: string, a: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a.toFixed(3)})`;
}

/** A node's fill and border by state; every grey state has its own look and a border that stands out from the
 *  background. */
interface NodeLook {
  fill?: string;
  stroke?: string;
  width: number;
  dash?: number[];
  alpha: number;
}

function nodeLook(m: ModelNode, pal: Palette, decision: boolean): NodeLook {
  let fill: string | undefined, stroke: string | undefined, width = 1.5, dash: number[] | undefined, alpha = 1;
  if (decision) {
    if (m.openDecision) [fill, stroke] = [pal.me, pal.bg];
    else if (m.node.status !== "closed") [fill, stroke] = [pal.bg, pal.waitingStroke]; // open: hollow
    else [fill, stroke] = [pal.doneFill, pal.doneStroke];
  } else {
    switch (m.visual) {
      case "done":
        [fill, stroke, width] = [pal.doneFill, pal.doneStroke, 1.25];
        break;
      case "active":
        // A box holds its title: a tint of the colour with a border in it, so the text reads. The breathing halo of
        // aim-fal.12 is on the overlay.
        [fill, stroke] = [tint(pal.active, pal.bg, 0.28), pal.active];
        break;
      case "ready":
        [fill, stroke] = [tint(pal.ready, pal.bg, 0.22), pal.ready];
        break;
      case "waiting":
        [fill, stroke] = [pal.bg, pal.waitingStroke];
        break;
      case "deferred":
        [fill, stroke, width, dash, alpha] = [pal.bg, pal.deferredStroke, 1.25, [2.5, 2.5], 0.85];
        break;
    }
  }
  return { fill, stroke, width, dash, alpha };
}

function drawNode(ctx: CanvasRenderingContext2D, m: ModelNode, c: Point, r: number, pal: Palette, box?: Box): void {
  const decision = !box;
  const shape = (rad: number) => {
    ctx.beginPath();
    if (box) {
      boxPath(ctx, c.x, c.y, box, rad - r);
    } else {
      const d = rad * 1.25;
      ctx.moveTo(c.x, c.y - d);
      ctx.lineTo(c.x + d, c.y);
      ctx.lineTo(c.x, c.y + d);
      ctx.lineTo(c.x - d, c.y);
      ctx.closePath();
    }
  };
  // A ring in the background colour first, so nodes that touch or overlap stay apart (aim-fal.19).
  shape(r);
  ctx.strokeStyle = pal.bg;
  ctx.lineWidth = 4;
  ctx.lineJoin = "round";
  ctx.stroke();
  // Then the fill and a border, both by state.
  const { fill, stroke, width, dash, alpha } = nodeLook(m, pal, decision);
  ctx.save();
  ctx.globalAlpha *= alpha;
  shape(r);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    if (dash) ctx.setLineDash(dash);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.restore();
}

/** A collapsed idea's node (aim-fal.55; Anders, 2026-11-30: "When collapsed, we already have the perfect icon and
 *  color to represent that base"): a rounded box filled in the base colour and bordered like its base, the project
 *  icon on its left and the root's title beside it, as a box holds its title. Without a colour the neutral base fill, without an icon a dot in
 *  the border colour. */
const COLLAPSED_FILL_LIGHT = 0.3;
const COLLAPSED_FILL_DARK = 0.32;
function drawCollapsed(ctx: CanvasRenderingContext2D, scene: Scene, m: ModelNode, c: Point, box: Box, pal: Palette, st: RenderState): void {
  const color = scene.baseColors.get(m.node.id);
  const dark = pal === palettes.dark;
  const corner = Math.min(box.hh, Math.max(4, box.hh * 0.6));
  ctx.beginPath();
  boxPath(ctx, c.x, c.y, box, 0, corner);
  ctx.strokeStyle = pal.bg;
  ctx.lineWidth = 4;
  ctx.lineJoin = "round";
  ctx.stroke();
  ctx.fillStyle = color ? tint(color, pal.bg, dark ? COLLAPSED_FILL_DARK : COLLAPSED_FILL_LIGHT) : pal.bg;
  ctx.fill();
  if (!color) {
    ctx.fillStyle = pal.baseFill;
    ctx.fill();
  }
  // Bordered like its base: in the accent colour where the icon came with one.
  ctx.strokeStyle = (color && scene.baseAccents.get(m.node.id)) || color || pal.baseStroke;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  const icon = scene.icons.get(m.node.id);
  const s = box.icon ?? 0;
  // The icon in the left of the box, as far in from the top, bottom and left as the box allows.
  const pad = Math.min((box.hh * 2 - s) / 2, s * 0.2);
  const ix = c.x - box.hw + pad, iy = c.y - s / 2;
  if (icon && s >= 3) ctx.drawImage(icon, ix, iy, s, s);
  else if (s >= 2) {
    ctx.fillStyle = color ?? pal.baseStroke;
    ctx.beginPath();
    ctx.arc(ix + s / 2, c.y, s / 4, 0, Math.PI * 2);
    ctx.fill();
  }
  if (!box.lines || (m.dim && st.selected !== m.node.id)) return;
  const px = box.fontPx!;
  const lh = lineHeight(px);
  const muted = !isFocused(st, m.node.id) && m.visual === "done";
  ctx.save();
  if (m.faded && !isFocused(st, m.node.id)) ctx.globalAlpha *= 0.6;
  const font = boxFont(px, !m.faded);
  const x = ix + s + pad;
  const y0 = c.y - ((box.lines.length - 1) * lh) / 2;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = muted ? pal.textMuted : pal.text;
  box.lines.forEach((t, i) => {
    const w = textWidth(ctx, font, t);
    ctx.font = box.maxW && w > box.maxW ? boxFont((px * box.maxW) / w, !m.faded) : font;
    ctx.fillText(t, x, y0 + i * lh);
  });
  ctx.restore();
}

/** `hex` mixed into `bg` at `a`, as an opaque colour. */
function tint(hex: string, bg: string, a: number): string {
  const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [c, b] = [p(hex), p(bg)];
  return `rgb(${c.map((v, i) => Math.round(v * a + b[i]! * (1 - a))).join(",")})`;
}

/** The wrapped title inside a box (aim-fal.25), in the colours of a label: muted for done and deferred unless
 *  hovered or selected (aim-fal.39); faded nodes fainter. */
function drawBoxTitle(ctx: CanvasRenderingContext2D, m: ModelNode, c: Point, box: Box, pal: Palette, st: RenderState): void {
  const lines = box.lines!;
  const px = box.fontPx!;
  const lh = lineHeight(px);
  const muted = !isFocused(st, m.node.id) && (m.visual === "done" || m.visual === "deferred");
  ctx.save();
  if (m.faded && !isFocused(st, m.node.id)) ctx.globalAlpha *= 0.6;
  const y0 = c.y - ((lines.length - 1) * lh) / 2;
  const font = boxFont(px, boxIsBig(m));
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = muted ? pal.textMuted : pal.text;
  // The lines come from the shared width table (boxes.ts); where the browser's font runs wider, a line is set a little
  // smaller to stay inside the box. A title too small to read is only squeezed to the box by fillText, with no measuring:
  // zoomed out many boxes hold one, and every zoom step would measure them all at a new size.
  if (box.small) {
    ctx.font = font;
    lines.forEach((t, i) => ctx.fillText(t, c.x, y0 + i * lh, box.maxW));
  } else lines.forEach((t, i) => {
    const w = textWidth(ctx, font, t);
    ctx.font = box.maxW && w > box.maxW ? boxFont((px * box.maxW) / w, boxIsBig(m)) : font;
    ctx.fillText(t, c.x, y0 + i * lh);
  });
  ctx.restore();
}

/** The order labels claim room in, and their style; the selected and hovered node go first whatever this says. */
/** A sun (a root with children) gets the larger label. */
export function hasBigLabel(m: ModelNode): boolean {
  return !m.faded && !m.collapsed && !m.parent && !m.satelliteOf && m.children.length > 0;
}

function labelPriority(m: ModelNode, st: RenderState): number {
  if (m.faded) return 9;
  // A collapsed idea is done work (aim-fal.55): labelled as a done node is, so finished ideas stay quiet zoomed out.
  if (m.collapsed) return 7;
  if (hasBigLabel(m)) return 1;
  if (st.sessions.has(m.node.id) || m.openDecision) return 2;
  switch (m.visual) {
    case "active": return 3;
    case "ready": return 4;
    case "waiting": return 5;
    case "deferred": return 6;
    default: return m.satelliteOf ? 8 : 7;
  }
}

/** Rank among the labels that stay zoomed out (a waiting or running session, an open decision), or undefined. */
function activeNow(m: ModelNode, st: RenderState): number | undefined {
  return activeRank(m.openDecision, m.node.status, (st.sessions.get(m.node.id) ?? []).map((s) => s.state));
}

// Text widths by font and text: measureText is the costliest call per label.
const widths = new Map<string, number>();
function textWidth(ctx: CanvasRenderingContext2D, font: string, text: string): number {
  const k = `${font}|${text}`;
  let w = widths.get(k);
  if (w === undefined) {
    if (widths.size > 20000) widths.clear();
    ctx.font = font;
    w = ctx.measureText(text).width;
    widths.set(k, w);
  }
  return w;
}

// Draw errors already logged, by what failed and the node: each is logged once, not every frame.
const drawErrors = new Set<string>();

/** Runs one node's part of a frame; an exception skips that node only and is logged once (one bad node blanked every
 *  label and title after it). The canvas state comes back as it was before. */
function guarded(ctx: CanvasRenderingContext2D, what: string, id: string, draw: () => void): void {
  ctx.save();
  try {
    draw();
  } catch (err) {
    const key = `${what}|${id}`;
    if (!drawErrors.has(key)) {
      drawErrors.add(key);
      console.error(`beads-graph: drawing the ${what} of ${id} failed; skipped`, err);
    }
  } finally {
    ctx.restore();
  }
}

function drawLabels(ctx: CanvasRenderingContext2D, scene: Scene, cam: Camera, pal: Palette, st: RenderState, scr: Map<string, Point>): void {
  const model = scene.model!;
  const candidates: { m: ModelNode; pri: number; rank: number; focus: boolean; c: Point }[] = [];
  const lowZoom = !boxTextShows(cam.k);
  for (const id of scene.drawOrder()) {
    if (scene.baseIds.has(id)) continue;
    const m = model.nodes.get(id)!;
    if (m.foldedInto) continue;
    // Out of scope: no label, unless it is the selected node
    if (m.dim && m.node.id !== st.selected) continue;
    const c = scr.get(id)!;
    if (c.x < -200 || c.y < -50 || c.x > cam.width + 200 || c.y > cam.height + 50) continue;
    // A box with its title inside needs no label but its ID when focused; an empty one, or one whose title is too small
    // to read, may get its label below.
    const ib = screenBox(m, cam);
    if (ib?.lines && !ib.small && !isFocused(st, id)) continue;
    const pri = labelPriority(m, st);
    const r = nodeRadius(m) * cam.k;
    // Level of detail: the closer you zoom, the more labels show.
    const focus = isFocused(st, id);
    // Zoomed out past the small-text step, only what is active right now is labelled: a running or waiting session or an
    // open decision (Anders on aim-fal.25, 2026-11-30: "And why do these node texts suddenly pop up", then "b").
    // Collapsed ideas keep their labels as before.
    const rank = lowZoom && !m.collapsed ? activeNow(m, st) : undefined;
    const show = focus || (lowZoom && !m.collapsed
      ? rank !== undefined
      : (pri === 1 && cam.k > 0.12) || (pri <= 4 && r >= 4) || r >= 6.5 || (m.satelliteOf && r >= 3.5));
    if (show) candidates.push({ m, pri, rank: rank ?? 100, focus, c });
  }
  candidates.sort((a, b) => Number(b.focus) - Number(a.focus) || a.rank - b.rank || a.pri - b.pri);
  // Placed label boxes on a grid of 64 px cells, so a collision test looks at neighbours only.
  const CELL = 64;
  const grid = new Map<number, [number, number, number, number][]>();
  const cells = (b: [number, number, number, number], f: (k: number) => boolean | void): boolean => {
    for (let cx = Math.floor(b[0] / CELL); cx <= Math.floor(b[2] / CELL); cx++)
      for (let cy = Math.floor(b[1] / CELL); cy <= Math.floor(b[3] / CELL); cy++) if (f((cx + 1000) * 4096 + cy + 1000)) return true;
    return false;
  };
  ctx.textBaseline = "top";
  ctx.lineWidth = 3;
  ctx.lineJoin = "round";
  ctx.strokeStyle = pal.bg;
  for (const cand of candidates) guarded(ctx, "label", cand.m.node.id, () => drawLabel(cand));

  function drawLabel({ m, pri, focus, c }: (typeof candidates)[number]): void {
    const nb = screenBox(m, cam);
    // A box with its title inside shows only its ID below; an empty one its label below its true-size box.
    const r = nb ? nb.hh : screenRadius(m, cam);
    const big = pri === 1;
    const font = `${big ? "600 13px" : m.satelliteOf ? "10.5px" : "11.5px"} system-ui, sans-serif`;
    const max = big ? 40 : 32;
    const text = nb?.lines && !nb.small ? "" : m.node.title.length > max ? m.node.title.slice(0, max - 1).trimEnd() + "…" : m.node.title;
    const w = text ? textWidth(ctx, font, text) : 0;
    // The selected or hovered node gets its ID to the right, as in the session tabs; the title stays put (aim-fal.35).
    const suffix = focus ? (text ? ` (${m.node.id})` : m.node.id) : "";
    const sw = suffix ? textWidth(ctx, font, suffix) : 0;
    const row = labelRow(r, big);
    const left = text ? c.x - w / 2 : c.x - sw / 2;
    const box: [number, number, number, number] = [left - 2, c.y + row.top, left + w + sw + 2, c.y + row.bottom];
    const hit = (k: number) => grid.get(k)?.some((q) => box[0] < q[2] && box[2] > q[0] && box[1] < q[3] && box[3] > q[1]);
    if (!focus && cells(box, hit)) return;
    cells(box, (k) => {
      const l = grid.get(k);
      if (l) l.push(box);
      else grid.set(k, [box]);
    });
    ctx.font = font;
    // Done and deferred titles are muted, faded ones fainter; a hovered or selected node's title reads like an active node's
    // (aim-fal.39; hover only for now, selection waits on Anders).
    const muted = !isFocused(st, m.node.id) && (m.visual === "done" || m.visual === "deferred");
    ctx.globalAlpha = (scene.alpha.get(m.node.id) ?? 1) * (muted ? 0.7 : 1) * (m.faded && !focus ? 0.45 : 1);
    ctx.textAlign = "center";
    if (text) {
      ctx.strokeText(text, c.x, box[1]);
      ctx.fillStyle = muted ? pal.textMuted : pal.text;
      ctx.fillText(text, c.x, box[1]);
    }
    if (suffix) {
      // Beside the title; alone, centred below its box.
      const sx = text ? c.x + w / 2 : c.x - sw / 2;
      ctx.textAlign = "left";
      ctx.strokeText(suffix, sx, box[1]);
      ctx.fillStyle = pal.textMuted;
      ctx.fillText(suffix, sx, box[1]);
    }
  }
  ctx.globalAlpha = 1;
}

/** The selected or hovered node: the one whose related edges show (aim-fal.22). */
function isFocused(st: { selected?: string; hovered?: string }, id: string): boolean {
  return st.selected === id || st.hovered === id;
}

// Edge ends (aim-fal.51): at the selected node, a knob on each of its edges where the edge meets it; a
// click on one flies to the node at the other end of that edge.

/** Knob radius at rest and under the pointer, how far it takes clicks, and how far out along the edge its centre
 *  sits from the node outline, in CSS pixels. */
export const KNOB_R = 3.5;
export const KNOB_HOVER_R = 6;
export const KNOB_HIT = 9;
export const KNOB_OUT = 14;
/** Below this half height on screen (a box) or radius (a diamond) a node shows no knobs: zoomed out they crowd. */
const KNOB_MIN_SIZE = 6;

export interface EdgeEnd {
  /** The node the knob sits at, and the node at the other end of the edge. */
  node: string;
  far: string;
  /** The knob centre on screen. */
  at: Point;
  /** Outwards along the edge from the node, a unit vector. */
  ux: number;
  uy: number;
}

/** The nodes that show knobs: the selected one only, so they stay put while the pointer moves to them (Anders, on
 *  aim-fal.51: "You have to select the node first!"). */
function knobNodes(st: RenderState): string[] {
  return st.selected ? [st.selected] : [];
}

/** The ends of the edges drawn at node `id`, one per node at the other end, for the knobs. */
export function edgeEnds(scene: Scene, cam: Camera, id: string): EdgeEnd[] {
  const model = scene.model;
  const m = model?.nodes.get(id);
  const p = scene.pos.get(id);
  if (!model || !m || !p || m.faded || m.foldedInto || scene.baseIds.has(id)) return [];
  const box = screenBox(m, cam);
  const r = screenRadius(m, cam);
  if ((box ? box.hh : r) < KNOB_MIN_SIZE) return [];
  // Edges as drawn: parent links (none for satellites or faded nodes) and the graph edges; the related ones show at a
  // focused node, which is where knobs are. Each as [far node, route key, whether the route runs from this node].
  const list: [string, string, boolean, boolean?, boolean?][] = [];
  if (m.parent && !m.satelliteOf && !scene.baseIds.has(m.parent)) list.push([m.parent, routeKey(id, m.parent), true]);
  for (const c of m.children) {
    const cm = model.nodes.get(c);
    if (cm && !cm.satelliteOf && !cm.faded && !cm.foldedInto) list.push([c, routeKey(c, id), false]);
  }
  for (const edge of model.edges) {
    if (edge.type === "parent-child") continue;
    const e = foldEdge(model, edge);
    if (!e) continue;
    // A related edge drawn as an arch (aim-fal.76) leaves along the arch, not along a route.
    const arch = archOn && e.type !== "blocks";
    // A lifted blocks edge (aim-fal.85) leaves along its curve.
    const lift = liftOn && e.type === "blocks";
    if (e.from === id && !onOwnBase(scene, e.to, m)) list.push([e.to, routeKey(e.from, e.to), true, arch, lift]);
    else if (e.to === id && !onOwnBase(scene, e.from, m)) list.push([e.from, routeKey(e.from, e.to), false, arch, lift]);
  }
  const c = cam.toScreen(p);
  const out: EdgeEnd[] = [];
  const seen = new Set<string>();
  const frame = archFrame(cam);
  for (const [far, key, fromHere, arch, lift] of list) {
    const fp = scene.pos.get(far);
    if (seen.has(far) || far === id || !fp || !model.nodes.has(far)) continue;
    seen.add(far);
    const via = arch ? undefined : scene.routes.get(key)?.map((q) => cam.toScreen(q));
    const fs = cam.toScreen(fp);
    let next = via?.length ? (fromHere ? via[0]! : via[via.length - 1]!) : arch ? archAt(c, fs, archDepth(c, fs, frame), 0.08, frame) : fs;
    if (lift) {
      // A short way along the lifted curve, within its first leg: the knob sits on the chord to there.
      const pts = [c, ...(via ? (fromHere ? via : [...via].reverse()) : []), fs];
      // Along the curve the edge draws as (aim-fal.82.1): its bends run from the far end when the route runs from here.
      const bd = via?.length ? (fromHere ? bendsFor(scene, id, far) : bendsFor(scene, far, id)) : undefined;
      const line = spline(pts, bd && fromHere ? reversed(bd) : bd);
      let total = 0;
      for (let i = 1; i < line.length; i++) total += Math.hypot(line[i]!.x - line[i - 1]!.x, line[i]!.y - line[i - 1]!.y);
      const leg = Math.hypot(line[1]!.x - c.x, line[1]!.y - c.y);
      // Far enough out to clear the outline of a large box and the knob past it, never past the first leg or the top.
      next = risePointAt(line, Math.min(leg, total / 2, Math.max(0.08 * total, 120)), frame);
    }
    // Where the edge meets the outline: a box side for a routed edge coming in square, else cut along its first leg.
    let start = c;
    if (via?.length) start = attach(c, box, next).at;
    const dx = next.x - start.x, dy = next.y - start.y;
    const len = Math.hypot(dx, dy);
    if (len < 1) continue;
    const ux = dx / len, uy = dy / len;
    const rim = start !== c ? 0 : box ? rimAlong(box, ux, uy) : (r * 1.25) / (Math.abs(ux) + Math.abs(uy));
    // Out along the first leg, past an arrow head; never past the leg's end.
    const d = Math.min(rim + KNOB_OUT, len - 2);
    if (d < rim + KNOB_R) continue;
    out.push({ node: id, far, at: { x: start.x + ux * d, y: start.y + uy * d }, ux, uy });
  }
  return out;
}

/** The edge end whose knob is under screen point (sx, sy), if any: the nearest within KNOB_HIT. */
export function edgeEndAt(scene: Scene, cam: Camera, st: RenderState, sx: number, sy: number): EdgeEnd | undefined {
  let best: EdgeEnd | undefined;
  let bestD = KNOB_HIT;
  for (const id of knobNodes(st)) {
    for (const e of edgeEnds(scene, cam, id)) {
      const d = Math.hypot(e.at.x - sx, e.at.y - sy);
      if (d <= bestD) {
        best = e;
        bestD = d;
      }
    }
  }
  return best;
}

/** The knobs: small dots in the edge colour with a rim of the background. The one under the pointer grows, takes the
 *  selection colour, and names the node it leads to beside it. */
function drawEdgeEnds(ctx: CanvasRenderingContext2D, scene: Scene, cam: Camera, pal: Palette, st: RenderState): void {
  const hov = st.hoveredEnd;
  let label: EdgeEnd | undefined;
  ctx.save();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = pal.bg;
  for (const id of knobNodes(st)) {
    for (const e of edgeEnds(scene, cam, id)) {
      const hot = hov?.node === e.node && hov.far === e.far;
      if (hot) label = e;
      ctx.fillStyle = hot ? pal.selection : pal.edgeBlocks;
      ctx.globalAlpha = hot ? 1 : 0.85;
      ctx.beginPath();
      ctx.arc(e.at.x, e.at.y, hot ? KNOB_HOVER_R : KNOB_R, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
  const far = label && scene.model?.nodes.get(label.far);
  if (label && far) {
    // The far node's title, cut short, beside the knob on the side away from the node.
    const t = far.node.title.length > 48 ? far.node.title.slice(0, 47) + "\u2026" : far.node.title;
    const text = `\u2192 ${t}`;
    ctx.font = "500 11px system-ui, sans-serif";
    const w = ctx.measureText(text).width;
    const h = 18;
    const gap = KNOB_HOVER_R + 6;
    let x = label.at.x + label.ux * gap + (label.ux < -0.3 ? -w - 12 : Math.abs(label.ux) <= 0.3 ? -(w + 12) / 2 : 0);
    let y = label.at.y + label.uy * gap + (label.uy < -0.3 ? -h : Math.abs(label.uy) <= 0.3 ? -h / 2 : 0);
    x = Math.max(4, Math.min(cam.width - w - 16, x));
    y = Math.max(4, Math.min(cam.height - h - 4, y));
    ctx.fillStyle = pal.selection;
    ctx.beginPath();
    ctx.roundRect(x, y, w + 12, h, 4);
    ctx.fill();
    ctx.fillStyle = pal.bg;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(text, x + 6, y + h / 2 + 0.5);
  }
  ctx.restore();
}
