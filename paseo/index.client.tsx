import { openExternalUrl, type PluginClientContext, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { interceptChatLinks } from "./client/chat-links";
import { GraphPanel } from "./client/graph-panel";
import { GraphScreen } from "./client/graph-screen";
import { PerWorkspace, followWorkspaces } from "./client/header-buttons";
import { openGraphs } from "./client/open-graphs";
import { NodeBadges, nodeOfLabels } from "./client/node-badge";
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

export default function contribute(client: PluginClientContext) {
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
    onSelect: ({ agent, openScreen, openPanel }) => {
      const nodeId = nodeOfLabels(agent.labels);
      if (nodeId) openScreen({ screenId: GRAPH_SCREEN, params: { focus: nodeId } });
      else openPanel(GRAPH_PANEL);
    },
  });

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
        if (target.workspaceId) client.openPanel(GRAPH_PANEL, { workspaceId: target.workspaceId });
      });
      if (outcome.kind !== "none") {
        const where = outcome.target.kind === "panel" ? `the panel of workspace ${outcome.target.workspaceId}` : "the screen";
        console.info(`[beads-graph] chat link: ${outcome.kind === "flew" ? "flew" : "revealed and flew"} ${where} to ${nodeId}`);
      }
      return outcome.kind !== "none";
    },
    openScreen: (params) => client.openScreen({ screenId: GRAPH_SCREEN, params }),
    openExternal: (href) => void openExternalUrl(href),
  })
    : () => {};

  return () => {
    stopLinks();
    stopButtons();
  };
}
