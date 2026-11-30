// The markdown subset of issue text (aim-fal.63). Run: node --test test/ (Node 24 strips the types).
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Block, hardWrapped, type Inline, linkTarget, parse, parseInline, plainText, truncateInline } from "../src/markdown.ts";

const p = (s: string, breaks = false) => parse(s, { breaks, host: "127.0.0.1:8730" });
const txt = (v: string): Inline => ({ t: "text", v });

test("paragraphs, soft and hard breaks", () => {
  assert.deepEqual(p("one\ntwo\n\nthree"), [
    { t: "p", c: [txt("one two")] },
    { t: "p", c: [txt("three")] },
  ]);
  assert.deepEqual(p("one\ntwo", true), [{ t: "p", c: [txt("one"), { t: "br" }, txt("two")] }]);
  assert.deepEqual(p("one  \ntwo"), [{ t: "p", c: [txt("one"), { t: "br" }, txt("two")] }]);
});

test("hard-wrapped text keeps soft breaks, lines written one by one keep theirs", () => {
  assert.equal(hardWrapped("a long sentence that goes on\nand on"), true);
  assert.equal(hardWrapped("First line.\nSecond line.\n1. item"), false);
  assert.deepEqual(parse("First.\nSecond."), [{ t: "p", c: [txt("First."), { t: "br" }, txt("Second.")] }]);
});

test("headings, rules, fences", () => {
  assert.deepEqual(p("## Title ##\n---\n```ts\nconst a = 1;\n  <b>x</b>\n```"), [
    { t: "h", level: 2, c: [txt("Title")] },
    { t: "hr" },
    { t: "code", lang: "ts", v: "const a = 1;\n  <b>x</b>" },
  ]);
  // An unclosed fence runs to the end.
  assert.deepEqual(p("~~~\nx"), [{ t: "code", lang: "", v: "x" }]);
});

test("lists: nesting, tasks, ordered start, tight and loose, interrupting a paragraph", () => {
  const b = p("Steps:\n- [ ] open\n- [x] done\n  - nested\n3. three\n4. four");
  assert.equal(b.length, 3);
  assert.deepEqual(b[0], { t: "p", c: [txt("Steps:")] });
  const ul = b[1] as Extract<Block, { t: "list" }>;
  assert.equal(ul.ordered, false);
  assert.equal(ul.tight, true);
  assert.equal(ul.items[0]!.task, false);
  assert.equal(ul.items[1]!.task, true);
  assert.equal(ul.items[1]!.c[1]!.t, "list");
  const ol = b[2] as Extract<Block, { t: "list" }>;
  assert.equal(ol.ordered, true);
  assert.equal(ol.start, 3);
  assert.equal(ol.items.length, 2);
  assert.equal((p("- a\n\n- b")[0] as Extract<Block, { t: "list" }>).tight, false);
  // A lazy continuation line stays in its item.
  const lazy = p("- an item\ncontinued")[0] as Extract<Block, { t: "list" }>;
  assert.deepEqual(lazy.items[0]!.c, [{ t: "p", c: [txt("an item continued")] }]);
});

test("blockquotes and tables", () => {
  assert.deepEqual(p("> quoted\n> more"), [{ t: "quote", c: [{ t: "p", c: [txt("quoted more")] }] }]);
  assert.deepEqual(p("| a | b |\n|:--|--:|\n| `x|y` | 2 |\n| 3 |"), [
    {
      t: "table",
      align: ["left", "right"],
      head: [[txt("a")], [txt("b")]],
      rows: [
        [[{ t: "code", v: "x|y" }], [txt("2")]],
        [[txt("3")], []],
      ],
    },
  ]);
});

test("emphasis, strong, strikethrough, code, escapes", () => {
  assert.deepEqual(parseInline("**bold** and *em* and ~~gone~~ and `a*b*`"), [
    { t: "strong", c: [txt("bold")] },
    txt(" and "),
    { t: "em", c: [txt("em")] },
    txt(" and "),
    { t: "del", c: [txt("gone")] },
    txt(" and "),
    { t: "code", v: "a*b*" },
  ]);
  assert.deepEqual(parseInline("***both***"), [{ t: "em", c: [{ t: "strong", c: [txt("both")] }] }]);
  assert.deepEqual(parseInline("snake_case_name and 2 * 3 * 4"), [txt("snake_case_name and 2 * 3 * 4")]);
  assert.deepEqual(parseInline("\\*not\\* **open"), [txt("*not* **open")]);
});

test("raw HTML stays text", () => {
  assert.deepEqual(parseInline("<script>alert(1)</script> <img src=x onerror=y>"), [txt("<script>alert(1)</script> <img src=x onerror=y>")]);
});

test("links: http(s) only, deep links of the view fly", () => {
  assert.deepEqual(linkTarget("https://example.com/a?b=1"), { kind: "web", url: "https://example.com/a?b=1" });
  assert.equal(linkTarget("javascript:alert(1)"), null);
  assert.equal(linkTarget(" JavaScript:alert(1)"), null);
  assert.equal(linkTarget("data:text/html,<b>x</b>"), null);
  assert.equal(linkTarget("file:///etc/passwd"), null);
  assert.equal(linkTarget("//evil.example/x"), null);
  assert.equal(linkTarget("../x"), null);
  assert.deepEqual(linkTarget("?focus=aim-fal.5"), { kind: "focus", id: "aim-fal.5" });
  assert.deepEqual(linkTarget("/?scope=idea&focus=aim-fal.5"), { kind: "focus", id: "aim-fal.5" });
  assert.deepEqual(linkTarget("http://127.0.0.1:8730/?focus=aim-fal.5"), { kind: "focus", id: "aim-fal.5" });
  assert.deepEqual(linkTarget("http://view.host:9/?focus=x", "view.host:9"), { kind: "focus", id: "x" });
  assert.deepEqual(linkTarget("https://example.com/?focus=x"), { kind: "web", url: "https://example.com/?focus=x" });

  assert.deepEqual(parseInline("[the view](http://127.0.0.1:8730/?focus=aim-fal.5) [bad](javascript:alert(1))"), [
    { t: "link", to: { kind: "focus", id: "aim-fal.5" }, c: [txt("the view")] },
    txt(" bad"),
  ]);
  assert.deepEqual(parseInline("see https://example.com/x_(y). Or <https://a.b/c>"), [
    txt("see "),
    { t: "link", to: { kind: "web", url: "https://example.com/x_(y)" }, c: [txt("https://example.com/x_(y)")] },
    txt(". Or "),
    { t: "link", to: { kind: "web", url: "https://a.b/c" }, c: [txt("https://a.b/c")] },
  ]);
  // Images load nothing: a link to the image, labelled with its alt text.
  assert.deepEqual(parseInline("![alt](https://x.y/i.png)"), [{ t: "link", to: { kind: "web", url: "https://x.y/i.png" }, c: [txt("alt")] }]);
});

test("the card excerpt cuts on visible text and keeps formatting intact", () => {
  const nodes = parseInline("A **bold claim** with `code` and a [link](https://example.com) that runs on");
  const cut = truncateInline(nodes, 30);
  assert.equal(plainText(cut), "A bold claim with code and a…");
  assert.equal(cut[1]!.t, "strong");
  assert.deepEqual(truncateInline(nodes, 500), nodes);
});

test("deep nesting stops at a limit instead of overflowing the stack", () => {
  assert.doesNotThrow(() => parse("- ".repeat(5000) + "x"));
  assert.doesNotThrow(() => parse("> ".repeat(5000) + "x"));
});
