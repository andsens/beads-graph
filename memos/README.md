# Agent text

`agent-text.memo` holds the text beads-graph gives agents, as a [memo](https://github.com/secoya/agent-memos)
store:

- the rules for filing issues, which become `skills/filing-issues/SKILL.md` and the copy the Paseo
  plugin appends to system prompts (`paseo/shared/filing-skill.ts`);
- the first prompt of a session started on a node (`paseo/shared/node-session-prompt.ts`), where
  `<id>` stands for the issue ID.

Each memo has the filter `beads-graph.text=<where it goes>`; the memos of one value are joined in
the order of the file, separated by a blank line.

## Changing the text

1. Edit `agent-text.memo` (by hand, or through the memo editor integrations or MCP tools). The memos are
   txtar sections: `-- <slug>/pragmas --` for the filter, `-- <slug>/instructions --` for the text.
2. Check the store: `memo check --store=memos/agent-text.memo` and
   `memo lint --store=memos/agent-text.memo`.
3. Regenerate the files: `npm run agent-text` in `paseo/`. It runs `memo get --store=… --
   'beads-graph.text=<value>'` for each text, so it needs `memo` on `PATH`.
4. Commit the store and the generated files together. The plugin tests (`npm test` in `paseo/`)
   fail while a generated file differs from the store.

Don't edit the generated files: each says where it comes from at the top.
