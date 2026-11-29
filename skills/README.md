# Skills

`filing-issues/SKILL.md` tells agents how to title and describe the beads issues they create, so
the graph stays readable: short titles, a one-line summary first, decisions titled with the
decision. Every agent that files issues in a store you view with beads-graph should have it.

The file is an [Agent Skill](https://agentskills.io): a directory with a `SKILL.md` whose
frontmatter gives its `name` and a `description` that says when to use it.

## Loading it

- Paseo: the beads-graph plugin appends the skill to the system prompt of every interactive agent
  it opens, so there is nothing to install. The plugin setting Skill for filing issues (on by
  default) turns this off; agents that are already open keep what they started with until they
  next open. Paseo passes plugin instructions on to the Claude,
  Codex, OpenCode, Pi and OMP providers and to providers that plugins add; the ACP providers
  (Copilot, Cursor, Kimi, Kiro, Trae and generic ACP agents) take no system prompt from Paseo 0.18.0
  and don't get it. Load it there the way the harness behind the provider loads skills.
- Claude Code: copy or symlink the directory to `~/.claude/skills/filing-issues` for all your
  projects, or to `.claude/skills/filing-issues` in the repository that holds the store.
- A harness that reads Agent Skills: put `filing-issues/` where it looks for skills.
- Any other harness: paste the body of `SKILL.md` (everything below the frontmatter) into its
  system prompt or project instructions, such as `AGENTS.md`.

## Changing it

Edit `filing-issues/SKILL.md`, then run `npm run skill` in `paseo/`: the plugin is bundled without
access to Markdown files, so it carries a copy in `paseo/shared/filing-skill.ts`. The plugin's tests
fail while the two differ.
