import { type PluginWorkspacePanelProps, useWorkspace } from "@getpaseo/plugin/client";
import { Loading } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { View } from "react-native";
import { GraphView } from "./graph-view";
import { useRepoOf } from "./use-view";

/**
 * The graph of the workspace's repository (scope=repo, from its git remote `origin`), or the whole
 * graph for a workspace without one. Starts from the view open in this workspace.
 */
export function GraphPanel({ theme, navigation, workspaceId }: PluginWorkspacePanelProps) {
  const directory = useWorkspace(workspaceId, (workspace) => workspace.directory);
  const repo = useRepoOf(directory);
  const params = useMemo(
    (): Record<string, string> => (repo.data ? { scope: "repo", repo: repo.data } : {}),
    [repo.data],
  );
  const startIn = useMemo(() => ({ workspaceId }), [workspaceId]);
  const place = useMemo(() => ({ kind: "panel" as const, workspaceId }), [workspaceId]);
  if (directory && repo.isPending) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
        <Loading />
      </View>
    );
  }
  return <GraphView theme={theme} navigation={navigation} params={params} startIn={startIn} place={place} />;
}
