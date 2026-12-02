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

/** The base URL with the view parameter `me` set to the configured assignee, unless empty or the URL has one. */
export function withMe(url: string, me: string): string {
  const name = me.trim();
  if (!name) return url;
  const u = new URL(url);
  if (u.searchParams.has("me")) return url;
  u.searchParams.set("me", name);
  return u.toString();
}

/** The view's URL parameters that a Paseo screen carries as its own params (contract section 3); elevation,
 *  crossings and arch so a chat link can switch the depth trials (aim-fal.57, aim-fal.58, aim-fal.76). */
export const VIEW_PARAMS = ["scope", "repo", "id", "focus", "elevation", "crossings", "related", "arch", "lift"] as const;

/** The plugin screen that shows the view; its params are the view's URL parameters. */
export const GRAPH_SCREEN = "graph";
/** The workspace panel that shows the graph of the workspace's repository. */
export const GRAPH_PANEL = "graph";
