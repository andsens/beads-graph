import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { repoOfRpc, viewUrlRpc } from "../shared/view";

/** The served view's base URL; the plugin server starts the core on the first call. */
export function useViewBase() {
  const call = useRpc(viewUrlRpc);
  return useQuery({
    queryKey: ["beads-graph", "view-url"],
    queryFn: async () => (await call({})).url,
    staleTime: Infinity,
    retry: false,
  });
}

/** The repository (`owner/name`) of a directory, null for none; undefined while loading. */
export function useRepoOf(directory: string | null) {
  const call = useRpc(repoOfRpc);
  return useQuery({
    queryKey: ["beads-graph", "repo", directory],
    queryFn: async () => (await call({ directory: directory! })).repo,
    enabled: Boolean(directory),
    staleTime: Infinity,
  });
}
