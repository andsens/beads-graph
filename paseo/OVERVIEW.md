Shows which Paseo agents work on which issue of a beads graph, and lets the graph view start, open and message them.

The bridge records the issue ID on each agent it starts, as the agent label `beads-graph.nodeId`, and reports every agent with that label, archived ones included, to an embedded graph view: its title, its state (running, waiting, idle, failed or done) and the machine it runs on. From the view you can open such an agent, send it a message, or start a new agent on an issue. A new agent gets the issue ID in that label and a first prompt that points it at `br show <id>`.

The graph itself comes from the beads-graph binary, which the plugin starts on the daemon machine on first use and stops with the plugin. It shows as a screen from a sidebar row (the whole graph), as a workspace tab (the graph of the repository of the workspace, from its git remote), and through the Command Center and a workspace header button. Workspace rows show the issue IDs their agents work on.

Layout: agents lay the graph out. When new issues appear, the plugin starts a placer agent that puts them in place through the core's MCP server, and the view's Reorder button starts one for the current view, a selected node or everything. Agents on nodes get that MCP server too.

Setup: the beads-graph binary, shipped with the plugin when installed through Nix, otherwise on the PATH of the daemon or set in this plugin's settings, and a br workspace it finds the way br does (BEADS_DIR, BEADS_DB, .beads), or a database path in the settings. For starting agents and placers, set the provider and model for new agents (`provider/model`) and, optionally, a session mode. Starting and Reorder are offered only once a provider is set, and new issues are placed only then. A view URL in the settings embeds a view served elsewhere instead.

The embedded view runs in Paseo on desktop and in the browser, not in the phone apps. Agents started another way show too once they carry the label, set with `paseo agent run` or `paseo agent update --label`. Requires Paseo 0.18.0 or later.
