import { FILING_SKILL } from "../shared/filing-skill";

/** The skill without its frontmatter, as instructions for an agent's system prompt. */
export function skillInstructions(skill: string = FILING_SKILL): string {
  return skill.replace(/^---\n[\s\S]*?\n---\n+/, "").trim();
}
