import { type PluginWorkspaceRowBadgeItemProps, useAgents } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { NODE_LABEL } from "../shared/contracts";

/** The node an agent snapshot's label names, or null. */
export function nodeOfLabels(labels: Readonly<Record<string, string>>): string | null {
  const id = labels[NODE_LABEL]?.trim();
  return id ? id : null;
}

/**
 * The node IDs that the workspace's open agents work on, one badge each. Paseo 0.18.0 badges take
 * no press; the graph opens on a node from the Command Center.
 */
export function NodeBadges({ host, workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const groups = useAgents({
    hosts: [host.id],
    where: (agent) =>
      agent.workspaceId === workspaceId && agent.status !== "closed" && nodeOfLabels(agent.labels) !== null,
    groupBy: (agent) => nodeOfLabels(agent.labels)!,
  });
  if (groups.length === 0) return null;
  return (
    <>
      {groups.map((group) => (
        <WorkspaceRowBadge key={group.key} icon="Waypoints" label={group.key} tone="info" />
      ))}
    </>
  );
}
