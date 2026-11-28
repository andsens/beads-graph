# web/: the view

The graph in the browser, on canvas, built against `docs/contracts.md` sections 1 to 4. TypeScript bundled by
esbuild, no framework, no runtime dependencies.

```sh
nix shell nixpkgs#nodejs
npm ci
npm run build      # static files in dist/ for the core to embed (index.html, style.css, app.js)
npm run typecheck
npm run dev        # http://127.0.0.1:8000/ and the stub host at /dev/host.html
```

`npm run dev` serves the view behind a stub of the core API (section 2): `docs/fixtures/graph.json` as the graph,
the layout in memory (`PUT` and `PATCH`, with `event: layout`), `event: graph` on changes. `/dev/host.html` embeds the view in an iframe and plays the host
side of section 4 with fake sessions: capabilities, theme, focus, session states, and buttons that change the
in-memory graph (`POST /dev/mutate`, dev only) to watch reflows. `PORT` and `HOST` change the listen address.

Like the core's `serve --dev` (contract section 2), the dev server rebuilds on every change under `src/` or
`static/` and sends `event: reload`; an open view reloads itself and comes back to the same scope and focus (from
its URL), camera and selection (from sessionStorage), and positions (written before the reload).

## Layout (aim-rw0)

- One sun per root (an issue without a parent in the graph); suns are packed along a spiral in graph order.
  One global layout (aim-y1f0): every scope lays out the whole graph and shares the stored positions; a scope
  only picks what shows and where the camera looks. `scope=idea&id=X` shows X, its descendants and their
  decisions, plus every node that shares an edge with them, faded, and centres on X. `scope=repo` shows what
  `GET /api/graph?repo=` returns.
- Ring = dependency depth: at least one past the parent, one past every `blocks` dependency in the same system.
  Done subtrees sit closer to the core.
- Each subtree owns an angular sector sized by its capacity (subtree size plus 30 % slack, rounded up to a step).
  New children land in the slack; a sector and its later siblings move only when a capacity crosses a step.
  The root sector is the whole circle, so slack running out there rebalances the whole sun.
- Siblings in graph JSON order (the contract has no creation time). Where a sun or subtree starts its children
  (and so where its slack sits) comes from a hash of its ID; a hash of the issue ID also offsets every node.
- Decisions orbit the node they govern: their parent, else the node they are `related` to, else the node they
  block.
- Every change animates from where nodes were. The view sends only the positions it changed, with
  `PATCH /api/layout`, and applies every `event: layout` as it comes (aim-fal.21): a node an agent places through
  the core's MCP server moves there in an open view, and the view never writes its older position back. A node is
  pinned only when dragged or placed (a dragged sun takes its system along). "Tidy subtree" in the details panel
  drops the pins below a node.

Each view (everything, a repo, an idea) reopens where it was left: the camera goes to the core per view
(`/api/camera`) when it comes to rest and when the page hides, and comes back on load; a view never opened starts
zoomed to fit, and `focus` in the URL wins. The selection comes back per view within the tab.

The address is the deep link (`history.replaceState`): `scope`, `repo`, `id` and `focus` follow as you click
nodes, open a system ("Its system alone" in the details) or go back to "Everything".

Controls: drag the background to pan, wheel or pinch to zoom, `+` `-` `0` (fit), arrows, `Esc`; click a node for
details, drag it to pin it; the minimap pans.
