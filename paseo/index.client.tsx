import { openExternalUrl, type PluginClientContext, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { interceptChatLinks } from "./client/chat-links";
import { GraphPanel } from "./client/graph-panel";
import { GraphScreen } from "./client/graph-screen";
import { PerWorkspace, followWorkspaces } from "./client/header-buttons";
import { type FlyOutcome, openGraphs, showNode } from "./client/open-graphs";
import { NodeBadges } from "./client/node-badge";
import { SessionPills, followAgents, nodeOfLabels } from "./client/session-pills";
import { SettingsScreen } from "./client/settings-screen";
import { canEmbed } from "./client/web";
import { viewTitle } from "./client/view-url";
import { waitForPlugin } from "./client/wait-for-plugin";
import { GRAPH_PANEL, GRAPH_SCREEN, viewUrlRpc } from "./shared/view";

const ICON = "Waypoints";

function GraphItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon={ICON}
      active={currentScreen?.screenId === GRAPH_SCREEN && Object.keys(currentScreen.params).length === 0}
      onPress={() => openScreen({ screenId: GRAPH_SCREEN })}
    />
  );
}

function describe(outcome: FlyOutcome): string | null {
  if (outcome.kind === "none") return null;
  const where = outcome.target.kind === "panel" ? `the panel of workspace ${outcome.target.workspaceId}` : "the screen";
  return `${outcome.kind === "flew" ? "flew" : "revealed and flew"} ${where}`;
}

export default function contribute(client: PluginClientContext) {
  const openGraphPanel = (workspaceId: string) => client.openPanel(GRAPH_PANEL, { workspaceId });
  const openNodeScreen = (nodeId: string) => client.openScreen({ screenId: GRAPH_SCREEN, params: { focus: nodeId } });
  // Flies the graph open in this window to the node, else opens the screen on it; the node's panel opens on arrival.
  const showOnGraph = (nodeId: string, why: string) => {
    const done = describe(showNode(openGraphs, nodeId, { openPanel: openGraphPanel, openScreen: openNodeScreen }));
    console.info(`[beads-graph] ${why}: ${done ?? "opened the screen"} to ${nodeId}`);
  };

  client.addSettingsScreen({ id: "bridge", title: "Bridge", icon: ICON, Component: SettingsScreen });
  client.addScreen({ id: GRAPH_SCREEN, title: viewTitle, Component: GraphScreen });
  client.addSidebarHeaderItem({ id: GRAPH_SCREEN, title: "Beads graph", Component: GraphItem });
  client.addWorkspacePanel({ id: GRAPH_PANEL, title: "Graph", icon: ICON, Component: GraphPanel });
  client.addWorkspaceRowBadgeItem?.({ id: "node", title: "Beads node", icon: ICON, Component: NodeBadges });

  client.addCommandCenterItem({
    id: "open-graph",
    title: "Beads graph: everything",
    icon: ICON,
    keywords: ["beads", "br", "issues"],
    context: "global",
    onSelect: ({ openScreen }) => openScreen({ screenId: GRAPH_SCREEN }),
  });
  client.addCommandCenterItem({
    id: "open-project-graph",
    title: "Beads graph: this project",
    icon: ICON,
    keywords: ["beads", "br", "issues"],
    context: "workspace",
    onSelect: ({ openPanel }) => openPanel(GRAPH_PANEL),
  });
  client.addCommandCenterItem({
    id: "open-agent-node",
    title: "Beads graph: this agent's node",
    icon: ICON,
    keywords: ["beads", "br", "issue", "node"],
    context: "agent",
    onSelect: ({ agent, openPanel }) => {
      const nodeId = nodeOfLabels(agent.labels);
      if (nodeId) showOnGraph(nodeId, "command center");
      else openPanel(GRAPH_PANEL);
    },
  });

  // A "Show on graph" pill above the composer of each session on a node (aim-fal.64).
  const pills = new SessionPills(({ agentId, workspaceId, nodeId }) => {
    const registration = client.addComposerPill({
      id: "show-on-graph",
      workspaceId,
      agentId,
      button: {
        title: `Show ${nodeId} on the graph`,
        label: "Show on graph",
        icon: ICON,
        behavior: { kind: "action", onPress: () => showOnGraph(nodeId, "session pill") },
      },
    });
    return () => registration.remove();
  });
  const stopPills = followAgents(client.paseo, pills, (error) =>
    console.error("[beads-graph] watching agents failed:", error),
  );

  const buttons = new PerWorkspace((workspaceId) => {
    const registration = client.addHeaderButton({
      id: "graph",
      workspaceId,
      button: {
        title: "Beads graph",
        icon: ICON,
        behavior: { kind: "action", onPress: () => client.openPanel(GRAPH_PANEL, { workspaceId }) },
      },
    });
    return () => registration.remove();
  });
  const stopButtons = followWorkspaces(client.paseo, buttons, (error) =>
    console.error("[beads-graph] watching workspaces failed:", error),
  );

  // Links to the view in an agent's message fly an open graph, else open the screen (aim-fal.5).
  let base: Promise<string> | null = null;
  const stopLinks = canEmbed
    ? interceptChatLinks({
    viewBase: () => {
      base ??= waitForPlugin(() => client.rpc(viewUrlRpc, {})).then(
        ({ url }) => url,
        (error: unknown) => {
          base = null;
          throw error;
        },
      );
      return base;
    },
    flyOpenGraph: (nodeId) => {
      const outcome = openGraphs.fly(nodeId, (target) => {
        if (target.workspaceId) openGraphPanel(target.workspaceId);
      });
      const done = describe(outcome);
      if (done) console.info(`[beads-graph] chat link: ${done} to ${nodeId}`);
      return done !== null;
    },
    openScreen: (params) => client.openScreen({ screenId: GRAPH_SCREEN, params }),
    openExternal: (href) => void openExternalUrl(href),
  })
    : () => {};

  return () => {
    stopLinks();
    stopPills();
    stopButtons();
  };
}
