import { fetchArchiveText, postArchive, fetchBases, fetchIcons, fetchLocks, dropHighlight, dropHighlights, highlightCountdown, fetchCamera, fetchGraphText, fetchHighlights, fetchLayout, fetchSections, fetchWorkspace, type LayoutEvent, putCamera, watchEvents } from "./api";
import type { Graph } from "./types";
import { Camera, clampZoom, type ViewRect } from "./camera";
import { Card } from "./card";
import { Host } from "./host";
import { Minimap } from "./minimap";
import { BarFit, ZOOM_STEP, ZoomBar } from "./zoombar";
import { buildModel } from "./model";
import { Panel } from "./panel";
import { readParams, writeParams, type ViewParams } from "./params";
import { decisionKey, edgeBandAt, edgeEndAt, frameBandAt, hitTest, quietKey, render, renderMoving, renderOverlay, worldHalfSize, type RenderState } from "./render";
import { Scene } from "./scene";
import { SessionControls } from "./session-controls";
import { BackgroundGrid } from "./background";
import { askNote, fetchNotes, postNote, type Note } from "./dev";
import { mountDevControls, updateDevControls } from "./dev-controls";
import { applyView, ideaView } from "./scope";
import { palettes } from "./theme";
import { Attention, parseAttention, parseHighlight, parseLocks } from "./attention";
import { AGE_TICK, Notes } from "./notes";
import { Search } from "./search";
import type { Section, Session, ThemeMode } from "./types";
import { Sprites } from "./sprites";
import { textInput } from "./text-input";
import { projectIcon } from "./project-icon";
import { subtreeGraph, topArchived } from "./archive";
import { el } from "./dom";
import type { Model } from "./model";

const params = readParams(location.search);
/** The focus the page loaded with: a deep link, unless this view wrote it or already went there (viewState). */
const loadFocus = params.focus;
const canvas = document.getElementById("graph") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const overlay = document.getElementById("overlay") as HTMLCanvasElement;
const octx = overlay.getContext("2d")!;
const sprites = new Sprites(document.getElementById("moving")!);
const cam = new Camera();
const scene = new Scene();
const state: RenderState = {
  sessions: new Map(),
  attention: new Attention(),
  quiet: (key) => quietRings.has(key),
  elevation: params.elevation,
  crossings: params.crossings,
  relatedAll: params.relatedAll,
  arch: params.arch,
  lift: params.lift,
};
// A highlight on a project root frames its base (aim-fal.70).
state.attention!.baseBounds = (id) => scene.baseBounds(id);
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
    document.getElementById("auto-archive")!.hidden = !host.can("auto-archive");
    refreshPanel();
  },
  sessions(list) {
    // The bridge pushes the list on every agent update; one that changes nothing drawn changes nothing here
    // but the data (updatedAt), so the panel isn't rebuilt and nothing redraws.
    const shown = visibleSessions(list);
    sessions = list;
    forgetRecovered(list);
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
  placers() {
    // The frames of where placers work come from their locks in the core now (aim-fal.73, applyLocks).
  },
  focus(nodeId) {
    params.focus = nodeId;
    writeParams(params);
    // The same fly-to as everywhere (Anders, on aim-fal.50: "Yup. Same flying"): the panel opens on arrival.
    flyTo(nodeId);
  },
  theme(mode) {
    hostTheme = mode;
    applyTheme();
  },
  changeIconResult(nodeId, ok, message) {
    controls.iconResult(nodeId, ok, message);
  },
  models() {
    refreshPanel();
  },
});

// A click on a node opens its card; More opens the side panel in its place (aim-fal.33).
let panelOpen = false;
const controls = new SessionControls(
  host,
  (id) => {
    panel.commentsChanged(id);
    refreshPanel();
  },
  (id) => scene.model?.nodes.get(id)?.node.suggest,
);
const card = new Card(document.getElementById("card")!, controls, {
  more() {
    panelOpen = true;
    refreshPanel();
  },
  select(id) {
    flyTo(id);
  },
  // The project card (Anders, 2026-11-30): Focus scopes the view to the project, as "Its system alone" did in the
  // side panel; in that view the same button goes back to everything.
  focus(id) {
    void setView(params.scope === "idea" && params.id === id ? { scope: "everything" } : { scope: "idea", id });
  },
  focused(id) {
    return params.scope === "idea" && params.id === id;
  },
  // Collapse and expand stay in this view, like an idea opened for now (aim-fal.55).
  collapse(id, collapse) {
    if (!scene.setCollapsed(id, collapse)) return;
    state.attention!.rebox();
    refreshPanel();
    invalidate();
  },
  collapsed(id) {
    return scene.isFolded(id);
  },
});
const panel = new Panel(document.getElementById("panel")!, host, controls, {
  select(id) {
    flyTo(id);
  },
  close() {
    select(undefined);
  },
  icon: (id) => projectIcon(scene, scene.model!, id),
});

// Notes at the top: the log of highlights (aim-fal.47) and of locks where work happens (aim-fal.73); a click frames the
// target.
const notes = new Notes(document.getElementById("notes")!, {
  go(t) {
    if (t.box) flyToArea(t.box);
  },
  end(key) {
    if (state.attention!.end(key, performance.now())) wakeOverlay();
    void dropHighlight(key);
  },
  endAll() {
    if (state.attention!.endAll(performance.now())) wakeOverlay();
    void dropHighlights();
  },
  pause() {
    state.attention!.pause(performance.now());
    void highlightCountdown(false);
  },
  resume() {
    const now = performance.now();
    for (const until of state.attention!.resume(now)) window.setTimeout(wakeOverlay, until - now + 20);
    void highlightCountdown(true);
  },
});

// The search box (aim-fal.48): a picked match opens the side panel on its node, as if More was pressed on its card,
// and the camera moves to it. A match outside the current scope first switches the view to its idea: the system it
// belongs to, the same root the model gives every node (Anders: "It should switch the view to that idea").
const search = new Search(document.getElementById("search") as HTMLInputElement, document.getElementById("search-results")!, {
  model: () => (archiveSearch ? archiveModel : scene.model),
  icon: (id) => (archiveSearch ? el("span", { class: "picon none" }) : projectIcon(scene, scene.model!, id)),
  async go(id) {
    if (archiveSearch) return void openArchive(id);
    const m = scene.model?.nodes.get(id);
    if (m?.dim) await setView({ scope: "idea", id: m.root, focus: id });
    if (!scene.model?.nodes.has(id)) return;
    flyTo(id);
  },
});

// The archive (aim-fal.83.1). The core leaves archived issues out of the graph. The Archive button beside the search
// switches the search to them; picking one shows its archived epic (the top of its archived tree) alone, opened, the
// canvas fitted to it, with a bar at the top to unarchive it or to go back.
let archiveSearch = false;
let archiveModel: Model | undefined;
/** The clean view of one archived tree: its top, and the issue the search picked. */
let archiveView: { top: string; pick?: string } | undefined;
/** A tree just unarchived: the camera flies to its top once the core has placed it. */
let flyWhenPlaced: string | undefined;
const searchBox = document.getElementById("search-box")!;
const searchInput = document.getElementById("search") as HTMLInputElement;
const archiveToggle = document.getElementById("archive-toggle")!;

async function refreshArchiveModel(): Promise<void> {
  try {
    archiveModel = buildModel(JSON.parse(await fetchArchiveText()) as Graph, params.me);
  } catch (e) {
    archiveModel = undefined;
    showError(e instanceof Error ? e.message : String(e));
  }
}

function setArchiveSearch(on: boolean): void {
  archiveSearch = on;
  archiveToggle.setAttribute("aria-pressed", String(on));
  searchBox.classList.toggle("archive", on);
  searchInput.placeholder = on ? "Search the archive  /" : "Search  /";
  searchInput.setAttribute("aria-label", on ? "Search the archive" : "Search the graph");
  search.close();
  if (on) void refreshArchiveModel().then(() => search.focus());
}
archiveToggle.addEventListener("click", () => setArchiveSearch(!archiveSearch));

/** Shows the archived tree that holds `id` alone. */
async function openArchive(id: string): Promise<void> {
  if (!archiveModel) await refreshArchiveModel();
  const graph: Graph = { nodes: [...(archiveModel?.nodes.values() ?? [])].map((m) => m.node), edges: archiveModel?.edges ?? [] };
  if (!archiveView) saveCamera(false);
  cameraReady = false;
  frameAfterBases = flyAfterBases = undefined;
  panelOpen = false;
  select(undefined);
  archiveView = { top: topArchived(graph, id), pick: id };
  lastGraphKey = "";
  await load(true);
}

/** Back to the graph, in the scope the view had. */
function exitArchive(): Promise<void> {
  archiveView = undefined;
  if (archiveSearch) setArchiveSearch(false);
  lastGraphKey = "";
  panelOpen = false;
  select(undefined);
  void applySections(undefined);
  return setView({ scope: params.scope, repo: params.repo, id: params.id });
}

/** The clean view's load: the archive fetched whole, the tree of its top drawn alone. */
async function loadArchive(first: boolean): Promise<void> {
  const view = archiveView!;
  const text = await fetchArchiveText();
  const key = `archive\u0000${view.top}\u0000${text}`;
  if (!first && key === lastGraphKey) return;
  lastGraphKey = key;
  const graph = subtreeGraph(JSON.parse(text) as Graph, view.top);
  // brought back meanwhile (another view, an agent): nothing left to show here
  if (!graph.nodes.length) return void exitArchive();
  const model = buildModel(graph, params.me);
  scene.sections = [];
  scene.setModel(model, first);
  // no bases: the core works them out for the graph, not for the archive
  scene.setBases([]);
  scene.setOpened(view.top, true);
  document.getElementById("archive-title")!.textContent = model.nodes.get(view.top)?.node.title ?? view.top;
  if (first) {
    fitAll(true);
    if (view.pick) state.pulse = { id: view.pick, start: performance.now() + 200 };
  }
  if (state.selected && !model.nodes.has(state.selected)) state.selected = undefined;
}

/** Fly to a tree just brought back once it has a position. */
function flyIfPlaced(): void {
  const id = flyWhenPlaced;
  if (!id || archiveView || !scene.model?.nodes.has(id) || !scene.stored.has(id)) return;
  flyWhenPlaced = undefined;
  flyTo(id);
}

document.getElementById("archive-exit")!.addEventListener("click", () => void exitArchive());
document.getElementById("unarchive")!.addEventListener("click", async (e) => {
  const button = e.currentTarget as HTMLButtonElement;
  const top = archiveView?.top;
  if (!top) return;
  button.disabled = true;
  try {
    await postArchive(top, false);
    flyWhenPlaced = top;
    await exitArchive();
    flyIfPlaced();
  } catch (err) {
    showError(`Unarchiving ${top}: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    button.disabled = false;
  }
});

/** Fly to a node and open it (aim-fal.50): once the camera is there it is selected, its side panel opens as if More
 *  was pressed on its card, and it pulses. Every move to a node goes this way: a search pick, a node picked in the side
 *  panel, the host focus, a band on the canvas edge, an edge end (aim-fal.51). */
function flyTo(id: string, approach = false): void {
  const m = scene.model?.nodes.get(id);
  if (!m) return;
  frameAfterBases = undefined;
  // An open card would ride along with its node; it closes. A side panel already open stays on its node till then.
  if (!panelOpen) select(undefined);
  // A project root drawn as its base (aim-fal.70): the camera frames the base, and on arrival the root's card opens
  // beside the base title, as a click on the title opens it, and the base outline pulses. Before the bases come
  // (a deep link on page load) it waits for them, from the start of its zoom in round the root's tree.
  const bb = scene.baseBounds(id);
  if (bb && !scene.basesKnown) {
    if (approach) {
      const k = cam.fitZoom(bb.x0, bb.y0, bb.x1, bb.y1, cam.whole, 60, FLY_MAX_K);
      cam.moveTo((bb.x0 + bb.x1) / 2, (bb.y0 + bb.y1) / 2, clampZoom(k / FLY_APPROACH), true);
    }
    flyAfterBases = id;
    invalidate();
    return;
  }
  flyAfterBases = undefined;
  if (bb) {
    const view = cam.whole;
    const k = cam.fitZoom(bb.x0, bb.y0, bb.x1, bb.y1, view, 60, FLY_MAX_K);
    const cx = (bb.x0 + bb.x1) / 2, cy = (bb.y0 + bb.y1) / 2;
    if (approach) cam.moveTo(cx, cy, clampZoom(k / FLY_APPROACH), { view, instant: true });
    cam.moveTo(cx, cy, k, {
      view,
      done() {
        if (!scene.model?.nodes.has(id)) return;
        openCard(id);
        state.pulse = { id, start: performance.now() };
        invalidate();
      },
    });
    invalidate();
    return;
  }
  // A node folded into a collapsed idea: the idea opens, as on a click on its node (aim-fal.55).
  if (m.foldedInto) scene.setOpened(m.foldedInto, true);
  const p = scene.target(id);
  // The panel that opens on arrival covers the right of the canvas: the node lands in the middle of the rest, small
  // enough to fit there.
  const view = viewRect(true);
  const { hw, hh } = worldHalfSize(m);
  const fit = cam.fitZoom(p.x - hw / FLY_NODE_SHARE, p.y - hh / FLY_NODE_SHARE, p.x + hw / FLY_NODE_SHARE, p.y + hh / FLY_NODE_SHARE, view, 0, FLY_MAX_K);
  const k = Math.min(Math.max(cam.k, FLY_MIN_K), fit);
  // A deep link on page load has nowhere to fly from: the camera starts zoomed out round the node and zooms in to it
  // (Anders, on aim-fal.50: "You can zoom in to it from a bit further away.").
  if (approach) cam.moveTo(p.x, p.y, clampZoom(k / FLY_APPROACH), { view, instant: true });
  cam.moveTo(p.x, p.y, k, {
    view,
    done() {
      if (!scene.model?.nodes.has(id)) return;
      openPanel(id);
      state.pulse = { id, start: performance.now() };
      invalidate();
    },
  });
  invalidate();
}

/** A fly to a project root that waits for the bases (page load), so it frames the base and not a guess at it. */
let flyAfterBases: string | undefined;
/** The same for focusOn (a view opened on a project), with whether it jumps or flies. */
let frameAfterBases: { id: string; instant: boolean } | undefined;

/** The zoom a fly-to to a node keeps when it can: at least FLY_MIN_K, but never so close that the node takes more than
 *  FLY_NODE_SHARE of the width or height left beside the side panel, nor closer than FLY_MAX_K. */
const FLY_MIN_K = 0.8;
const FLY_MAX_K = 2;
const FLY_NODE_SHARE = 0.5;
/** How many times farther out than where it lands a deep link on page load starts its zoom in. */
const FLY_APPROACH = 4;

/** Fly to an area (a highlight, a lock's frame) and frame it, beside the side panel when it is open; it opens
 *  nothing (Anders, on aim-fal.50). */
function flyToArea(b: { x0: number; y0: number; x1: number; y1: number }): void {
  cam.frame(b.x0, b.y0, b.x1, b.y1, false, 1.5, viewRect(panelOpen && !!state.selected));
  invalidate();
}

/** The part of the canvas that shows the graph: all of it, or with `panel` the part left of the side panel (its
 *  width and margins as in style.css, so it holds before the panel opens). On a narrow screen the panel covers
 *  nearly all; then the whole canvas. */
function viewRect(panel: boolean): ViewRect {
  const whole = cam.whole;
  if (!panel) return whole;
  const el = document.getElementById("panel")!;
  const left = el.hidden ? cam.width - Math.min(380, window.innerWidth - 20) - 10 : el.getBoundingClientRect().left;
  const x1 = left - 10;
  return x1 >= 240 ? { ...whole, x1 } : whole;
}

function openPanel(id: string): void {
  panelOpen = true;
  select(id);
  refreshPanel();
}

function updateNotes(): void {
  notes.update(state.attention!.targets(cam, sessions, performance.now()));
}

// The tag of a highlight tells its age in minutes (aim-fal.71): redraw it now and then, also while it holds.
window.setInterval(() => {
  if (state.attention?.highlighting) wakeOverlay();
}, AGE_TICK);

/** Something on the overlay starts to change by itself: run its frames until it settles again. */
function wakeOverlay(): void {
  overlayLive = true;
  schedule();
}

/** The core's locks, whole (`event: locks`, `GET /api/locks`); after a miss, fetched whole. */
async function applyLocks(data: unknown): Promise<void> {
  const list = parseLocks(data ?? (await fetchLocks()));
  if (!list) return;
  if (state.attention!.setLocks(list, performance.now())) wakeOverlay();
  updateNotes();
}

function applyHighlight(data: unknown): void {
  const e = parseHighlight(data);
  if (!e) return;
  state.attention!.highlight(e, performance.now());
  wakeOverlay();
}

/** The user is active on the graph (the mouse moves over it, a press, the wheel, a zoom key): held highlights start
 *  their countdown, and ended log entries their clear (aim-fal.47). */
function activity(): void {
  notes.interacted();
  const now = performance.now();
  // A held highlight keeps no frames going: wake the overlay when it starts to fade.
  const started = state.attention!.active(now);
  for (const until of started) window.setTimeout(wakeOverlay, until - now + 20);
  // The core holds them too, for a view that opens later, until a view says the user is here.
  if (started.length) void highlightCountdown(true);
}

const grid = new BackgroundGrid(document.getElementById("grid")!);
const minimap = new Minimap(document.getElementById("minimap") as HTMLCanvasElement, cam, () => invalidate());
const zoomBar = new ZoomBar(document.getElementById("zoom-pips")!, cam, () => invalidate());
new BarFit(document.getElementById("zoombar")!, document.getElementById("minimap")!);

function select(id: string | undefined): void {
  // The second click of a double click lands here too: selecting what is selected changes nothing.
  if (!id) panelOpen = false;
  if (id === state.selected) return;
  state.selected = id;
  // A node selected on a collapsed idea opens it for now: a fly-to that set off before the bases came (a deep link
  // on page load) lands here with the idea folded.
  const into = id ? scene.model?.nodes.get(id)?.foldedInto : undefined;
  if (into) scene.setOpened(into, true);
  if (id) foldOthers(id);
  // The URL is the deep link: it follows the node you look at, and keeps it when you close the panel.
  if (id) {
    params.focus = id;
    writeParams(params);
  }
  refreshPanel();
  invalidate();
}

/** The card or the side panel for the selected node, whichever is open; neither without a selection. */
function refreshPanel(): void {
  if (!state.selected || !scene.model) {
    panel.hide();
    card.hide();
    return;
  }
  const list = sessions.filter((s) => s.nodeId === state.selected);
  // The card (or the panel) is open on the node: its orange and red rings stop pulsing (aim-fal.36).
  quieten(state.selected, list);
  if (panelOpen) {
    card.hide();
    panel.show(scene.model, state.selected, list, params.me);
  } else {
    panel.hide();
    card.show(scene.model, state.selected, list);
    card.place(cam, scene);
  }
}

/** Collapsed ideas opened for now fold back once something outside them is selected (aim-fal.55, Anders,
 *  2026-11-29); a click on empty canvas leaves them open. */
function foldOthers(id: string): void {
  const m = scene.model?.nodes.get(id);
  let changed = false;
  for (const root of [...scene.opened]) if (root !== id && m?.root !== root) changed = scene.setOpened(root, false) || changed;
  if (changed) invalidate();
}

/** A click on a node: its card, also when the side panel was open on it. A click on a collapsed idea opens its card,
 *  whose button expands it (Anders, 2026-11-30). */
function openCard(id: string | undefined): void {
  panelOpen = false;
  select(id);
  refreshPanel();
}

/** Centre on a node and frame it with its subtree and decisions. A project root drawn as its base frames the whole
 *  base: its own stored position is where the hidden root was left, often beside its tree or off it (aim-fal.79). */
function focusOn(id: string, instant = false): void {
  const m = scene.model?.nodes.get(id);
  if (!m) return;
  frameAfterBases = undefined;
  // Before the bases come (a page load) a base's outline isn't known: an instant frame takes the boxes of its tree
  // now, a fly waits; either frames the outline once it comes.
  if (scene.baseIds.has(id) && !scene.basesKnown) {
    frameAfterBases = { id, instant };
    if (!instant) return;
  }
  if (m.foldedInto) scene.setOpened(m.foldedInto, true);
  const f = scene.focusFrame(id)!;
  cam.frame(f.x0, f.y0, f.x1, f.y1, instant, 1.5);
  state.pulse = { id, start: performance.now() + (instant ? 0 : 400) };
  invalidate();
}

function fitAll(instant = false): void {
  const b = scene.targetBounds();
  if (b) cam.frame(b[0], b[1], b[2], b[3], instant);
  invalidate();
}

// --- Loading ---------------------------------------------------------------------------------------------

// The view writes no positions (aim-fal.24): agents place nodes through the core's MCP server, and the view draws
// what the core holds, applying every `event: layout` as it comes.
/** An `event: layout`: apply the change. */
async function applyLayout(e: LayoutEvent | undefined): Promise<void> {
  if (!e) {
    // Missed changes: take the layout whole. One the core can't give, or an empty one while this view has positions
    // (a broken file, aim-fal.68), changes nothing: the last good positions stay.
    let layout;
    try {
      layout = await fetchLayout();
    } catch {
      return;
    }
    if (!Object.keys(layout.positions).length && scene.stored.size) return;
    e = { replace: true, positions: layout.positions, routes: layout.routes ?? {} };
  }
  // A replace replaces both; otherwise each part changes only when the event names it.
  const moved = e.positions || e.replace ? scene.applyStored(e.positions ?? {}, e.replace) : false;
  const rerouted = e.routes || e.replace ? scene.applyRoutes(e.routes ?? {}, e.replace) : false;
  if (moved || rerouted) invalidate();
  flyIfPlaced();
}

// Section frames (aim-fal.44): the list comes whole with every `event: sections`; without data (missed changes) and
// once at the start it is fetched. A fetch answered after a newer event is dropped.
let sectionsSeq = 0;
async function applySections(list: Section[] | undefined): Promise<void> {
  const seq = ++sectionsSeq;
  if (!list) {
    list = await fetchSections();
    if (seq !== sectionsSeq) return;
  }
  if (archiveView) return; // a clean view: no frames of the graph's sections
  scene.sections = list;
  invalidate();
}

// Project bases (aim-fal.46): the core works them out from the layout; fetched once at the start and again shortly
// after every graph or layout change (a burst of changes, one fetch). A fetch answered after a newer one is dropped.
let basesSeq = 0;
let basesTimer: number | undefined;
function scheduleBases(delay = 120): void {
  window.clearTimeout(basesTimer);
  basesTimer = window.setTimeout(() => void applyBases(), delay);
}
async function applyBases(): Promise<void> {
  const seq = ++basesSeq;
  const list = await fetchBases();
  if (seq !== basesSeq || archiveView) return;
  scene.setBases(list);
  state.attention!.rebox();
  if (flyAfterBases) flyTo(flyAfterBases);
  else if (frameAfterBases) focusOn(frameAfterBases.id, frameAfterBases.instant);
  // An idea that just collapsed round the selected node stays open on it until something outside is selected.
  const folded = state.selected ? scene.model?.nodes.get(state.selected)?.foldedInto : undefined;
  if (folded) scene.setOpened(folded, true);
  invalidate();
}

// Project icons: SVG text from the core, decoded once into images; again after every `event: icons`.
const iconText = new Map<string, string>();
async function applyIcons(): Promise<void> {
  const { icons, colors, accents } = await fetchIcons();
  scene.baseColors = colors;
  scene.baseAccents = accents;
  for (const id of [...scene.icons.keys()]) if (!icons.has(id)) scene.icons.delete(id);
  for (const [id, svg] of icons) {
    if (iconText.get(id) === svg && scene.icons.has(id)) continue;
    iconText.set(id, svg);
    const img = new Image();
    img.onload = () => {
      scene.icons.set(id, img);
      invalidate();
    };
    img.src = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  }
  invalidate();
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
function setView(next: Partial<ViewParams>): Promise<void> {
  if (archiveView) {
    archiveView = undefined;
    lastGraphKey = "";
    void applySections(undefined);
  }
  fallback = undefined;
  frameAfterBases = flyAfterBases = undefined;
  // The camera belongs to the view being left; the next one is placed by load() before it saves again.
  saveCamera(false);
  cameraReady = false;
  params.scope = next.scope ?? params.scope;
  params.repo = next.repo;
  params.id = next.id;
  params.focus = next.focus;
  writeParams(params);
  return load(true);
}

/** Why a repo scope opens as everything, while it does. */
let fallback: string | undefined;

/** Why the repo scope of `repo` would show nothing useful: no issue belongs to it, or it is the repository that holds
 *  the issue store itself, whose scope is the whole graph. Undefined when it shows its part. */
async function repoFallback(repo: string): Promise<string | undefined> {
  const ws = await fetchWorkspace();
  return ws.repo === repo ? `${repo} holds the issue store` : undefined;
}

async function load(first: boolean): Promise<void> {
  if (archiveSearch) void refreshArchiveModel();
  try {
    if (archiveView) {
      await loadArchive(first);
      refreshPanel();
      scopeState();
      showError(undefined);
      invalidate();
      return;
    }
    if (params.scope === "repo" && !params.repo) throw new Error("scope=repo needs a repo parameter (owner/name).");
    if (first && params.scope === "repo") {
      // The store's own repo opens as everything, the address following, so the camera and a reload are
      // everything's too. A repo without issues stays: every node shows dim (aim-fal.28), the view shows it dim.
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
      initial ? fetchLayout().catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))) : Promise.resolve(undefined),
      first ? fetchCamera(viewKey()) : Promise.resolve(undefined),
    ]);
    // An event that changed nothing this view shows (another part of the store, a no-op write): no work at all.
    const key = `${text}\u0000${repoText ?? ""}`;
    if (!first && key === lastGraphKey) return;
    lastGraphKey = key;
    const graph = JSON.parse(text) as Graph;
    // No graph drawn before its layout is there (aim-fal.68): without it every node would fall back to a spot of its
    // own, one big pile. A quiet note says so, and the load tries again shortly.
    const missing =
      layout instanceof Error ? layout.message : layout && graph.nodes.length && !Object.keys(layout.positions).length ? "the layout is empty" : undefined;
    if (missing) {
      lastGraphKey = "";
      waitForLayout(missing);
      return;
    }
    const repoPart = repoText === undefined ? undefined : (JSON.parse(repoText) as Graph);
    if (layout && !(layout instanceof Error)) scene.loadStored(layout);
    const model = buildModel(graph, params.me);
    if (params.scope === "idea") {
      const v = ideaView(model, params.id!);
      applyView(model, v.inScope, v.faded);
    } else if (repoPart) {
      applyView(model, new Set(repoPart.nodes.map((n) => n.id)));
    }
    scene.setModel(model, false);
    flyIfPlaced();
    updateDevControls(devMode, new Map(graph.nodes.map((n) => [n.id, n.status])));
    scheduleBases(0);
    const shown = (id: string | undefined) => (id && model.nodes.has(id) ? id : undefined);
    const back = initial ? readViewState() : undefined;
    if (back) {
      // A reload or a remount puts back what was there (Anders, on aim-fal.50): the camera, the selection, and its
      // card or side panel only if one was open.
      cam.moveTo(back.x, back.y, back.k, true);
      const sel = shown(back.selected);
      if (sel && back.open) {
        state.selected = sel;
        panelOpen = back.open === "panel";
      }
      initial = false;
    } else if (first) {
      // Where to look (aim-fal.15): focus in the URL, else where this view was left, else (the idea scope) its
      // sun, else everything fitted. A deep link on page load zooms in to its node from a bit farther out and opens
      // it, as every fly-to does (aim-fal.50).
      const focus = shown(params.focus);
      if (focus && initial) {
        flyTo(focus, true);
      } else if (focus) focusOn(focus, initial);
      else if (stored) cam.moveTo(stored.x, stored.y, stored.zoom, initial);
      else if (params.scope === "idea" && shown(params.id)) focusOn(params.id!, initial);
      else fitAll(initial);
      initial = false;
    }
    cameraReady = true;
    writeParams(params);
    if (state.selected && !scene.model!.nodes.has(state.selected)) state.selected = undefined;
    refreshPanel();
    scopeState();
    showError(undefined);
  } catch (e) {
    showError(e instanceof Error ? e.message : String(e));
  }
  invalidate();
}

/** The Everything button, and the scope flag the renderer reads. (The status line that also said scope, issue count
 *  and host went with aim-fal.54.) */
function scopeState(): void {
  state.everything = params.scope === "everything" && !archiveView;
  document.getElementById("everything")!.hidden = params.scope === "everything" || !!archiveView;
  document.getElementById("archive-bar")!.hidden = !archiveView;
  document.getElementById("reorder")!.hidden = !!archiveView || !host.can("reorder");
  document.getElementById("auto-archive")!.hidden = !!archiveView || !host.can("auto-archive");
}

function showError(msg: string | undefined, quiet = false): void {
  const box = document.getElementById("error")!;
  box.hidden = !msg;
  box.textContent = msg ?? "";
  box.classList.toggle("quiet", quiet);
}

/** The first load found no layout to draw (aim-fal.68): say so quietly and load again in a moment. */
const LAYOUT_RETRY_MS = 2000;
let layoutRetry: number | undefined;
function waitForLayout(why: string): void {
  showError(`Waiting for the layout (${why})…`, true);
  window.clearTimeout(layoutRetry);
  layoutRetry = window.setTimeout(() => {
    layoutRetry = undefined;
    void load(true);
  }, LAYOUT_RETRY_MS);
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
// A drag pans, wherever it starts: on a node too (aim-fal.24, nodes are the agents' to place). `id` is the node under
// the press, selected when the press ends without moving.
// `fly` is the node a press flies to when it ends without moving: on its band at the canvas edge (aim-fal.50), or on the
// knob of an edge end at the selected node (aim-fal.51). `area` is the frame (placer or highlight) a press on its band flies to.
type Area = { x0: number; y0: number; x1: number; y1: number };
let gesture: { kind: "pan" | "pinch"; id?: string; fly?: string; area?: Area; moved: boolean; startX: number; startY: number; dist?: number } | undefined;
// With the space bar held, moving the mouse pans without a button (as in drawing apps; aim-fal.24).
let spaceHeld = false;
let lastMove: { x: number; y: number } | undefined;

function local(e: PointerEvent | WheelEvent | MouseEvent) {
  const r = canvas.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

canvas.addEventListener("pointerdown", (e) => {
  activity();
  canvas.setPointerCapture(e.pointerId);
  const p = local(e);
  pointers.set(e.pointerId, p);
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()] as [{ x: number; y: number }, { x: number; y: number }];
    gesture = { kind: "pinch", moved: true, startX: 0, startY: 0, dist: Math.hypot(a.x - b.x, a.y - b.y) };
    return;
  }
  const fly = edgeBandAt(scene, cam, state, p.x, p.y) ?? edgeEndAt(scene, cam, state, p.x, p.y)?.far;
  const area = fly ? undefined : frameBandAt(cam, state, p.x, p.y, performance.now())?.box;
  const id = fly || area ? undefined : hitTest(scene, cam, p.x, p.y);
  gesture = { kind: "pan", id, fly, area, moved: false, startX: p.x, startY: p.y };
});

canvas.addEventListener("pointermove", (e) => {
  activity();
  const p = local(e);
  const prev = pointers.get(e.pointerId);
  const last = lastMove;
  lastMove = p;
  if (!gesture || !prev) {
    if (spaceHeld && last && e.pointerType === "mouse") {
      cam.panBy(p.x - last.x, p.y - last.y);
      invalidate();
      return;
    }
    const band = edgeBandAt(scene, cam, state, p.x, p.y);
    const end = band ? undefined : edgeEndAt(scene, cam, state, p.x, p.y);
    const frameBand = band || end ? undefined : frameBandAt(cam, state, p.x, p.y, performance.now())?.key;
    const h = band || end || frameBand ? undefined : hitTest(scene, cam, p.x, p.y);
    const endKey = end && `${end.node} ${end.far}`;
    const hovEnd = state.hoveredEnd && `${state.hoveredEnd.node} ${state.hoveredEnd.far}`;
    if (h !== state.hovered || band !== state.hoveredBand || endKey !== hovEnd || frameBand !== state.hoveredFrame) {
      state.hovered = h;
      state.hoveredBand = band;
      state.hoveredEnd = end && { node: end.node, far: end.far };
      state.hoveredFrame = frameBand;
      canvas.style.cursor = cursorAt();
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
  canvas.style.cursor = "grabbing";
  cam.panBy(p.x - prev.x, p.y - prev.y);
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
  lastGestureFly = !!(gesture.fly || gesture.area);
  if (!gesture.moved && (gesture.fly || gesture.area)) {
    // Its node or frame comes into view and the band goes; the camera moves away from the knob.
    state.hoveredBand = undefined;
    state.hoveredEnd = undefined;
    state.hoveredFrame = undefined;
    state.hovered = undefined;
    if (gesture.fly) flyTo(gesture.fly);
    else flyToArea(gesture.area!);
  }
  else if (!gesture.moved && markerOn) void annotate(gesture.startX, gesture.startY, gesture.id);
  else if (!gesture.moved) openCard(gesture.id);
  canvas.style.cursor = cursorAt();
  gesture = undefined;
  invalidate();
};
canvas.addEventListener("pointerup", endPointer);

// A double click on a node opens its session in the host, or starts one when it has none (contract section 4).
// The single clicks before it only select the node, once.
let lastGestureMoved = false;
let lastGestureFly = false;
canvas.addEventListener("dblclick", (e) => {
  if (markerOn || lastGestureMoved || lastGestureFly) return;
  const p = local(e);
  const id = hitTest(scene, cam, p.x, p.y);
  if (!id) return;
  const s = sessionToOpen(id);
  if (s) host.openSession(s.id); // sends only with open-session
  // Starts only on a ready node, the same rule as the panel's button (Anders, on aim-fal.4).
  // On the node's suggested model and effort, or what its side panel picked (aim-fal.87).
  else if (scene.model?.nodes.get(id)?.node.ready) controls.start(id); // sends only with start-session
});

/** Of the sessions on a node, the most recent, whatever its state (Anders, on aim-fal.4): the latest updatedAt,
 *  and where that's missing on either, the later in the host's list. */
function sessionToOpen(nodeId: string): Session | undefined {
  const time = (s: Session) => (s.updatedAt ? Date.parse(s.updatedAt) : NaN);
  let best: Session | undefined;
  for (const s of sessions) {
    if (s.nodeId !== nodeId) continue;
    const a = time(s), b = best ? time(best) : NaN;
    if (!best || Number.isNaN(a) || Number.isNaN(b) || a >= b) best = s;
  }
  return best;
}

/** What of a sessions list shows on screen (status rings, the card, the panel): everything but updatedAt. */
let lastShown = "";
function visibleSessions(list: Session[]): string {
  return JSON.stringify(list.map((s) => [s.id, s.nodeId, s.title, s.state, s.harness, s.where, s.questions, s.error]));
}

// Rings that stopped pulsing because their node's card or panel was opened (Anders, on aim-fal.36): waiting and
// failed sessions per session and what it asks or reports (quietKey), open decisions per node. Kept in localStorage
// so a reload doesn't start them again. A session that leaves the state, or asks or reports something new, pulses
// again; a decision that was settled and reopened stays quiet.
const QUIET_KEY = "beads-graph:quiet-rings";
const quietRings = new Set<string>(readQuiet());
function readQuiet(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(QUIET_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
function saveQuiet(): void {
  try {
    localStorage.setItem(QUIET_KEY, JSON.stringify([...quietRings]));
  } catch {
    // Storage full or blocked: the rings pulse again after a reload, nothing worse.
  }
}
function quieten(nodeId: string, list: Session[]): void {
  const keys = list.filter((s) => s.state === "waiting" || s.state === "failed").map(quietKey);
  if (scene.model?.nodes.get(nodeId)?.openDecision) keys.push(decisionKey(nodeId));
  const fresh = keys.filter((k) => !quietRings.has(k));
  if (!fresh.length) return;
  for (const k of fresh) quietRings.add(k);
  saveQuiet();
  invalidate();
}
/** Forgets the quiet sessions that no longer ask or report what they did when their card was opened. */
function forgetRecovered(list: Session[]): void {
  const current = new Set(list.filter((s) => s.state === "waiting" || s.state === "failed").map(quietKey));
  let changed = false;
  for (const k of quietRings) {
    if (k.startsWith("decision\n") || current.has(k)) continue;
    quietRings.delete(k);
    changed = true;
  }
  if (changed) saveQuiet();
}
canvas.addEventListener("pointercancel", endPointer);
canvas.addEventListener("pointerleave", () => {
  lastMove = undefined;
  if ((state.hovered || state.hoveredBand || state.hoveredEnd || state.hoveredFrame) && !gesture) {
    state.hovered = undefined;
    state.hoveredBand = undefined;
    state.hoveredEnd = undefined;
    state.hoveredFrame = undefined;
    invalidate();
  }
});

canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    activity();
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

function cursorAt(): string {
  return (state.hovered || state.hoveredBand || state.hoveredEnd || state.hoveredFrame) && !spaceHeld ? "pointer" : "grab";
}

/** Typing goes to text fields as it is; everywhere else keys steer the view. */
function typing(t: EventTarget | null): boolean {
  return t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement || t instanceof HTMLSelectElement || (t instanceof HTMLElement && t.isContentEditable);
}

// Space: held, the mouse pans. Taken in the capture phase and kept from its defaults, so it neither scrolls nor presses
// a focused button (which fires on keyup).
for (const type of ["keydown", "keyup"] as const) {
  window.addEventListener(
    type,
    (e) => {
      if (e.key !== " " || typing(e.target)) return;
      e.preventDefault();
      spaceHeld = type === "keydown";
      canvas.style.cursor = cursorAt();
    },
    { capture: true },
  );
}
window.addEventListener("blur", () => {
  spaceHeld = false;
});

window.addEventListener("keydown", (e) => {
  if (typing(e.target)) return;
  if (["+", "=", "-", "0"].includes(e.key)) activity();
  const c = { x: cam.width / 2, y: cam.height / 2 };
  switch (e.key) {
    case "+":
    case "=":
      cam.zoomAt(c.x, c.y, ZOOM_STEP);
      break;
    case "-":
      cam.zoomAt(c.x, c.y, 1 / ZOOM_STEP);
      break;
    case "0":
      fitAll();
      break;
    case "/":
      e.preventDefault();
      search.focus();
      return;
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
  cam.zoomAt(cam.width / 2, cam.height / 2, ZOOM_STEP);
  invalidate();
});
document.getElementById("zoom-out")!.addEventListener("click", () => {
  cam.zoomAt(cam.width / 2, cam.height / 2, 1 / ZOOM_STEP);
  invalidate();
});
document.getElementById("fit")!.addEventListener("click", () => fitAll());
const everything = document.getElementById("everything")!;
everything.addEventListener("click", () => void setView({ scope: "everything" }));
// --- Dev mode: the marker tool --------------------------------------------------------------------------

let devMode = false;
let markerOn = false;
const markerButton = document.getElementById("marker")!;
// The dev controls box (aim-fal.78): hidden until dev mode and an open job with controls.
mountDevControls(document.body, () => invalidate());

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
  updateDevControls(devMode, undefined);
  state.notes = anchorNotes(notes ?? []);
  invalidate();
}

// --- Rearrange (aim-fal.21; called Reorder until aim-fal.72, the code keeps that name) ----------------------
// An agent lays out a scope again through the host. The scopes on offer: the current view (the default), the
// selected node with its descendants, and everything. A level, all nodes or only areas (projects move whole), and
// optional steering text go along (aim-fal.59), and Allow restructure: the agent may first change the structure of
// the scope in br (aim-fal.72).

const reorderMenu = document.getElementById("reorder-menu") as HTMLFormElement;
// The steering field (aim-fal.74): Ctrl+Enter starts as Start does, Esc closes the menu as Cancel does.
const reorderSteering = textInput({
  multiline: true,
  rows: 3,
  placeholder: "Steering for the placer (optional)",
  allowEmpty: true,
  submit: () => reorderMenu.requestSubmit(),
  cancel: () => (reorderMenu.hidden = true),
});
document.getElementById("reorder-steering")!.replaceWith(reorderSteering.root);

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

document.getElementById("reorder-scopes")!.addEventListener("change", () => syncReorderLevel());

function openReorder(): void {
  autoArchiveMenu.hidden = true;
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
  syncReorderLevel();
  reorderMenu.hidden = false;
  reorderSteering.fit();
}

/** The level choice only means something for a scope of several projects (everything, a repo). A single idea's scope
 *  is one project: nothing to move as an area, so the choice is hidden and the level is All nodes. */
function syncReorderLevel(): void {
  const scope = (reorderMenu.querySelector("input[name=scope]:checked") as HTMLInputElement | null)?.value ?? "";
  const several = !scope.startsWith("idea:");
  document.getElementById("reorder-level-title")!.hidden = !several;
  document.getElementById("reorder-levels")!.hidden = !several;
  if (!several) (reorderMenu.querySelector("input[name=level][value=all]") as HTMLInputElement).checked = true;
}

document.getElementById("reorder")!.addEventListener("click", () => {
  if (reorderMenu.hidden) openReorder();
  else reorderMenu.hidden = true;
});
document.getElementById("reorder-cancel")!.addEventListener("click", () => (reorderMenu.hidden = true));
reorderMenu.addEventListener("submit", (e) => {
  e.preventDefault();
  const scope = (reorderMenu.querySelector("input[name=scope]:checked") as HTMLInputElement | null)?.value;
  const level = (reorderMenu.querySelector("input[name=level]:checked") as HTMLInputElement | null)?.value === "areas" ? "areas" : "all";
  const restructure = document.getElementById("reorder-restructure") as HTMLInputElement;
  reorderMenu.hidden = true;
  if (!scope) return;
  host.reorder(scope, level, reorderSteering.field.value, restructure.checked);
  reorderSteering.clear();
  restructure.checked = false;
  // The agent shows up in the host; its placements move the nodes here as they land.
});

// Auto-archive (aim-fal.83.1, Anders: "Yes, but call it Auto-archive or something."): an agent archives the finished
// work of a scope, the same scopes as Rearrange, whole projects or epics by its own judgement, and reports each.
const autoArchiveMenu = document.getElementById("auto-archive-menu") as HTMLFormElement;
function openAutoArchive(): void {
  document.getElementById("auto-archive-scopes")!.replaceChildren(
    ...reorderScopes().map((o, i) => {
      const input = el("input", { type: "radio", name: "scope", value: o.scope });
      input.checked = i === 0;
      return el("label", {}, input, " ", o.label);
    }),
  );
  reorderMenu.hidden = true;
  autoArchiveMenu.hidden = false;
}
document.getElementById("auto-archive")!.addEventListener("click", () => {
  if (autoArchiveMenu.hidden) openAutoArchive();
  else autoArchiveMenu.hidden = true;
});
document.getElementById("auto-archive-cancel")!.addEventListener("click", () => (autoArchiveMenu.hidden = true));
autoArchiveMenu.addEventListener("keydown", (e) => {
  if (e.key === "Escape") autoArchiveMenu.hidden = true;
});
autoArchiveMenu.addEventListener("submit", (e) => {
  e.preventDefault();
  const scope = (autoArchiveMenu.querySelector("input[name=scope]:checked") as HTMLInputElement | null)?.value;
  autoArchiveMenu.hidden = true;
  // The agent shows up in the host; what it archives leaves the graph as it goes.
  if (scope) host.autoArchive(scope);
});

document.getElementById("legend-toggle")!.addEventListener("click", () => {
  const l = document.getElementById("legend")!;
  l.hidden = !l.hidden;
  document.getElementById("legend-toggle")!.setAttribute("aria-expanded", String(!l.hidden));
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
  // the clean view of an archived tree keeps no camera of its own, and must not overwrite the graph's
  if (archiveView) return;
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

// What a reload or a remount puts back (Anders, on aim-fal.50: "a. If possible. Assuming it's a client side state
// save"): per view, in this tab only, the camera, the selection, whether its card or side panel was open, and the
// focus in the URL then, which this view wrote by selecting or went to already. A focus in the URL that is neither is a
// deep link (a chat link, a typed URL): it flies there and opens the node instead.
const VIEW_STATE_KEY = "beads-graph:view:";

interface ViewState {
  x: number;
  y: number;
  k: number;
  selected?: string;
  open?: "card" | "panel";
  /** The focus in the URL when it was saved, and the one the page had loaded with. */
  focus?: string;
  loaded?: string;
}

function saveViewState(): void {
  if (archiveView) return;
  if (!cameraReady || !Number.isFinite(cam.k)) return;
  const v: ViewState = {
    x: cam.x,
    y: cam.y,
    k: cam.k,
    selected: state.selected,
    // A selected node shows its card unless the side panel is open (refreshPanel).
    open: state.selected ? (panelOpen ? "panel" : "card") : undefined,
    focus: params.focus,
    loaded: loadFocus,
  };
  try {
    sessionStorage.setItem(VIEW_STATE_KEY + viewKey(), JSON.stringify(v));
  } catch {
    // No storage (a sandboxed frame): a reload goes by the URL and the stored camera.
  }
}

/** What this view showed before the page reloaded, unless the URL brings a deep link. */
function readViewState(): ViewState | undefined {
  try {
    const raw = sessionStorage.getItem(VIEW_STATE_KEY + viewKey());
    if (!raw) return undefined;
    const v = JSON.parse(raw) as ViewState;
    if (![v.x, v.y, v.k].every(Number.isFinite)) return undefined;
    // A focus in the URL of a page that wasn't reloaded is a deep link (aim-fal.70): the graph screen opened on a node
    // from a "Show on graph" pill or a chat link, also again on the node it showed last, flies there and zooms in. A
    // reload (or back and forward) puts back what was there, as does a focus this view wrote or loaded with.
    const nav = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type;
    const fresh = nav === "navigate";
    const link = params.focus !== undefined && (fresh || (params.focus !== v.focus && params.focus !== v.loaded));
    return link ? undefined : v;
  } catch {
    return undefined;
  }
}

window.addEventListener("pagehide", saveViewState);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveViewState();
});

const MOTION_SETTLE = 150;
let lastCam = { x: NaN, y: NaN, k: NaN };
let lastCamMove = -Infinity;
let settleTimer: number | undefined;
let overlayLive = true;
let movingLive = true;

function frame(now: number): void {
  frameRequested = false;
  // Step both; a camera move must not pause a reflow.
  const camMoving = cam.step(now);
  const sceneMoving = scene.step(now);
  const sceneDirty = dirty || camMoving || sceneMoving;
  const dpr = window.devicePixelRatio || 1;
  const pal = palettes[theme()];
  // The scene only when something changed. While the camera moves the frame is a lighter one (the blobs may reuse
  // their raster); MOTION_SETTLE after it stops comes the full one.
  if (cam.x !== lastCam.x || cam.y !== lastCam.y || cam.k !== lastCam.k) {
    lastCam = { x: cam.x, y: cam.y, k: cam.k };
    lastCamMove = now;
    zoomBar.update();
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
    card.place(cam, scene);
    grid.update(cam, pal);
    minimap.draw(scene, pal);
  }
  // The moving rings and edge bands, each on its own small canvas (aim-fal.56).
  // Live while the camera or the nodes move (the page draws every frame then anyway); at rest they play by themselves.
  if (sceneDirty || movingLive) {
    const live = camMoving || sceneMoving || !!state.moving;
    const { any, pending } = renderMoving(sprites, scene, cam, pal, state, now, dpr, live);
    movingLive = any && (live || pending);
  }
  // The overlay after the scene moved, or every frame while something on it animates.
  if (sceneDirty || overlayLive) {
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    overlayLive = renderOverlay(octx, scene, cam, pal, state, now).live;
    updateNotes();
  }
  // Without movement or animation on screen the loop stops; invalidate() starts it again.
  if (camMoving || sceneMoving || scene.busy || overlayLive || movingLive) schedule();
}

// --- Dev mode: reload on rebuild and come back to the same place (saveViewState) -------------------------

function reloadView(): void {
  saveViewState();
  location.reload();
}

scopeState();
void load(true).finally(() => {
  void loadDev();
  watchEvents(
    scheduleReload,
    (e) => {
      void applyLayout(e);
      scheduleBases();
    },
    () => void reloadView(),
    (data) => {
      const e = parseAttention(data);
      if (!e) return;
      state.attention!.add(e, performance.now());
      // Start the overlay animating; it stops again once the frame has faded (no cost at rest).
      wakeOverlay();
    },
    (list) => void applySections(list),
    applyHighlight,
    () => void applyIcons(),
    (data) => void applyLocks(data),
  );
  // The locks that held before this view opened.
  void applyLocks(undefined);
  void applySections(undefined);
  void applyIcons();
  // Highlights made before this view opened (or reloaded).
  void fetchHighlights().then((list) => list.forEach(applyHighlight));
  host.ready();
});
invalidate();
