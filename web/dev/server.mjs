// npm run dev: the view, rebuilt on every request by esbuild, behind a stub of the core API
// (docs/contracts.md, section 2) that serves docs/fixtures/graph.json and keeps the layout in memory.
//
//   http://127.0.0.1:8000/                      the view, read-only (no host)
//   http://127.0.0.1:8000/dev/host.html         the view in a stub host with fake sessions
//
// Like the core's dev mode (contract section 2): every rebuild that changes the bundle, and every change under
// static/, sends `event: reload`, and the open view reloads itself where it was.
//
// Dev only, not part of the contract: POST /dev/mutate changes the in-memory graph and fires `event: graph`,
// so reflows can be tried. PORT and HOST override the listen address, GRAPH and LAYOUT the graph and layout files,
// BASES the answer of GET /api/bases of a core (no bases without it), ICONS that of GET /api/icons (no icons without it).
import { context } from "esbuild";
import { appendFileSync, existsSync, readFileSync, watch } from "node:fs";
import { createHash } from "node:crypto";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { options } from "../build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, "..");
// GRAPH and LAYOUT point at other JSON files (a snapshot of the real store, for profiling).
const fixture = process.env.GRAPH ?? join(web, "..", "docs", "fixtures", "graph.json");
const port = Number(process.env.PORT ?? 8000);
const host = process.env.HOST ?? "127.0.0.1";

let graph = JSON.parse(readFileSync(fixture, "utf8"));
const cameras = new Map();
const icons = process.env.ICONS ? JSON.parse(readFileSync(process.env.ICONS, "utf8")) : { icons: {}, colors: {}, accents: {} };
const bases = process.env.BASES ? JSON.parse(readFileSync(process.env.BASES, "utf8")) : { bases: [] };
let layout = process.env.LAYOUT ? JSON.parse(readFileSync(process.env.LAYOUT, "utf8")) : { positions: {} };
const listeners = new Set();
let counter = 0;

function broadcast(event, data = "") {
  for (const l of listeners) l.write(`event: ${event}\ndata:${data ? " " + data : ""}\n\n`);
}

// Reload only when the bundle really changed: serving can rebuild without any edit.
let lastBundle;
const reloadOnRebuild = {
  name: "reload-on-rebuild",
  setup(build) {
    build.onEnd((result) => {
      if (result.errors.length || !result.outputFiles) return;
      const h = createHash("sha256");
      for (const f of result.outputFiles) if (!f.path.endsWith(".map")) h.update(f.contents);
      const digest = h.digest("hex");
      if (lastBundle !== undefined && digest !== lastBundle) {
        console.log("rebuilt: reload");
        broadcast("reload");
      }
      lastBundle = digest;
    });
  },
};

const ctx = await context({ ...options, outdir: join(web, "static"), write: false, absWorkingDir: web, logLevel: "warning", plugins: [reloadOnRebuild] });
await ctx.watch();
const es = await ctx.serve({ servedir: join(web, "static"), host: "127.0.0.1", port: 0 });

let staticTimer;
watch(join(web, "static"), () => {
  clearTimeout(staticTimer);
  staticTimer = setTimeout(() => {
    console.log("static changed: reload");
    broadcast("reload");
  }, 50);
});

function repoSlice(g, repo) {
  const label = `repo:${repo.replace("/", "--")}`;
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const children = new Map();
  for (const n of g.nodes) if (n.parent) children.set(n.parent, [...(children.get(n.parent) ?? []), n.id]);
  const keep = new Set();
  const hasRepo = (n) => (n.labels ?? []).some((l) => l.startsWith("repo:"));
  const down = (id) => {
    keep.add(id);
    for (const c of children.get(id) ?? []) if (!hasRepo(byId.get(c))) down(c);
  };
  for (const n of g.nodes) if ((n.labels ?? []).includes(label)) down(n.id);
  for (const id of [...keep]) {
    let p = byId.get(id)?.parent;
    while (p && byId.has(p)) {
      keep.add(p);
      p = byId.get(p).parent;
    }
  }
  return { nodes: g.nodes.filter((n) => keep.has(n.id)), edges: g.edges.filter((e) => keep.has(e.from) && keep.has(e.to)) };
}

function mutate(op) {
  if (op.op === "add" && op.parent) {
    const id = `${op.parent}.dev${++counter}`;
    graph.nodes.push({ id, title: op.title || `New step ${counter}`, type: "task", status: "open", priority: 2, ready: true, parent: op.parent, labels: ["acct:shared"] });
    graph.edges.push({ from: id, to: op.parent, type: "parent-child" });
    return id;
  }
  if (op.op === "status" && op.id) {
    const n = graph.nodes.find((n) => n.id === op.id);
    if (!n) return null;
    n.status = op.status;
    n.ready = op.status === "open" && !graph.edges.some((e) => e.from === n.id && e.type === "blocks" && graph.nodes.find((b) => b.id === e.to)?.status !== "closed");
    return n.id;
  }
  if (op.op === "block" && op.from && op.to) {
    graph.edges.push({ from: op.from, to: op.to, type: "blocks" });
    const n = graph.nodes.find((n) => n.id === op.from);
    if (n) n.ready = false;
    return op.from;
  }
  if (op.op === "reset") {
    graph = JSON.parse(readFileSync(fixture, "utf8"));
    return "reset";
  }
  return null;
}

function body(req) {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(b));
  });
}

function json(res, code, v) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(v));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/api/graph" && req.method === "GET") {
    const repo = url.searchParams.get("repo");
    return json(res, 200, repo ? repoSlice(graph, repo) : graph);
  }
  if (url.pathname === "/api/bases" && req.method === "GET") return json(res, 200, bases);
  if (url.pathname === "/api/icons" && req.method === "GET") return json(res, 200, icons);
  if (url.pathname === "/api/layout") {
    if (req.method === "GET") return json(res, 200, layout);
    if (req.method === "PUT") {
      layout = JSON.parse(await body(req));
      res.writeHead(204).end();
      broadcast("layout", JSON.stringify({ replace: true, positions: layout.positions }));
      return;
    }
    if (req.method === "PATCH") {
      const { positions = {} } = JSON.parse(await body(req));
      for (const [id, p] of Object.entries(positions)) {
        if (p === null) delete layout.positions[id];
        else layout.positions[id] = p;
      }
      res.writeHead(204).end();
      broadcast("layout", JSON.stringify({ positions }));
      return;
    }
  }
  if (url.pathname === "/api/camera") {
    const view = url.searchParams.get("view");
    if (!view) return json(res, 400, { error: "view is required" });
    if (req.method === "GET") return cameras.has(view) ? json(res, 200, cameras.get(view)) : json(res, 404, {});
    if (req.method === "PUT") {
      const c = JSON.parse(await body(req));
      if (![c.x, c.y, c.zoom].every(Number.isFinite) || !(c.zoom > 0)) return json(res, 400, { error: "bad camera" });
      cameras.set(view, { x: c.x, y: c.y, zoom: c.zoom });
      res.writeHead(204).end();
      return;
    }
  }
  if (url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(": hello\n\n");
    listeners.add(res);
    req.on("close", () => listeners.delete(res));
    return;
  }
  // The marker tool (contract section 2, dev mode). The core files notes as issues; this stub appends them to
  // dev/annotations.jsonl. GET answers the notes so far, as the core answers the open ones.
  if (url.pathname === "/api/dev/annotations") {
    const file = join(here, "annotations.jsonl");
    if (req.method === "GET") {
      const notes = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
      return json(res, 200, { annotations: notes });
    }
    if (req.method === "POST") {
      const note = JSON.parse(await body(req));
      if (typeof note.text !== "string" || !note.text.trim()) return json(res, 400, { error: "text is required" });
      const id = `dev-note-${Date.now().toString(36)}`;
      appendFileSync(file, JSON.stringify({ id, ...note, at: new Date().toISOString() }) + "\n");
      console.log(`note ${id}: ${note.text.slice(0, 60)}`);
      return json(res, 200, { id });
    }
  }
  if (url.pathname === "/dev/mutate" && req.method === "POST") {
    const r = mutate(JSON.parse(await body(req)));
    if (r) broadcast("graph");
    return json(res, r ? 200 : 400, { result: r });
  }
  if (url.pathname === "/dev/host.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(readFileSync(join(here, "host.html")));
    return;
  }
  // Everything else: esbuild, which rebuilds app.js on each request.
  const p = http.request({ host: es.hosts[0] ?? "127.0.0.1", port: es.port, path: req.url, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  p.on("error", () => res.writeHead(502).end());
  req.pipe(p);
});

server.listen(port, host, () => {
  console.log(`listening http://${host}:${port}/`);
  console.log(`stub host: http://${host}:${port}/dev/host.html`);
});
