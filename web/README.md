# web/: the view

The graph in the browser, on canvas, built against `docs/contracts.md` sections 1 to 4. TypeScript bundled by
esbuild, no framework, no runtime dependencies.

```sh
nix shell nixpkgs#nodejs
npm ci
npm run build      # static files in dist/ for the core to embed (index.html, style.css, app.js)
npm run typecheck
npm test           # the markdown parser and the key rule of the text boxes (node --test, Node 24 strips the types)
npm run dev        # http://127.0.0.1:8000/ and the stub host at /dev/host.html
```

`npm run dev` serves the view behind a stub of the core API (section 2): `docs/fixtures/graph.json` as the graph,
the layout in memory (`PUT` and `PATCH`, with `event: layout`), `event: graph` on changes. `/dev/host.html` embeds the view in an iframe and plays the host
side of section 4 with fake sessions: capabilities, theme, focus, session states, and buttons that change the
in-memory graph (`POST /dev/mutate`, dev only) to watch reflows. `PORT` and `HOST` change the listen address.

Like the core's `serve --dev` (contract section 2), the dev server rebuilds on every change under `src/` or
`static/` and sends `event: reload`; an open view reloads itself and comes back to the same scope and focus (from
its URL), camera and selection (from sessionStorage), and positions (written before the reload).

## Text boxes (aim-fal.74)

Every free-text box is built by `src/text-input.ts`: the session message box, the decision answer, the answer typed to
a session question, Change icon (one line on the card, several in the side panel), the Rearrange steering field and the
dev note box. One key rule: Ctrl+Enter (Cmd+Enter on a Mac) submits a box of several lines, where Enter makes a new
line; Enter submits a field of one line; Esc cancels where there is a cancel (steering, note). The placeholder ends in
the key, always written as "(Ctrl+Enter)", "(Enter)" or "(Ctrl+Enter, Esc cancels)". A box of several lines grows with
its text to 8 lines and then scrolls, with no resize handle and no visible scrollbar, and long words wrap. The submit
button beside a box never gets pushed out. Drafts stay in maps of `SessionControls` across re-renders, and `keepFocus`
puts focus, caret and selection back in the box they were in, found by its `data-draft` key. The search field is no
such box: it is a combobox with keys of its own.

## The bar in the lower left when narrow (aim-fal.77)

`BarFit` in `src/zoombar.ts` keeps every button of the bar reachable at any width. The bar gets the width left of the
minimap. When it doesn't fit, the pips close up, then go, then Note, Everything, Rearrange…, Fit and the legend toggle
move in that order into a menu behind "…" that opens upwards; − and + always stay. Where even − + … don't fit beside
the minimap (a frame of about 300 px), the bar sits above the minimap and gets the whole width. The buttons move as
they are, so their handlers and hidden state stay. The legend, the Rearrange menu and the "…" menu open above the bar
(`--zoombar-top`) and stay inside the window.

## Dev controls (aim-fal.78)

In dev mode a box in the upper left, under the search box, holds controls a job put there for Anders to tune its
parameters live. It starts collapsed to its head and remembers whether it was open. A job adds a control with one call
to `devControl` from `src/dev-controls.ts`, next to the constant it tunes:

```ts
devControl({ kind: "slider", id: "arch.eye", job: "aim-fal.76", label: "Parallax: eye (lower = stronger)",
  min: 100, max: 2000, step: 10, default: ARCH.eye, set: (v) => (ARCH.eye = v) });
```

`kind` is `slider`, `number` (both with `min`, `max`, `step`) or `toggle` (a boolean `default`). `set` applies a value
live; the view redraws after it. Each value persists in localStorage under its `id`; each control has a reset (↺) to
the default, and Copy values puts every value shown on the clipboard, one line per control (`aim-fal.76 arch.eye =
300`), to paste to the orchestrator. A control shows only while its `job` is in the graph and not closed: once the
issue is closed it disappears and the code's default applies again, whatever is stored. Before the job is closed, it
writes the settled values into the code as the defaults and removes its `devControl` calls: the box is for trying
values, not a place for settings.

## Issue text as markdown (aim-fal.63)

Descriptions, notes, acceptance criteria and comments render as markdown in the side panel; the card shows the first
paragraph as inline markdown, cut at 160 visible characters. `src/markdown.ts` is a hand-written subset (headings,
emphasis, strikethrough, code spans and fences, lists with task items, blockquotes, GFM tables, links, bare URLs),
parsed into a tree that `src/rich-text.ts` builds with createElement and text nodes, never HTML: raw HTML in the text
shows as text. Links survive only to http(s) (new tab, `noopener`), and as deep links of the view (`?focus=ID`,
relative or on a loopback host), which fly to the node within the view. Images become links to the image. A text
wrapped by hand (a line ends in lowercase or a comma and the next goes on in lowercase) has soft line breaks, as in
CommonMark; in other texts a single newline is a line break, as in GitHub issues.

## Layout (aim-fal.21)

- The view draws the stored layout and computes none of its own: agents place nodes through the core's MCP server
  (contract section 6); the view writes no positions (aim-fal.24). One global layout (aim-y1f0): every scope shares the stored positions;
  a scope picks what is highlighted and where the camera looks, never what is drawn (aim-fal.28): every node shows,
  those outside the scope very dim and without labels, still clickable. `scope=idea&id=X` highlights X, its
  descendants and their decisions, with every node that shares an edge with them faded, and centres on X.
  `scope=repo` highlights what `GET /api/graph?repo=` returns. The status line counts the issues in scope. The repo
  that holds the issue store (`GET /api/workspace`) opens as everything; a repo without issues shows everything dim;
  the status line says which.
- A new node gets a spot beside its parent from the core within moments (`auto`, contract section 2). Until then the
  view draws it beside its parent, or the node it governs, at an angle from a hash of its ID, and never stores that.
- Every change animates from where nodes were. The view applies every `event: layout` as it comes: a node an agent
  places moves there in an open view. Nodes can't be dragged (aim-fal.24); the view never writes the layout.

Each view (everything, a repo, an idea) reopens where it was left: the camera goes to the core per view
(`/api/camera`) when it comes to rest and when the page hides, and comes back on load; a view never opened starts
zoomed to fit, and `focus` in the URL wins. The selection comes back per view within the tab.

Every camera move the view makes by itself flies (aim-fal.50, `src/camera.ts`): to a search match, a node picked in
the side panel, a highlight note, the host focus, Fit and a view coming back. It zooms out partway, pans and zooms
back in along the path of Van Wijk and Nuij ("Smooth and efficient zooming and panning", 2003), with `FLY_RHO` 1.2
for how far out it goes, and takes 250 ms plus 450 ms per unit of path length, between 350 and 1600 ms, eased
with a sine at both ends. Loading a view and the minimap still jump. A move to a node opens it on the way, as a search
pick does: selected, with its side panel open, and a pulse when the camera gets there, grown out of the selection
outline in its shape, in the colour and style of the border of the node: its status ring where it has one (dashed
while running), else its own border (dashed when deferred). A deep link on page load has nowhere to fly from: the camera starts four times
farther out round the node (`FLY_APPROACH`) and zooms in; a flight's clock starts with its first frame, so a late first
frame doesn't skip it. A project root drawn as its base (aim-fal.70) is never treated as a box: a fly to it frames the
base and opens the root's card beside the base title (before the bases come, it waits for them), the pulse, a highlight
ring and the selection go round the base outline, a highlight naming it frames the whole base, and its sessions show as
a dot in the colour of their ring before the base title, which doesn't move. Until the first bases come, every project
root is drawn as nothing rather than as a box. The band on the canvas edge
towards a node with a moving ring out of view takes clicks 22 px deep (`BAND_HIT`); under the pointer it gets
brighter and 2.2 times as deep, and a click flies to its node.

At rest the page draws nothing (aim-fal.56): every frame it draws costs a commit, and a commit costs time for each
full-screen canvas on the page whether it changed or not. What keeps moving, the running, waiting and failed rings and
the bands on the canvas edge towards those out of view, is on small canvases of its own (`src/sprites.ts`): at rest
each holds one period of its animation as frames under each other, played by a stepped transform animation that the
compositor runs, 25 to 40 ms a frame. While the camera or the nodes move they are drawn live every frame, as before.

Depth that carries meaning, trials (`src/depth.ts`); each has a switch in the URL to compare:

- Elevation (aim-fal.57, `?elevation=0` turns it off): every node casts a small soft shadow (Anders, 2026-11-30:
  "I'd like all nodes to have that little shadow"), one with a running session a step deeper, one with a waiting
  session deepest (it needs you). Under a box of full size the shadow drops 6 px with a 9 px blur at rest, 8 px with
  11.5 px running and 10 px with 14 px waiting, less on smaller ones; none below 5 px half height at rest (zoomed out,
  where most nodes are small) and 3 px running or waiting. It fades with the rings as the blobs come in. Each size
  is blurred once into a small canvas and stamped with `drawImage`, so a frame pays no blur.
- Crossings (aim-fal.58, `?crossings=0` turns it off): where two drawn edges cross, the one below breaks with a gap
  of 2.5 px on either side of the one above, as in a knot diagram; crossings flatter than about 15° get none. Above:
  an edge at the hovered or selected node, then one in the scope over a dim one, then blocks over parent links over
  related; between equals the smaller edge key. An edge that runs through a box or diamond it doesn't end at breaks
  2.5 px out from it, so it passes under. Routed edges included; the arrow head stays whole. Which segments cross or
  run through a node is worked out in layout units once per layout change (a grid walk, about 6 ms on the real store);
  each frame checks only those candidates on screen.
- Arches (aim-fal.76, `?arch=0` draws related edges flat): a related edge dips under the plane in an arch (Anders,
  2026-11-30: "Can we make the related edges go *under* the plane in an arch?"). It runs straight from rim to rim,
  ignoring any route, down to a depth at the middle of 0.28 of its length for short edges, easing towards a limit
  of 300 layout units for long ones (300 · (1 − e^(−0.28 · length / 300))), so a long arch hangs deeper than a short
  one. Seen straight from above the window middle, a point below the plane shows nearer that middle by the factor
  450 / (450 + depth in px), and is moved no other way, so the deep part moves a little less when panning and an
  arch reads as one perspective anywhere in the window (until Anders tuned it, a point also showed 0.7 of its depth
  lower on screen, which made an arch sag at one pan position and lie flat at another). Deeper, the dashes
  get shorter and the line thinner (both by up to 0.4) and fainter (by up to 0.55); the surface ends start at 0.8
  opacity against 0.6 for a flat related edge. The part deeper than 0.3 of the middle depth is drawn under the
  bases, the whole arch under the nodes and under every surface edge, so arches take no part in the crossings.
  Knobs on related edges leave along the arch. The dashes are batched into one path per opacity and depth level
  (six levels); nothing is drawn at rest. While aim-fal.76 is open, the eye, share, limit and drop are dev controls (below).
- Lift (aim-fal.85, `?lift=0` draws blocks edges flat): a blocks edge arches up over the plane, the mirror of the
  related arches (Anders, 2026-11-30: "The solid lines go *up* over. And we lose the gaps in the lines."). It rises
  from rim to rim, along its route if it has one (corners rounded first, as a flat route draws them), to a height at
  the middle of 0.12 of its length easing towards a limit of 1500 layout units, as the arches sink, and at most 0.6 of
  the eye. The same eye (1220 px above the window middle) sees a point at height h px further from that middle by
  eye / (eye − h): the middle bows outwards and pans a little faster than the ends. Higher, the line grows up to 0.5
  wider and 0.25 stronger. A shadow of the line lies on the plane under the surface edges, dropped by 0.2 of the
  height, wider and fainter the higher the line. The lifted edges draw over the nodes and bases (under labels and
  knobs), without crossing gaps in either direction; parent links stay flat with their gaps. The arrow head stays at
  the dependent's end, along the curve; knobs leave along the curve. Pieces are batched by opacity and height level
  (six levels); nothing is drawn at rest. While aim-fal.85 is open, share, limit, shadow opacity and shadow drop are
  dev controls.
- Fade over boxes (aim-fal.88; Anders, 2026-12-01: "#1 at 0.686"): from the zoom at which box titles read (title
  font 6 px less one zoom step, zoom 0.686), a lifted edge fades where it passes, as drawn on screen, over a box it
  doesn't end at, so the title reads through it: from full strength at the box outline down to 0.2 of its opacity
  where the box's content starts (its title lines as laid out at that zoom, a collapsed idea's icon too), and back
  up on the way out (Anders, 2026-12-01: "a fading progression that starts at the border and reaches max when the
  actual text starts"). The ramp goes in ten steps, eased, the line cut every 1.5 px over a box. Below
  that zoom nothing fades. Flat edges need none: they draw under the boxes and break around them (crossings), and
  arches lie under every box.

Edge ends (aim-fal.51): at the hovered or selected node, each of its edges (parent links, blocks, and the related ones
that show there) gets a knob, a dot of radius 3.5 px in the edge colour with a rim of the background, 14 px out along
the edge from the outline, past an arrow head. One knob per node at the other end; none on a box under 6 px half
height (zoomed out). Under the pointer (9 px) the knob grows to 6 px in the selection colour and names the far node
beside it ("→ title"); its node stays hovered, so its edges stay. A click flies to the far node and opens it. The
card of the node keeps clear of the knobs: on a side with knobs it starts 2 px past their hit areas instead of 12 px
from the node, so it never covers one (Anders: "It's too close to the node, so it overlays on the edges").

The address is the deep link (`history.replaceState`): `scope`, `repo`, `id` and `focus` follow as you click
nodes, open a system ("Its system alone" in the details) or go back to "Everything".

Nodes are boxes (aim-fal.25): tasks, features and epics have a fixed width per type (`src/boxes.ts`), with the title
wrapped inside on up to three lines and cut after that; decisions are diamonds. Titles wrap by the character widths
in `src/box-metrics.json`, which the core shares (`src/boxes.rs`), so its overlap checks see the boxes drawn here.
Zoomed out, a box keeps its size and its title, which shrinks with it at true scale: past one zoom step below a 6 px
font (4.8 px) it no longer reads, but the box still reads as text (Anders, 2026-12-01: "Mush is the point (kind of)").
Below zoom 0.34, where a box of one line is 5 px tall, every box is a plain filled rectangle. A box keeps its true size at every zoom, so edges, rings
and the selection meet it where the core places it. Past the 4.8 px step only what is active right now gets its title as a label below: a node with a running or waiting session, an
open decision (not a deferred or closed one), and the selected or hovered node (base titles and collapsed ideas as
before). Where labels collide, a waiting session beats a running one, which beats an open decision.

Controls: drag to pan (from a node too: nodes don't move), or move the mouse with the space bar held; wheel or pinch
to zoom, `+` `-` `0` (fit), arrows, `Esc`, `/` (search: a dropdown of matches, an exact ID on top; Enter or a click opens the match in the side panel, switching to its idea when it lies outside the view); click a node for details, double click to open or start its session; the
minimap pans. `related` edges (and other types but `blocks` and parent links)
show only at the selected or hovered node (aim-fal.22).
