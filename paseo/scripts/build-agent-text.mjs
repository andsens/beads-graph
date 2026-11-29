// Renders the text beads-graph gives agents from the memo store memos/agent-text.memo into the
// files that carry it: skills/filing-issues/SKILL.md, and paseo/shared/*.ts for the plugin, which
// Paseo bundles with esbuild and so loads neither Markdown nor memo stores. Needs `memo` on PATH.
//
//   node scripts/build-agent-text.mjs          writes the files (npm run agent-text)
//   node scripts/build-agent-text.mjs --check  exits 1 when a file differs from the store
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const store = fileURLToPath(new URL("memos/agent-text.memo", root));
const header =
  "Generated from memos/agent-text.memo by paseo/scripts/build-agent-text.mjs (npm run agent-text). Don't edit.";

/** What memo answers for `beads-graph.text=<value>`, without the report and scope lines. */
function text(value) {
  const notification = `beads-graph.text=${value}`;
  const answer = execFileSync("memo", ["get", `--store=${store}`, "--", notification], { encoding: "utf8" });
  const prefix = `OK\n\nSCOPE: ${notification}\n`;
  if (!answer.startsWith(prefix)) {
    throw new Error(`memo get -- '${notification}' didn't answer OK with one scope:\n${answer}`);
  }
  const body = answer.slice(prefix.length).replace(/\n$/, "");
  if (/^SCOPE: /m.test(body)) throw new Error(`memo get -- '${notification}' answered with more than one scope:\n${answer}`);
  if (!body.trim()) throw new Error(`memo get -- '${notification}' answered with no text`);
  return body;
}

const description = text("filing-issues-description");
if (description.includes("\n")) throw new Error("The description of the filing skill must be one line.");
// The skill outside Paseo also tells the session to draw the icon of an idea it files (aim-fal.46); in Paseo an
// icon agent of the plugin does that, so its copy goes without.
const frontmatter = `---\n# ${header}\nname: filing-issues\ndescription: ${description}\n---\n\n`;
const skill = `${frontmatter}${text("filing-issues")}\n\n${text("filing-icons")}\n`;
const paseoSkill = `${frontmatter}${text("filing-issues")}\n`;

const files = {
  "skills/filing-issues/SKILL.md": skill,
  "paseo/shared/filing-skill.ts": `// ${header}\nexport const FILING_SKILL = ${JSON.stringify(paseoSkill)};\n`,
  "paseo/shared/node-session-prompt.ts":
    `// ${header}\n// <id> stands for the ID of the issue.\n` +
    `export const NODE_SESSION_PROMPT = ${JSON.stringify(text("node-session"))};\n`,
};

const check = process.argv.includes("--check");
const stale = [];
for (const [path, content] of Object.entries(files)) {
  const target = new URL(path, root);
  let current = null;
  try {
    current = readFileSync(target, "utf8");
  } catch {}
  if (current === content) continue;
  if (check) stale.push(path);
  else writeFileSync(target, content);
}
if (stale.length) {
  console.error(`Differ from memos/agent-text.memo (npm run agent-text in paseo/ regenerates them): ${stale.join(", ")}`);
  process.exit(1);
}
