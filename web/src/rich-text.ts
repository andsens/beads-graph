// Issue text as DOM (aim-fal.63): the tree of `markdown.ts` built with createElement and text nodes, never HTML. Web
// links open in a new tab; deep links of the view (`?focus=ID`) fly to their node within it.
import { type Block, type Inline, parse, parseInline, type LinkTarget, plainText, truncateInline } from "./markdown";

export interface RichTextOptions {
  /** A deep link to a node was clicked. */
  focus(id: string): void;
  /** The title a deep link shows on hover (the node title), if any. */
  titleOf?(id: string): string | undefined;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, children: (Node | string)[] = []): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...children);
  return e;
}

function link(to: LinkTarget, children: Node[], opts: RichTextOptions): HTMLElement {
  const a = h("a", "md-link", children);
  if (to.kind === "web") {
    a.href = to.url;
    a.target = "_blank";
    a.rel = "noopener noreferrer nofollow";
    a.title = to.url;
    return a;
  }
  const q = new URLSearchParams(location.search);
  q.set("focus", to.id);
  a.href = `?${q}`;
  a.classList.add("md-focus");
  const title = opts.titleOf?.(to.id);
  a.title = title ? `${to.id}: ${title}` : to.id;
  a.addEventListener("click", (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    opts.focus(to.id);
  });
  return a;
}

export function inlineNodes(nodes: Inline[], opts: RichTextOptions): Node[] {
  return nodes.map((n): Node => {
    switch (n.t) {
      case "text":
        return document.createTextNode(n.v);
      case "code":
        return h("code", undefined, [n.v]);
      case "br":
        return document.createElement("br");
      case "strong":
        return h("strong", undefined, inlineNodes(n.c, opts));
      case "em":
        return h("em", undefined, inlineNodes(n.c, opts));
      case "del":
        return h("del", undefined, inlineNodes(n.c, opts));
      case "link":
        return link(n.to, inlineNodes(n.c, opts), opts);
    }
  });
}

function blockNodes(blocks: Block[], opts: RichTextOptions, tight = false): Node[] {
  const out: Node[] = [];
  for (const b of blocks) {
    switch (b.t) {
      case "p":
        // A tight list item holds its text without a paragraph around it.
        if (tight) out.push(...inlineNodes(b.c, opts));
        else out.push(h("p", undefined, inlineNodes(b.c, opts)));
        break;
      case "h":
        out.push(h(`h${Math.min(6, b.level + 3)}` as "h4", `md-h${b.level}`, inlineNodes(b.c, opts)));
        break;
      case "code": {
        const code = h("code", undefined, [b.v]);
        if (b.lang) code.dataset.lang = b.lang;
        out.push(h("pre", undefined, [code]));
        break;
      }
      case "quote":
        out.push(h("blockquote", undefined, blockNodes(b.c, opts)));
        break;
      case "hr":
        out.push(document.createElement("hr"));
        break;
      case "list": {
        const list = h(b.ordered ? "ol" : "ul", b.items.some((i) => i.task !== undefined) ? "md-tasks" : undefined);
        if (b.ordered && b.start !== 1) list.setAttribute("start", String(b.start));
        for (const item of b.items) {
          const li = h("li");
          // Blocks after the first in a tight item (a nested list) stay blocks.
          const body = blockNodes(item.c, opts, b.tight);
          if (item.task !== undefined) {
            li.className = item.task ? "task done" : "task";
            const box = document.createElement("input");
            box.type = "checkbox";
            box.disabled = true;
            box.checked = item.task;
            box.setAttribute("aria-label", item.task ? "done" : "open");
            li.append(box, h("span", undefined, body));
          } else li.append(...body);
          list.append(li);
        }
        out.push(list);
        break;
      }
      case "table": {
        const row = (cells: Inline[][], tag: "th" | "td") =>
          h(
            "tr",
            undefined,
            cells.map((c, k) => {
              const cell = h(tag, undefined, inlineNodes(c, opts));
              if (b.align[k]) cell.style.textAlign = b.align[k]!;
              return cell;
            }),
          );
        const table = h("table", undefined, [h("thead", undefined, [row(b.head, "th")]), h("tbody", undefined, b.rows.map((r) => row(r, "td")))]);
        out.push(h("div", "md-table", [table]));
        break;
      }
    }
  }
  return out;
}

/** Markdown text as a block of DOM nodes, in a `div.md`. */
export function richText(text: string, opts: RichTextOptions): HTMLElement {
  return h("div", "md", blockNodes(parse(text, { host: location.host }), opts));
}

/** The first paragraph of a description as inline markdown, for the card: block markers dropped, whitespace folded,
 *  at most `max` visible characters, cut at a word. A paragraph that opens with the title loses it: the node already
 *  shows the title. Null when there is nothing to show. */
export function summaryNodes(description: string | undefined, title: string, max: number, opts: RichTextOptions): Node[] | null {
  const lines = (description ?? "").replace(/\r\n?/g, "\n").trim().split(/\n[ \t]*\n/)[0]?.split("\n") ?? [];
  let first = lines
    .filter((l) => !/^ {0,3}(?:`{3,}|~{3,})/.test(l))
    .map((l) => l.replace(/^ {0,3}(?:#{1,6}[ ]+|>[ ]?|(?:[-*+]|\d{1,9}[.)])[ ]+(?:\[[ xX]\][ ]+)?)/, ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const t = title.replace(/\s+/g, " ").trim();
  if (t && first.toLowerCase().startsWith(t.toLowerCase())) {
    const rest = first.slice(t.length).replace(/^[\s:;,.–-]+/, "");
    first = rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : "";
  }
  const nodes = truncateInline(parseInline(first, { host: location.host }), max);
  if (!plainText(nodes).trim()) return null;
  return inlineNodes(nodes, opts);
}
