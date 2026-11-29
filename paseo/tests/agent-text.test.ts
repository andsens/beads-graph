import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { skillInstructions } from "../server/skill";

describe("agent text", () => {
  it("the generated files match memos/agent-text.memo (npm run agent-text regenerates them)", () => {
    const script = fileURLToPath(new URL("../scripts/build-agent-text.mjs", import.meta.url));
    expect(() => execFileSync(process.execPath, [script, "--check"], { encoding: "utf8", stdio: "pipe" })).not.toThrow();
  });
});

describe("filing skill", () => {
  it("drops the frontmatter for the system prompt", () => {
    const text = skillInstructions();
    expect(text.startsWith("# Filing issues for beads-graph")).toBe(true);
    expect(text).not.toContain("description:");
    expect(text).not.toContain("Generated from");
  });
});
