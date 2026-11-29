// Writes shared/filing-skill.ts from skills/filing-issues/SKILL.md. Paseo bundles the plugin with
// esbuild, which loads no Markdown, so the plugin carries the skill as a string.
// tests/filing-skill.test.ts fails when the two drift apart.
import { readFileSync, writeFileSync } from "node:fs";

const source = new URL("../../skills/filing-issues/SKILL.md", import.meta.url);
const target = new URL("../shared/filing-skill.ts", import.meta.url);
const text = readFileSync(source, "utf8");
writeFileSync(
  target,
  `// Generated from skills/filing-issues/SKILL.md by scripts/build-skill.mjs (npm run skill). Don't edit.\n` +
    `export const FILING_SKILL = ${JSON.stringify(text)};\n`,
);
