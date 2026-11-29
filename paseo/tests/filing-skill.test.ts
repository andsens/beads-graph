import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { skillInstructions } from "../server/skill";
import { FILING_SKILL } from "../shared/filing-skill";

describe("filing skill", () => {
  it("matches skills/filing-issues/SKILL.md (npm run skill regenerates it)", () => {
    const source = readFileSync(new URL("../../skills/filing-issues/SKILL.md", import.meta.url), "utf8");
    expect(FILING_SKILL).toBe(source);
  });

  it("drops the frontmatter for the system prompt", () => {
    const text = skillInstructions();
    expect(text.startsWith("# Filing issues for beads-graph")).toBe(true);
    expect(text).not.toContain("description:");
  });
});
