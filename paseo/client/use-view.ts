import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { repoOfRpc, viewUrlRpc } from "../shared/view";
import { waitForPlugin } from "./wait-for-plugin";

/**
 * The served view's base URL; the plugin server starts the core on the first call. Waits while the
 * plugin server is not up yet (aim-fal.67).
 */
export function useViewBase() {
  const call = useRpc(viewUrlRpc);
  return useQuery({
    queryKey: ["beads-graph", "view-url"],
    queryFn: () => waitForPlugin(async () => (await call({})).url),
    staleTime: Infinity,
    retry: false,
  });
}

/** The repository (`owner/name`) of a directory, null for none; undefined while loading. */
export function useRepoOf(directory: string | null) {
  const call = useRpc(repoOfRpc);
  return useQuery({
    queryKey: ["beads-graph", "repo", directory],
    queryFn: () => waitForPlugin(async () => (await call({ directory: directory! })).repo),
    enabled: Boolean(directory),
    staleTime: Infinity,
  });
}
