import type { PluginHostNavigationActions, PluginHostProps, PluginScreenParams } from "@getpaseo/plugin/client";
import { Loading, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef } from "react";
import { Text, View } from "react-native";
import { type GraphRegistration, openGraphs } from "./open-graphs";
import { themeMode } from "./protocol";
import { useHostBridge } from "./use-host-bridge";
import { useViewBase } from "./use-view";
import { viewUrl } from "./view-url";
import { EmbeddedView, canEmbed } from "./web";

export interface GraphViewProps {
  theme: PluginHostProps["theme"];
  navigation?: Pick<PluginHostNavigationActions, "openAgent">;
  /** View parameters (contract section 3). */
  params: PluginScreenParams;
  /** Where a start from the view opens its agent; null offers no start. */
  startIn: { workspaceId?: string; cwd?: string } | null;
  /** Where the view is, for chat links that fly an open graph (aim-fal.5). */
  place: { kind: "panel"; workspaceId: string } | { kind: "screen" };
}

/** The served view in a frame, wired to the host bridge. Draws nothing of the graph itself. */
export function GraphView({ theme, navigation, params, startIn, place }: GraphViewProps) {
  const toast = useToast();
  const base = useViewBase();
  const mode = themeMode(theme.colors.surface0);
  const openAgent = useMemo(
    () => (navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined),
    [navigation],
  );
  const host = useHostBridge({
    openAgent,
    startIn,
    theme: mode,
    onError: (error) =>
      toast.show(error instanceof Error ? error.message : String(error), { variant: "error" }),
  });
  // Open graphs fly to a node when a chat link points at it.
  const shown = useRef<(() => boolean) | null>(null);
  const registration = useRef<GraphRegistration | null>(null);
  const bridge = host.bridge;
  const workspaceId = place.kind === "panel" ? place.workspaceId : undefined;
  useEffect(() => {
    if (!canEmbed) return;
    const added = openGraphs.add({
      kind: place.kind,
      workspaceId,
      shown: () => shown.current?.() ?? false,
      focus: (nodeId) => bridge.focus(nodeId),
    });
    registration.current = added;
    return () => {
      added.remove();
      registration.current = null;
    };
  }, [bridge, place.kind, workspaceId]);

  // The theme reaches a loaded view as a message; only the first load takes it from the URL.
  const url = useMemo(
    () => (base.data ? viewUrl(base.data, params, mode) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [base.data, JSON.stringify(params)],
  );

  const message = (text: string) => (
    <Text style={{ color: theme.colors.foregroundMuted, padding: 16 }}>{text}</Text>
  );
  let body;
  if (!canEmbed) body = message("The graph view embeds on desktop and in the browser only.");
  else if (base.isError) body = message(base.error instanceof Error ? base.error.message : String(base.error));
  else if (!url) body = <Loading />;
  else {
    body = (
      <EmbeddedView
        url={url}
        onMessage={host.onMessage}
        onPoster={host.onPoster}
        onShown={(fn) => {
          shown.current = fn;
        }}
        onUsed={() => registration.current?.used()}
      />
    );
  }
  return <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>{body}</View>;
}
