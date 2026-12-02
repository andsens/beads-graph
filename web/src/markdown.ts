// Markdown in issue text (aim-fal.63): descriptions, notes, acceptance criteria and comments, written by agents and
// by the user. A hand-written subset, parsed into a tree that `rich-text.ts` turns into DOM nodes; nothing ever goes in
// as HTML, so raw HTML in the text shows as text. No imports, so node runs the tests on it directly.
//
// Blocks: ATX headings, fenced code, blockquotes, bullet and ordered lists (nested by indent, task items `[ ]` and
// `[x]`), GFM tables, thematic breaks, paragraphs. Inline: code spans, strong, emphasis, strikethrough, links,
// autolinks in angle brackets, bare http(s) URLs, backslash escapes. Images show as links to the image (no remote
// loads). Links survive only to http(s), or as deep links of the view (`?focus=ID`), which fly within it.

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "strong" | "em" | "del"; c: Inline[] }
  | { t: "link"; to: LinkTarget; c: Inline[] }
  | { t: "br" };

export type LinkTarget = { kind: "web"; url: string } | { kind: "focus"; id: string };

export type ListItem = { task?: boolean; c: Block[] };
export type Align = "left" | "center" | "right" | null;

export type Block =
  | { t: "p"; c: Inline[] }
  | { t: "h"; level: number; c: Inline[] }
  | { t: "code"; lang: string; v: string }
  | { t: "quote"; c: Block[] }
  | { t: "list"; ordered: boolean; start: number; tight: boolean; items: ListItem[] }
  | { t: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { t: "hr" };

export interface ParseOptions {
  /** The host of the page (location.host): a link to it with `focus` is a deep link of the view. */
  host?: string;
  /** Single newlines as line breaks. Unset: decided per text, see `hardWrapped`. */
  breaks?: boolean;
}

interface Ctx {
  host: string;
  breaks: boolean;
  /** Quotes and lists nested this deep; past MAX_DEPTH their markers stay text. */
  depth: number;
}

const MAX_DEPTH = 12;

/** Whether a text is wrapped by hand at a fixed width: a line inside a paragraph ends on a lowercase letter or a comma
 *  and the next goes on in lowercase. About a third of the texts in the store are; their single newlines are soft, as
 *  in CommonMark. In the rest a single newline is a line break, as in GitHub issues, so lines the user wrote one by one
 *  stay lines. */
export function hardWrapped(text: string): boolean {
  return /[\p{Ll},]\n[ \t]*\p{Ll}/u.test(text.replace(/```[\s\S]*?```/g, ""));
}

export function parse(text: string, opts: ParseOptions = {}): Block[] {
  const src = text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
  const ctx: Ctx = { host: opts.host ?? "", breaks: opts.breaks ?? !hardWrapped(src), depth: 0 };
  return blocks(src.split("\n"), ctx);
}

/** Inline markdown of one line or paragraph, for the card summary. */
export function parseInline(text: string, opts: ParseOptions = {}): Inline[] {
  return inline(text, { host: opts.host ?? "", breaks: opts.breaks ?? false, depth: 0 });
}

// ---------------------------------------------------------------------------------------------------------- blocks

const FENCE = /^ {0,3}(`{3,}|~{3,})[ ]*([^`\s]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ ]+(.*?))?(?:[ ]+#+)?[ ]*$/;
const HR = /^ {0,3}([-*_])(?:[ ]*\1){2,}[ ]*$/;
const QUOTE = /^ {0,3}>[ ]?/;
const BULLET = /^( {0,3})([-*+])([ ]+|$)/;
const ORDERED = /^( {0,3})(\d{1,9})([.)])([ ]+|$)/;
const TABLE_RULE = /^ {0,3}\|?[ ]*:?-+:?[ ]*(?:\|[ ]*:?-+:?[ ]*)*\|?[ ]*$/;

const blank = (l: string) => !l.trim();

function listMarker(line: string): { indent: number; width: number; ordered: boolean; char: string; start: number; rest: string } | null {
  const b = BULLET.exec(line);
  if (b) {
    if (HR.test(line)) return null;
    const pad = b[3]!.length > 4 ? 1 : Math.max(1, b[3]!.length);
    return { indent: b[1]!.length, width: b[1]!.length + 1 + pad, ordered: false, char: b[2]!, start: 1, rest: line.slice(b[0].length) };
  }
  const o = ORDERED.exec(line);
  if (o) {
    const pad = o[4]!.length > 4 ? 1 : Math.max(1, o[4]!.length);
    return { indent: o[1]!.length, width: o[1]!.length + o[2]!.length + 1 + pad, ordered: true, char: o[3]!, start: Number(o[2]), rest: line.slice(o[0].length) };
  }
  return null;
}

/** A line that ends a paragraph without a blank line before it. */
function interrupts(line: string): boolean {
  if (FENCE.test(line) || HEADING.test(line) || HR.test(line) || QUOTE.test(line)) return true;
  const m = listMarker(line);
  // As in CommonMark: an empty item, or an ordered list not starting at 1, doesn't interrupt a paragraph.
  return !!m && !!m.rest.trim() && (!m.ordered || m.start === 1);
}

function cells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const out: string[] = [];
  let cur = "";
  let code = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "`") {
      code = !code;
      cur += ch;
    } else if (ch === "|" && !code) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function blocks(lines: string[], ctx: Ctx): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (blank(line)) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const indent = line.length - line.trimStart().length;
      const mark = fence[1]!;
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const l = lines[i]!;
        const close = new RegExp(`^ {0,3}${mark[0] === "`" ? "`" : "~"}{${mark.length},}[ ]*$`);
        if (close.test(l)) {
          i++;
          break;
        }
        body.push(l.slice(Math.min(indent, l.length - l.trimStart().length)));
        i++;
      }
      out.push({ t: "code", lang: fence[2] ?? "", v: body.join("\n") });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      out.push({ t: "h", level: h[1]!.length, c: inline(h[2] ?? "", ctx) });
      i++;
      continue;
    }
    if (HR.test(line)) {
      out.push({ t: "hr" });
      i++;
      continue;
    }
    const nest = ctx.depth < MAX_DEPTH;
    if (nest && QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && !blank(lines[i]!)) {
        const l = lines[i]!;
        if (QUOTE.test(l)) body.push(l.replace(QUOTE, ""));
        else if (interrupts(l)) break;
        else body.push(l); // a lazy continuation of the quoted paragraph
        i++;
      }
      out.push({ t: "quote", c: blocks(body, { ...ctx, depth: ctx.depth + 1 }) });
      continue;
    }
    const marker = nest ? listMarker(line) : null;
    if (marker) {
      i = list(lines, i, marker, ctx, out);
      continue;
    }
    // A table: a header row, then its rule with as many cells.
    if (line.includes("|") && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]!) && lines[i + 1]!.includes("-")) {
      const head = cells(line);
      const rule = cells(lines[i + 1]!);
      if (rule.length === head.length) {
        const align: Align[] = rule.map((r) => (r.startsWith(":") && r.endsWith(":") ? "center" : r.endsWith(":") ? "right" : r.startsWith(":") ? "left" : null));
        i += 2;
        const rows: Inline[][][] = [];
        while (i < lines.length && !blank(lines[i]!) && lines[i]!.includes("|") && !interrupts(lines[i]!)) {
          const r = cells(lines[i]!);
          rows.push(head.map((_, k) => inline(r[k] ?? "", ctx)));
          i++;
        }
        out.push({ t: "table", align, head: head.map((c) => inline(c, ctx)), rows });
        continue;
      }
    }
    const para: string[] = [line];
    i++;
    while (i < lines.length && !blank(lines[i]!) && !interrupts(lines[i]!)) para.push(lines[i++]!);
    out.push({ t: "p", c: inline(para.map((l) => l.replace(/^ +/, "")).join("\n"), ctx) });
  }
  return out;
}

/** A list from line `i`, its first marker `first`; pushes it to `out` and returns the line after it. */
function list(lines: string[], i: number, first: NonNullable<ReturnType<typeof listMarker>>, ctx: Ctx, out: Block[]): number {
  const items: ListItem[] = [];
  let tight = true;
  let marker: ReturnType<typeof listMarker> = first;
  while (marker && i < lines.length) {
    const width = marker.rest.trim() ? marker.width : marker.indent + 2;
    const body: string[] = [marker.rest];
    i++;
    let blankBefore = false;
    while (i < lines.length) {
      const l = lines[i]!;
      if (blank(l)) {
        blankBefore = true;
        body.push("");
        i++;
        continue;
      }
      const indent = l.length - l.trimStart().length;
      if (indent >= width) {
        body.push(l.slice(width));
      } else if (!blankBefore && !interrupts(l) && !listMarker(l)) {
        body.push(l.trimStart()); // a lazy continuation
      } else break;
      blankBefore = false;
      i++;
    }
    // Blank lines at the end belong between this item and what follows.
    let trailing = 0;
    while (body.length && blank(body[body.length - 1]!)) {
      body.pop();
      trailing++;
    }
    if (body.some((l, k) => k > 0 && blank(l) && !blank(body[k - 1]!) && !inFence(body, k))) tight = false;
    let task: boolean | undefined;
    const tm = /^\[([ xX])\](?:[ ]+|$)/.exec(body[0] ?? "");
    if (tm) {
      task = tm[1] !== " ";
      body[0] = body[0]!.slice(tm[0].length);
    }
    items.push({ task, c: blocks(body, { ...ctx, depth: ctx.depth + 1 }) });
    const next = i < lines.length ? listMarker(lines[i]!) : null;
    if (next && next.ordered === first.ordered && next.char === first.char && next.indent < width) {
      if (trailing) tight = false;
      marker = next;
    } else marker = null;
  }
  out.push({ t: "list", ordered: first.ordered, start: first.start, tight, items });
  return i;
}

function inFence(body: string[], k: number): boolean {
  let open = false;
  for (let j = 0; j < k; j++) if (FENCE.test(body[j]!) || /^ {0,3}(`{3,}|~{3,})[ ]*$/.test(body[j]!)) open = !open;
  return open;
}

// ---------------------------------------------------------------------------------------------------------- inline

const ESCAPABLE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const URL_START = /^https?:\/\/[^\s<]+/;

/** Where a link may go: http(s), or a deep link of the view. Null for anything else (javascript:, data:, file:,
 *  mailto:, relative paths), whose text then shows without a link. */
export function linkTarget(raw: string, host = ""): LinkTarget | null {
  const href = raw.trim();
  if (!href) return null;
  let url: URL;
  try {
    url = new URL(href, "http://view.invalid/");
  } catch {
    return null;
  }
  const focus = url.searchParams.get("focus")?.trim();
  const relative = url.host === "view.invalid" && /^(?:\/?\?|\/$)/.test(href) === true;
  if (relative) return focus && url.pathname === "/" ? { kind: "focus", id: focus } : null;
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!/^https?:\/\//i.test(href)) return null;
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]" || (!!host && url.host === host);
  if (focus && local && url.pathname === "/") return { kind: "focus", id: focus };
  return { kind: "web", url: url.href };
}

type Delim = { ch: string; len: number; open: boolean; close: boolean; node: { t: "text"; v: string } };

function inline(src: string, ctx: Ctx): Inline[] {
  const out: Inline[] = [];
  const delims: { index: number; d: Delim }[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ t: "text", v: buf });
    buf = "";
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      const nx = src[i + 1]!;
      if (nx === "\n") {
        flush();
        out.push({ t: "br" });
        i += 2;
        continue;
      }
      if (ESCAPABLE.test(nx)) {
        buf += nx;
        i += 2;
        continue;
      }
    }
    if (ch === "\n") {
      const hard = / {2,}$/.test(buf) || ctx.breaks;
      buf = buf.replace(/ +$/, "");
      if (hard) {
        flush();
        out.push({ t: "br" });
      } else buf += " ";
      i++;
      while (src[i] === " ") i++;
      continue;
    }
    if (ch === "`") {
      const run = /^`+/.exec(src.slice(i))![0];
      const end = findRun(src, i + run.length, run);
      if (end >= 0) {
        flush();
        let v = src.slice(i + run.length, end).replace(/\n/g, " ");
        if (/^ .*[^ ].* $/.test(v)) v = v.slice(1, -1);
        out.push({ t: "code", v });
        i = end + run.length;
        continue;
      }
      buf += run;
      i += run.length;
      continue;
    }
    if (ch === "<") {
      const m = /^<(https?:\/\/[^\s<>]+)>/.exec(src.slice(i));
      const to = m ? linkTarget(m[1]!, ctx.host) : null;
      if (m && to) {
        flush();
        out.push({ t: "link", to, c: [{ t: "text", v: m[1]! }] });
        i += m[0].length;
        continue;
      }
    }
    if (ch === "[" || (ch === "!" && src[i + 1] === "[")) {
      const at = ch === "!" ? i + 1 : i;
      const link = linkAt(src, at);
      if (link) {
        flush();
        const to = linkTarget(link.href, ctx.host);
        const label = inline(link.label, ctx);
        // An image becomes a link to it, labelled with its alt text: issue text loads nothing from elsewhere.
        if (to) out.push({ t: "link", to, c: label.length ? label : [{ t: "text", v: link.href }] });
        else out.push(...label);
        i = link.end;
        continue;
      }
    }
    if ((ch === "h" || ch === "H") && (i === 0 || /[\s(*_~]/.test(src[i - 1]!))) {
      const m = URL_START.exec(src.slice(i));
      if (m) {
        let url = m[0];
        // Trailing punctuation ends the sentence, not the URL; a closing paren only when unbalanced.
        url = url.replace(/[?!.,:;*_~'"]+$/, "");
        while (url.endsWith(")") && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) url = url.slice(0, -1);
        const to = linkTarget(url, ctx.host);
        if (to) {
          flush();
          out.push({ t: "link", to, c: [{ t: "text", v: url }] });
          i += url.length;
          continue;
        }
      }
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      const run = new RegExp(`^\\${ch}+`).exec(src.slice(i))![0];
      const before = i > 0 ? src[i - 1]! : " ";
      const after = src[i + run.length] ?? " ";
      const ws = (c: string) => /\s/.test(c);
      const punct = (c: string) => /[\p{P}\p{S}]/u.test(c);
      const leftFlanking = !ws(after) && (!punct(after) || ws(before) || punct(before));
      const rightFlanking = !ws(before) && (!punct(before) || ws(after) || punct(after));
      let open = leftFlanking;
      let close = rightFlanking;
      if (ch === "_") {
        open = leftFlanking && (!rightFlanking || punct(before));
        close = rightFlanking && (!leftFlanking || punct(after));
      }
      if (ch === "~" && run.length > 2) open = close = false;
      flush();
      const node = { t: "text" as const, v: run };
      out.push(node);
      if (open || close) delims.push({ index: out.length - 1, d: { ch, len: run.length, open, close, node } });
      i += run.length;
      continue;
    }
    buf += ch;
    i++;
  }
  flush();
  return emphasis(out, delims);
}

function findRun(src: string, from: number, run: string): number {
  let j = from;
  while (j < src.length) {
    const k = src.indexOf(run, j);
    if (k < 0) return -1;
    if (src[k + run.length] !== "`" && src[k - 1] !== "`") return k;
    j = k + 1;
    while (src[j] === "`") j++;
  }
  return -1;
}

/** `[label](href)` at `i`, with nested brackets in the label and balanced parens in the href. */
function linkAt(src: string, i: number): { label: string; href: string; end: number } | null {
  let depth = 0;
  let j = i;
  for (; j < src.length; j++) {
    const c = src[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "`") {
      const run = /^`+/.exec(src.slice(j))![0];
      const end = findRun(src, j + run.length, run);
      if (end >= 0) j = end + run.length - 1;
      continue;
    }
    if (c === "[") depth++;
    else if (c === "]" && --depth === 0) break;
  }
  if (depth !== 0 || src[j + 1] !== "(") return null;
  const label = src.slice(i + 1, j);
  let k = j + 2;
  while (src[k] === " ") k++;
  let href = "";
  if (src[k] === "<") {
    const e = src.indexOf(">", k);
    if (e < 0) return null;
    href = src.slice(k + 1, e);
    k = e + 1;
  } else {
    let parens = 0;
    const s = k;
    for (; k < src.length; k++) {
      const c = src[k]!;
      if (c === "\\") {
        k++;
        continue;
      }
      if (/\s/.test(c)) break;
      if (c === "(") parens++;
      else if (c === ")") {
        if (parens === 0) break;
        parens--;
      }
    }
    href = src.slice(s, k);
  }
  // An optional title, ignored.
  const rest = /^[ ]*(?:("[^"]*"|'[^']*'|\([^)]*\))[ ]*)?\)/.exec(src.slice(k));
  if (!rest) return null;
  return { label, href: href.replace(/\\(.)/g, "$1"), end: k + rest[0].length };
}

/** Pairs the delimiter runs into strong, emphasis and strikethrough, as in CommonMark's "process emphasis" (without
 *  the rule of three). Unpaired runs stay text. */
function emphasis(nodes: Inline[], delims: { index: number; d: Delim }[]): Inline[] {
  // Work on a linked structure: each delimiter text node is a marker in `nodes`; wrap ranges as pairs are found.
  type Item = Inline | { t: "delim"; d: Delim };
  let items: Item[] = nodes.map((n, k) => {
    const d = delims.find((x) => x.index === k);
    return d ? { t: "delim" as const, d: d.d } : n;
  });
  let changed = true;
  while (changed) {
    changed = false;
    for (let c = 0; c < items.length; c++) {
      const closer = items[c]!;
      if (closer.t !== "delim" || !closer.d.close || closer.d.len === 0) continue;
      for (let o = c - 1; o >= 0; o--) {
        const opener = items[o]!;
        if (opener.t !== "delim" || !opener.d.open || opener.d.ch !== closer.d.ch || opener.d.len === 0) continue;
        let use: number;
        let t: "strong" | "em" | "del";
        if (closer.d.ch === "~") {
          if (opener.d.len !== closer.d.len) continue;
          use = opener.d.len;
          t = "del";
        } else {
          use = opener.d.len >= 2 && closer.d.len >= 2 ? 2 : 1;
          t = use === 2 ? "strong" : "em";
        }
        const inner = items.slice(o + 1, c).map(flatten);
        opener.d.len -= use;
        closer.d.len -= use;
        const wrapped: Inline = { t, c: inner };
        items = [...items.slice(0, o + 1), wrapped, ...items.slice(c)];
        changed = true;
        break;
      }
      if (changed) break;
    }
  }
  const out: Inline[] = [];
  for (const it of items) {
    const n = flatten(it);
    if (n.t === "text" && !n.v) continue;
    const last = out[out.length - 1];
    if (n.t === "text" && last?.t === "text") last.v += n.v;
    else out.push(n);
  }
  return out;

  function flatten(it: Item): Inline {
    return it.t === "delim" ? { t: "text", v: it.d.ch.repeat(it.d.len) } : it;
  }
}

// ---------------------------------------------------------------------------------------------------------- excerpt

/** The visible text of inline nodes. */
export function plainText(nodes: Inline[]): string {
  return nodes.map((n) => (n.t === "text" || n.t === "code" ? n.v : n.t === "br" ? " " : plainText(n.c))).join("");
}

/** Inline nodes cut to at most `max` visible characters, at a word where there is one past the half, with an ellipsis;
 *  formatting stays intact across the cut. */
export function truncateInline(nodes: Inline[], max: number): Inline[] {
  const text = plainText(nodes);
  if (text.length <= max) return nodes;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  let keep = (space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.–-]+$/, "").length;
  const take = (list: Inline[]): Inline[] => {
    const res: Inline[] = [];
    for (const n of list) {
      if (keep <= 0) break;
      if (n.t === "text" || n.t === "code") {
        const v = n.v.slice(0, keep);
        keep -= v.length;
        res.push({ ...n, v });
      } else if (n.t === "br") {
        keep -= 1;
        res.push(n);
      } else {
        res.push({ ...n, c: take(n.c) });
      }
    }
    return res;
  };
  const res = take(nodes);
  res.push({ t: "text", v: "…" });
  return res;
}
