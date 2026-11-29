import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The base URL of the served view (docs/contracts.md, section 2): the plugin server starts
 * `beads-graph serve` on first use and keeps it running, or answers the configured view URL.
 */
export const viewUrlRpc = defineRpc({
  name: "view.url",
  input: z.object({}),
  output: z.object({ url: z.string() }),
});

/** The repository (`owner/name`) of a directory, from its git remote `origin`; null for none. */
export const repoOfRpc = defineRpc({
  name: "view.repo",
  input: z.object({ directory: z.string().min(1) }),
  output: z.object({ repo: z.string().nullable() }),
});

/** The view's URL parameters that a Paseo screen carries as its own params (contract section 3); parallax so a
 *  chat link can try the faux depth amount (aim-e2ux). */
export const VIEW_PARAMS = ["scope", "repo", "id", "focus", "parallax"] as const;

/** The plugin screen that shows the view; its params are the view's URL parameters. */
export const GRAPH_SCREEN = "graph";
/** The workspace panel that shows the graph of the workspace's repository. */
export const GRAPH_PANEL = "graph";
