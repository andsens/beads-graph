import type { PluginHostNavigationActions, PluginHostProps, PluginScreenParams } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef } from "react";
import { Text, View } from "react-native";
import { type GraphRegistration, openGraphs } from "./open-graphs";
import { type ThemeMode, themeMode } from "./protocol";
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

/** What a surface shows while the plugin server and the core come up (aim-fal.67). */
export const STARTING = "Starting the graph…";

/** A quiet line of muted text on the surface colour. */
export function GraphMessage({ theme, text }: { theme: PluginHostProps["theme"]; text: string }) {
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foregroundMuted, padding: 16 }}>{text}</Text>
    </View>
  );
}

/**
 * The served view in a frame, wired to the host bridge. Draws nothing of the graph itself. Shows
 * "Starting the graph…" until the plugin server answers with the view URL (aim-fal.67).
 */
export function GraphView({ theme, navigation, params, startIn, place }: GraphViewProps) {
  const base = useViewBase();
  const mode = themeMode(theme.colors.surface0);
  // The theme reaches a loaded view as a message; only the first load takes it from the URL.
  const url = useMemo(
    () => (base.data ? viewUrl(base.data, params, mode) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [base.data, JSON.stringify(params)],
  );

  if (!canEmbed) return <GraphMessage theme={theme} text="The graph view embeds on desktop and in the browser only." />;
  if (base.isError) {
    return <GraphMessage theme={theme} text={base.error instanceof Error ? base.error.message : String(base.error)} />;
  }
  if (!url) return <GraphMessage theme={theme} text={STARTING} />;
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <LoadedView url={url} mode={mode} navigation={navigation} startIn={startIn} place={place} />
    </View>
  );
}

/**
 * The frame and its bridge. Mounted only once the plugin server has answered, so the sessions
 * subscription starts against a running plugin: one started before fails and stays closed.
 */
function LoadedView({
  url,
  mode,
  navigation,
  startIn,
  place,
}: Pick<GraphViewProps, "navigation" | "startIn" | "place"> & { url: string; mode: ThemeMode }) {
  const toast = useToast();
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

  return (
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
