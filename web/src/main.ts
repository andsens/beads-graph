import { fetchCamera, fetchGraphText, fetchLayout, fetchWorkspace, type LayoutChange, type LayoutEvent, patchLayout, putCamera, watchEvents } from "./api";
import type { Graph, StoredPosition } from "./types";
import { Camera } from "./camera";
import { Host } from "./host";
import { Minimap } from "./minimap";
import { buildModel } from "./model";
import { Panel } from "./panel";
import { readParams, writeParams, type ViewParams } from "./params";
import { hitTest, render, renderOverlay, type RenderState } from "./render";
import { Scene } from "./scene";
import { askNote, fetchNotes, postNote, type Note } from "./dev";
import { applyView, ideaView } from "./scope";
import { palettes } from "./theme";
import type { Session, ThemeMode } from "./types";

const params = readParams(location.search);
const canvas = document.getElementById("graph") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const overlay = document.getElementById("overlay") as HTMLCanvasElement;
const octx = overlay.getContext("2d")!;
const cam = new Camera();
const scene = new Scene();
const state: RenderState = { sessions: new Map() };
let sessions: Session[] = [];
let dirty = true;
let frameRequested = false;

/** Something changed: draw once on the next frame. The loop runs on only while something moves or is active. */
function invalidate(): void {
  dirty = true;
  schedule();
}

function schedule(): void {
  if (frameRequested) return;
  frameRequested = true;
  requestAnimationFrame(frame);
}

// Theme: the host's message wins, then the URL, then the browser.
const media = window.matchMedia("(prefers-color-scheme: dark)");
let hostTheme: ThemeMode | undefined;
const theme = (): ThemeMode => hostTheme ?? params.theme ?? (media.matches ? "dark" : "light");
const applyTheme = () => {
  document.documentElement.dataset.theme = theme();
  invalidate();
};
media.addEventListener("change", applyTheme);
applyTheme();

const host = new Host({
  hello() {
    document.getElementById("reorder")!.hidden = !host.can("reorder");
    status();
    refreshPanel();
  },
  sessions(list) {
    // The bridge pushes the list on every agent update; one that changes nothing drawn changes nothing here
    // but the data (updatedAt), so the panel isn't rebuilt and nothing redraws.
    const shown = visibleSessions(list);
    sessions = list;
    if (shown === lastShown) return;
    lastShown = shown;
    state.sessions = new Map();
    for (const s of list) {
      const l = state.sessions.get(s.nodeId) ?? [];
      l.push(s);
      state.sessions.set(s.nodeId, l);
    }
    refreshPanel();
    invalidate();
  },
  focus(nodeId) {
    if (isHidden(nodeId)) return setView({ scope: "everything", focus: nodeId });
    focusOn(nodeId);
    params.focus = nodeId;
    writeParams(params);
  },
  theme(mode) {
    hostTheme = mode;
    applyTheme();
  },
});

const panel = new Panel(document.getElementById("panel")!, host, {
  select(id) {
    if (isHidden(id)) return setView({ scope: "everything", focus: id });
    select(id);
    centreOn(id);
  },
  close() {
    select(undefined);
  },
  system(id) {
    setView({ scope: "idea", id });
  },
  isSun(id) {
    return params.scope === "idea" && params.id === id;
  },
});

const minimap = new Minimap(document.getElementById("minimap") as HTMLCanvasElement, cam, () => invalidate());

/** In the graph but outside the current scope. */
function isHidden(id: string): boolean {
  return scene.model?.nodes.get(id)?.hidden ?? false;
}

function select(id: string | undefined): void {
  // The second click of a double click lands here too: selecting what is selected changes nothing.
  if (id === state.selected) return;
  state.selected = id;
  writeSelection(id);
  // The URL is the deep link: it follows the node you look at, and keeps it when you close the panel.
  if (id) {
    params.focus = id;
    writeParams(params);
  }
  refreshPanel();
  invalidate();
}

function refreshPanel(): void {
  if (!state.selected || !scene.model) return panel.hide();
  panel.show(scene.model, state.selected, sessions.filter((s) => s.nodeId === state.selected), params.me);
}

function centreOn(id: string): void {
  const p = scene.target(id);
  cam.moveTo(p.x, p.y, Math.max(cam.k, 0.8));
}

/** Centre on a node and frame it with its subtree and decisions. */
function focusOn(id: string, instant = false): void {
  const m = scene.model?.nodes.get(id);
  if (!m) return;
  const ids: string[] = [];
  const visit = (n: string) => {
    ids.push(n);
    const mn = scene.model!.nodes.get(n)!;
    mn.children.forEach(visit);
    mn.satellites.forEach(visit);
  };
  visit(id);
  const b = scene.targetBounds(ids)!;
  const p = scene.target(id);
  // Centre on the node itself, wide enough to take in its subtree.
  const hw = Math.max(p.x - b[0], b[2] - p.x, 120);
  const hh = Math.max(p.y - b[1], b[3] - p.y, 120);
  cam.frame(p.x - hw, p.y - hh, p.x + hw, p.y + hh, instant, 1.5);
  state.pulse = { id, start: performance.now() + (instant ? 0 : 400) };
  invalidate();
}

function fitAll(instant = false): void {
  const b = scene.targetBounds();
  if (b) cam.frame(b[0], b[1], b[2], b[3], instant);
  invalidate();
}

// --- Loading ---------------------------------------------------------------------------------------------

// What the core holds, as far as this view knows: what it loaded, what it sent, and what came in as layout events.
// The view sends only the difference (aim-fal.21), so positions agents place through the core survive an open tab.
let known = new Map<string, string>();
let putTimer: number | undefined;
const posKey = (p: StoredPosition) => `${p.x},${p.y},${p.pinned ? 1 : 0},${p.auto ? 1 : 0}`;

/** Sends what changed since the core last heard from or told this view. */
async function sendLayout(): Promise<void> {
  if (!scene.model) return;
  const snap = scene.snapshot();
  const change: LayoutChange = {};
  let any = false;
  for (const [id, p] of Object.entries(snap.positions)) {
    if (known.get(id) === posKey(p)) continue;
    change[id] = p;
    any = true;
  }
  if (!any) return;
  for (const [id, p] of Object.entries(change)) known.set(id, posKey(p!));
  if (!(await patchLayout(change))) for (const id of Object.keys(change)) known.delete(id);
}

// One global layout (aim-y1f0): every scope lays out and stores the whole graph, so all of them share the positions.
scene.onSettled = () => {
  window.clearTimeout(putTimer);
  putTimer = window.setTimeout(() => void sendLayout(), 400);
};

/** An `event: layout`: apply the change and remember it as the core's, so it isn't sent back. */
async function applyLayout(e: LayoutEvent | undefined): Promise<void> {
  if (!e) {
    // Missed changes: take the layout whole.
    const layout = await fetchLayout();
    e = { replace: true, positions: layout.positions };
  }
  if (e.replace) known = new Map();
  for (const [id, p] of Object.entries(e.positions)) {
    if (p) known.set(id, posKey(p));
    else known.delete(id);
  }
  if (scene.applyStored(e.positions, e.replace)) invalidate();
}

let initial = true;
let lastGraphKey = "";

// Graph events come in bursts (an importer writes once a second, br writes several rows per change): reload once
// the burst has been quiet for a moment, but at least every RELOAD_MAX_WAIT while it goes on, never two at once.
const RELOAD_QUIET = 400;
const RELOAD_MAX_WAIT = 2000;
let reloadTimer: number | undefined;
let burstStart = 0;
let reloading = false;
let reloadAgain = false;

function scheduleReload(): void {
  const now = performance.now();
  if (reloadTimer === undefined) burstStart = now;
  window.clearTimeout(reloadTimer);
  const wait = Math.max(0, Math.min(RELOAD_QUIET, burstStart + RELOAD_MAX_WAIT - now));
  reloadTimer = window.setTimeout(() => void runReload(), wait);
}

async function runReload(): Promise<void> {
  reloadTimer = undefined;
  if (reloading) {
    reloadAgain = true;
    return;
  }
  reloading = true;
  try {
    await load(false);
  } finally {
    reloading = false;
    if (reloadAgain) {
      reloadAgain = false;
      scheduleReload();
    }
  }
}

/** Switch scope in place; the address follows. */
function setView(next: Partial<ViewParams>): void {
  fallback = undefined;
  // The camera belongs to the view being left; the next one is placed by load() before it saves again.
  saveCamera(false);
  cameraReady = false;
  params.scope = next.scope ?? params.scope;
  params.repo = next.repo;
  params.id = next.id;
  params.focus = next.focus;
  writeParams(params);
  void load(true);
}

/** Why a repo scope opens as everything, while it does; shown in the status line. */
let fallback: string | undefined;

/** Why the repo scope of `repo` would show nothing useful: no issue belongs to it, or it is the repository that holds
 *  the issue store itself, whose scope is the whole graph. Undefined when it shows its part. */
async function repoFallback(repo: string): Promise<string | undefined> {
  const [ws, text] = await Promise.all([fetchWorkspace(), fetchGraphText(repo)]);
  if (ws.repo === repo) return `${repo} holds the issue store`;
  if ((JSON.parse(text) as Graph).nodes.length === 0) return `${repo} has no issues`;
  return undefined;
}

async function load(first: boolean): Promise<void> {
  try {
    if (params.scope === "repo" && !params.repo) throw new Error("scope=repo needs a repo parameter (owner/name).");
    if (first && params.scope === "repo") {
      // Opened as everything instead, the address following, so the camera and a reload are everything's too.
      fallback = await repoFallback(params.repo!);
      if (fallback) {
        params.scope = "everything";
        params.repo = undefined;
      }
    }
    if (params.scope === "idea" && !params.id) throw new Error("scope=idea needs an id parameter (an issue ID).");
    // The layout always comes from the whole graph; a scope only picks what shows and where the camera looks.
    const [text, repoText, layout, stored] = await Promise.all([
      fetchGraphText(),
      params.scope === "repo" ? fetchGraphText(params.repo) : Promise.resolve(undefined),
      initial ? fetchLayout() : Promise.resolve(undefined),
      first ? fetchCamera(viewKey()) : Promise.resolve(undefined),
    ]);
    // An event that changed nothing this view shows (another part of the store, a no-op write): no work at all.
    const key = `${text}\u0000${repoText ?? ""}`;
    if (!first && key === lastGraphKey) return;
    lastGraphKey = key;
    const graph = JSON.parse(text) as Graph;
    const repoPart = repoText === undefined ? undefined : (JSON.parse(repoText) as Graph);
    if (layout) {
      scene.loadStored(layout);
      known = new Map(Object.entries(layout.positions).map(([id, p]) => [id, posKey(p)]));
    }
    const model = buildModel(graph, params.me);
    if (params.scope === "idea") {
      const v = ideaView(model, params.id!);
      applyView(model, v.visible, v.faded);
    } else if (repoPart) {
      applyView(model, new Set(repoPart.nodes.map((n) => n.id)));
    }
    scene.setModel(model, false);
    const resume = initial ? takeResume() : undefined;
    if (resume) {
      // Back from a dev-mode reload: the same camera and selection; scope and focus came back through the URL.
      cam.moveTo(resume.x, resume.y, resume.k, true);
      if (resume.selected && model.nodes.has(resume.selected) && !model.nodes.get(resume.selected)!.hidden) state.selected = resume.selected;
      initial = false;
    } else if (first) {
      // Where to look (aim-fal.15): focus in the URL, else where this view was left, else (the idea scope) its
      // sun, else everything fitted.
      const shown = (id: string | undefined) => (id && model.nodes.has(id) && !model.nodes.get(id)!.hidden ? id : undefined);
      const focus = shown(params.focus);
      if (focus) focusOn(focus, initial);
      else if (stored) cam.moveTo(stored.x, stored.y, stored.zoom, initial);
      else if (params.scope === "idea" && shown(params.id)) focusOn(params.id!, initial);
      else fitAll(initial);
      // Coming back to the screen (the host remounts the view) brings back the selection too.
      const sel = shown(readSelection());
      if (!focus && sel) state.selected = sel;
      initial = false;
    }
    cameraReady = true;
    writeParams(params);
    if (state.selected && (!scene.model!.nodes.has(state.selected) || scene.model!.nodes.get(state.selected)!.hidden)) state.selected = undefined;
    refreshPanel();
    status();
    showError(undefined);
  } catch (e) {
    showError(e instanceof Error ? e.message : String(e));
  }
  invalidate();
}

function showError(msg: string | undefined): void {
  const box = document.getElementById("error")!;
  box.hidden = !msg;
  box.textContent = msg ?? "";
}

function status(): void {
  const m = scene.model;
  const parts: string[] = [];
  parts.push(params.scope === "repo" ? `repo ${params.repo ?? "?"}` : params.scope === "idea" ? `idea ${params.id ?? "?"}` : fallback ? `everything (${fallback})` : "everything");
  state.everything = params.scope === "everything";
  if (m) parts.push(`${[...m.nodes.values()].filter((n) => !n.hidden).length} issues`);
  parts.push(host.embedded ? (host.name ? `host: ${host.name}` : "host: waiting…") : "read-only");
  if (reorderNote && performance.now() < reorderNote.until) parts.push(reorderNote.text);
  document.getElementById("status")!.textContent = parts.join(" · ");
  document.getElementById("everything")!.hidden = params.scope === "everything";
}

// --- Canvas size and input -------------------------------------------------------------------------------

function resize(): void {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = overlay.width = Math.round(w * dpr);
  canvas.height = overlay.height = Math.round(h * dpr);
  cam.width = w;
  cam.height = h;
  invalidate();
}
new ResizeObserver(resize).observe(canvas);
// A move to a screen with another pixel ratio changes devicePixelRatio without a resize.
const watchDpr = () => {
  const q = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  q.addEventListener("change", () => {
    resize();
    watchDpr();
  }, { once: true });
};
watchDpr();
resize();

const pointers = new Map<number, { x: number; y: number }>();
let gesture: { kind: "pan" | "drag" | "pinch"; id?: string; moved: boolean; startX: number; startY: number; dist?: number } | undefined;

function local(e: PointerEvent | WheelEvent | MouseEvent) {
  const r = canvas.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

canvas.addEventListener("pointerdown", (e) => {
  canvas.setPointerCapture(e.pointerId);
  const p = local(e);
  pointers.set(e.pointerId, p);
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()] as [{ x: number; y: number }, { x: number; y: number }];
    gesture = { kind: "pinch", moved: true, startX: 0, startY: 0, dist: Math.hypot(a.x - b.x, a.y - b.y) };
    return;
  }
  const id = hitTest(scene, cam, p.x, p.y);
  gesture = { kind: id ? "drag" : "pan", id, moved: false, startX: p.x, startY: p.y };
});

canvas.addEventListener("pointermove", (e) => {
  const p = local(e);
  const prev = pointers.get(e.pointerId);
  if (!gesture || !prev) {
    const h = hitTest(scene, cam, p.x, p.y);
    if (h !== state.hovered) {
      state.hovered = h;
      canvas.style.cursor = h ? "pointer" : "grab";
      invalidate();
    }
    return;
  }
  pointers.set(e.pointerId, p);
  if (gesture.kind === "pinch" && pointers.size === 2) {
    const [a, b] = [...pointers.values()] as [{ x: number; y: number }, { x: number; y: number }];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    cam.zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, d / (gesture.dist || d));
    cam.panBy((p.x - prev.x) / 2, (p.y - prev.y) / 2);
    gesture.dist = d;
    invalidate();
    return;
  }
  if (!gesture.moved && Math.hypot(p.x - gesture.startX, p.y - gesture.startY) < 4) return;
  gesture.moved = true;
  if (gesture.kind === "pan") {
    canvas.style.cursor = "grabbing";
    cam.panBy(p.x - prev.x, p.y - prev.y);
  } else if (gesture.kind === "drag" && gesture.id) {
    scene.dragTo(gesture.id, cam.toWorld(p.x, p.y));
  }
  invalidate();
});

const endPointer = (e: PointerEvent) => {
  pointers.delete(e.pointerId);
  if (!gesture) return;
  if (gesture.kind === "pinch") {
    if (pointers.size === 0) gesture = undefined;
    return;
  }
  lastGestureMoved = gesture.moved;
  if (!gesture.moved && markerOn) void annotate(gesture.startX, gesture.startY, gesture.id);
  else if (!gesture.moved) select(gesture.id);
  else if (gesture.kind === "drag") scene.endDrag();
  canvas.style.cursor = state.hovered ? "pointer" : "grab";
  gesture = undefined;
  invalidate();
};
canvas.addEventListener("pointerup", endPointer);

// A double click on a node opens its session in the host, or starts one when it has none (contract section 4).
// The single clicks before it only select the node, once.
let lastGestureMoved = false;
canvas.addEventListener("dblclick", (e) => {
  if (markerOn || lastGestureMoved) return;
  const p = local(e);
  const id = hitTest(scene, cam, p.x, p.y);
  if (!id) return;
  const s = sessionToOpen(id);
  if (s) host.openSession(s.id); // sends only with open-session
  // Starts only on a ready node, the same rule as the panel's button (Anders, on aim-fal.4).
  else if (scene.model?.nodes.get(id)?.node.ready) host.startSession(id); // sends only with start-session
});

/** Of the sessions on a node, the one that most needs a look: waiting, running, idle, then the rest; within a
 *  state the latest updatedAt, and where that's missing on either, the later in the host's list. */
function sessionToOpen(nodeId: string): Session | undefined {
  const rank = (st: string) => ({ waiting: 0, running: 1, idle: 2 })[st] ?? 3;
  const time = (s: Session) => (s.updatedAt ? Date.parse(s.updatedAt) : NaN);
  let best: Session | undefined;
  for (const s of sessions) {
    if (s.nodeId !== nodeId) continue;
    if (!best || rank(s.state) < rank(best.state)) {
      best = s;
      continue;
    }
    if (rank(s.state) > rank(best.state)) continue;
    const a = time(s), b = time(best);
    if (Number.isNaN(a) || Number.isNaN(b) ? true : a >= b) best = s;
  }
  return best;
}

/** What of a sessions list shows on screen (badges, activity, the panel): everything but updatedAt. */
let lastShown = "";
function visibleSessions(list: Session[]): string {
  return JSON.stringify(list.map((s) => [s.id, s.nodeId, s.title, s.state, s.harness, s.where]));
}
canvas.addEventListener("pointercancel", endPointer);
canvas.addEventListener("pointerleave", () => {
  if (state.hovered && !gesture) {
    state.hovered = undefined;
    invalidate();
  }
});

canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const p = local(e);
    // Trackpad pinch arrives as ctrl+wheel with small deltas; a mouse wheel as larger steps.
    const unitScale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const dy = e.deltaY * unitScale;
    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaX) < 1) cam.zoomAt(p.x, p.y, Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015)));
    else cam.panBy(-e.deltaX * unitScale, -dy);
    invalidate();
  },
  { passive: false },
);

window.addEventListener("keydown", (e) => {
  if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement) return;
  const c = { x: cam.width / 2, y: cam.height / 2 };
  switch (e.key) {
    case "+":
    case "=":
      cam.zoomAt(c.x, c.y, 1.25);
      break;
    case "-":
      cam.zoomAt(c.x, c.y, 0.8);
      break;
    case "0":
      fitAll();
      break;
    case "Escape":
      if (markerOn) setMarker(false);
      else select(undefined);
      break;
    case "m":
      if (!devMode) return;
      setMarker(!markerOn);
      break;
    case "ArrowLeft":
      cam.panBy(80, 0);
      break;
    case "ArrowRight":
      cam.panBy(-80, 0);
      break;
    case "ArrowUp":
      cam.panBy(0, 80);
      break;
    case "ArrowDown":
      cam.panBy(0, -80);
      break;
    default:
      return;
  }
  invalidate();
});

document.getElementById("zoom-in")!.addEventListener("click", () => {
  cam.zoomAt(cam.width / 2, cam.height / 2, 1.25);
  invalidate();
});
document.getElementById("zoom-out")!.addEventListener("click", () => {
  cam.zoomAt(cam.width / 2, cam.height / 2, 0.8);
  invalidate();
});
document.getElementById("fit")!.addEventListener("click", () => fitAll());
const everything = document.getElementById("everything")!;
everything.addEventListener("click", () => setView({ scope: "everything" }));
// --- Dev mode: the marker tool --------------------------------------------------------------------------

let devMode = false;
let markerOn = false;
const markerButton = document.getElementById("marker")!;

function setMarker(on: boolean): void {
  markerOn = on;
  markerButton.classList.toggle("on", on);
  markerButton.setAttribute("aria-pressed", String(on));
  canvas.classList.toggle("marking", on);
}
markerButton.addEventListener("click", () => setMarker(!markerOn));

/** A click with the marker on: ask for the note there, post it, leave a marker. */
async function annotate(sx: number, sy: number, nodeId: string | undefined): Promise<void> {
  const world = cam.toWorld(sx, sy);
  const r = canvas.getBoundingClientRect();
  const label = nodeId ? `Note on ${nodeId}` : `Note at ${Math.round(world.x)}, ${Math.round(world.y)}`;
  const text = await askNote(document.body, sx + r.left, sy + r.top, label);
  if (!text) return;
  try {
    const id = await postNote(text, nodeId ?? null, world);
    const at = nodeId ? scene.pos.get(nodeId) : undefined;
    state.notes = [...(state.notes ?? []), { id, text, nodeId: nodeId ?? null, x: world.x, y: world.y, ...(at ? { dx: world.x - at.x, dy: world.y - at.y } : {}) }];
    invalidate();
  } catch (e) {
    showError(e instanceof Error ? e.message : String(e));
  }
}

/** Pins ride along with their node: the offset from where the node is now, taken once. */
function anchorNotes(notes: Note[]): Note[] {
  return notes.map((n) => {
    const at = n.nodeId && scene.model?.nodes.has(n.nodeId) ? scene.target(n.nodeId) : undefined;
    return at ? { ...n, dx: n.x - at.x, dy: n.y - at.y } : n;
  });
}

async function loadDev(): Promise<void> {
  const notes = await fetchNotes();
  devMode = notes !== undefined;
  markerButton.hidden = !devMode;
  if (!devMode) setMarker(false);
  state.notes = anchorNotes(notes ?? []);
  invalidate();
}

// --- Reorder (aim-fal.21) ---------------------------------------------------------------------------------
// An agent lays out a scope again through the host. The scopes on offer: the current view (the default), the
// selected node with its descendants, and everything.

const reorderMenu = document.getElementById("reorder-menu") as HTMLFormElement;
let reorderNote: { text: string; until: number } | undefined;

function reorderScopes(): { scope: string; label: string }[] {
  const out: { scope: string; label: string }[] = [];
  const add = (scope: string, label: string) => {
    if (!out.some((o) => o.scope === scope)) out.push({ scope, label });
  };
  const current = viewKey();
  add(current, current === "everything" ? "this view: everything" : params.scope === "repo" ? `this view: repo ${params.repo}` : `this view: ${params.id} and its descendants`);
  if (state.selected) add(`idea:${state.selected}`, `${state.selected} and its descendants`);
  add("everything", "everything");
  return out;
}

function openReorder(): void {
  const box = document.getElementById("reorder-scopes")!;
  box.replaceChildren(
    ...reorderScopes().map((o, i) => {
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "scope";
      input.value = o.scope;
      input.checked = i === 0;
      const label = document.createElement("label");
      label.append(input, " ", o.label);
      return label;
    }),
  );
  reorderMenu.hidden = false;
}

document.getElementById("reorder")!.addEventListener("click", () => {
  if (reorderMenu.hidden) openReorder();
  else reorderMenu.hidden = true;
});
document.getElementById("reorder-cancel")!.addEventListener("click", () => (reorderMenu.hidden = true));
reorderMenu.addEventListener("submit", (e) => {
  e.preventDefault();
  const scope = (reorderMenu.querySelector("input[name=scope]:checked") as HTMLInputElement | null)?.value;
  reorderMenu.hidden = true;
  if (!scope) return;
  host.reorder(scope);
  // The agent shows up in the host; its placements move the nodes here as they land.
  reorderNote = { text: "reorder started", until: performance.now() + 10_000 };
  status();
  window.setTimeout(status, 10_100);
});

document.getElementById("legend-toggle")!.addEventListener("click", () => {
  const l = document.getElementById("legend")!;
  l.hidden = !l.hidden;
});

// --- Frame loop ------------------------------------------------------------------------------------------

// --- The camera per view (aim-fal.15) ------------------------------------------------------------------

/** The view's name for the core's camera store (contract section 2). */
function viewKey(): string {
  if (params.scope === "repo") return `repo:${params.repo ?? ""}`;
  if (params.scope === "idea") return `idea:${params.id ?? ""}`;
  return "everything";
}

const CAMERA_SAVE = 600;
let cameraReady = false;
let cameraTimer: number | undefined;
let savedCamera = "";

/** Stores the camera once it has come to rest; not before the view has placed it the first time. */
function scheduleCameraSave(): void {
  if (!cameraReady) return;
  window.clearTimeout(cameraTimer);
  cameraTimer = window.setTimeout(() => saveCamera(false), CAMERA_SAVE);
}

function saveCamera(keepalive: boolean): void {
  window.clearTimeout(cameraTimer);
  if (!cameraReady || !Number.isFinite(cam.k)) return;
  const c = { x: Math.round(cam.x * 10) / 10, y: Math.round(cam.y * 10) / 10, zoom: Math.round(cam.k * 10000) / 10000 };
  const key = `${viewKey()}|${c.x}|${c.y}|${c.zoom}`;
  if (key === savedCamera) return;
  savedCamera = key;
  putCamera(viewKey(), c, keepalive);
}

// The host remounts the view when you leave its screen: write the camera on the way out.
window.addEventListener("pagehide", () => saveCamera(true));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveCamera(true);
  else invalidate(); // back on screen: draw what changed while no frames ran
});
// The scene canvas is drawn only when something changes. A canvas the browser drops and restores (the GPU process
// lost its surface) comes back blank: draw it again.
for (const c of [canvas, overlay]) c.addEventListener("contextrestored", () => invalidate());

const SELECTION_KEY = "beads-graph:selected:";
function readSelection(): string | undefined {
  try {
    return sessionStorage.getItem(SELECTION_KEY + viewKey()) ?? undefined;
  } catch {
    return undefined;
  }
}
function writeSelection(id: string | undefined): void {
  try {
    if (id) sessionStorage.setItem(SELECTION_KEY + viewKey(), id);
    else sessionStorage.removeItem(SELECTION_KEY + viewKey());
  } catch {
    // No storage: the selection lasts until the view is remounted.
  }
}

const MOTION_SETTLE = 150;
let lastCam = { x: NaN, y: NaN, k: NaN };
let lastCamMove = -Infinity;
let settleTimer: number | undefined;
let overlayLive = true;
let overlaySlow = false;
let lastOverlay = 0;
let slowTimer: number | undefined;

function frame(now: number): void {
  frameRequested = false;
  // Step both; a camera move must not pause a reflow.
  const camMoving = cam.step(now);
  const sceneMoving = scene.step(now);
  const sceneDirty = dirty || camMoving || sceneMoving;
  const dpr = window.devicePixelRatio || 1;
  const pal = palettes[theme()];
  // The scene only when something changed. While the camera moves the frame is a lighter one (dashes and minor
  // labels cost most of a frame at 1300 nodes); MOTION_SETTLE after it stops comes the full one.
  if (cam.x !== lastCam.x || cam.y !== lastCam.y || cam.k !== lastCam.k) {
    lastCam = { x: cam.x, y: cam.y, k: cam.k };
    lastCamMove = now;
    scheduleCameraSave();
    window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(invalidate, MOTION_SETTLE);
  }
  if (sceneDirty) {
    dirty = false;
    state.moving = now - lastCamMove < MOTION_SETTLE;
    // A light frame always has a full one coming: the timer can fire a hair before the frame clock says it's time.
    if (state.moving) {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(invalidate, lastCamMove + MOTION_SETTLE - now + 16);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    render(ctx, scene, cam, pal, state);
    minimap.draw(scene, pal);
  }
  // The overlay after the scene moved, or while something on it animates: activity every frame, breathing
  // alone at about 20 frames a second.
  if (sceneDirty || (overlayLive && (!overlaySlow || now - lastOverlay >= 48))) {
    lastOverlay = now;
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const r = renderOverlay(octx, scene, cam, pal, state, now);
    overlayLive = r.live;
    overlaySlow = r.slow;
  }
  // Without movement or animation on screen the loop stops; invalidate() starts it again.
  if (camMoving || sceneMoving || scene.busy || (overlayLive && !overlaySlow)) schedule();
  else if (overlayLive && slowTimer === undefined) {
    slowTimer = window.setTimeout(() => {
      slowTimer = undefined;
      schedule();
    }, 50);
  }
}

// --- Dev mode: reload on rebuild and come back to the same place ----------------------------------------

const RESUME_KEY = "beads-graph:resume";

interface Resume {
  url: string;
  at: number;
  x: number;
  y: number;
  k: number;
  selected?: string;
}

async function reloadView(): Promise<void> {
  // Write the positions first, so the reloaded view starts where this one ends.
  window.clearTimeout(putTimer);
  await sendLayout();
  const r: Resume = { url: location.href, at: Date.now(), x: cam.x, y: cam.y, k: cam.k, selected: state.selected };
  try {
    sessionStorage.setItem(RESUME_KEY, JSON.stringify(r));
  } catch {
    // No storage (a sandboxed frame): the reload still comes back to the scope and focus in the URL.
  }
  location.reload();
}

function takeResume(): Resume | undefined {
  try {
    const raw = sessionStorage.getItem(RESUME_KEY);
    sessionStorage.removeItem(RESUME_KEY);
    if (!raw) return undefined;
    const r = JSON.parse(raw) as Resume;
    const fresh = Date.now() - r.at < 30_000;
    return fresh && r.url === location.href && [r.x, r.y, r.k].every(Number.isFinite) ? r : undefined;
  } catch {
    return undefined;
  }
}

status();
void load(true).finally(() => {
  void loadDev();
  watchEvents(scheduleReload, (e) => void applyLayout(e), () => void reloadView());
  host.ready();
});
invalidate();
