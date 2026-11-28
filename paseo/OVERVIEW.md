Shows which Paseo agents work on which issue of a beads graph, and lets the graph view start, open and message them.

The bridge records the issue ID on each agent it starts, as agent metadata under `beads-graph.nodeId`, and reports every agent with that key to an embedded graph view: its title, its state (running, waiting, idle, failed or done) and the machine it runs on. From the view you can open such an agent, send it a message, or start a new agent on an issue. A new agent gets the issue ID in its metadata and a first prompt that points it at `br show <id>`.

Setup: in this plugin's settings, set the provider and model for new agents (`provider/model`) and, optionally, a session mode. Starting is offered only once a provider is set. The settings tab also has a test frame that embeds a view URL you enter.

The embedded view runs in Paseo on desktop and in the browser, not in the phone apps. Agents started without this plugin carry no issue ID and do not show on the graph. Requires Paseo 0.18.0 or later.
