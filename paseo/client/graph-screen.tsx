import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { GraphView } from "./graph-view";

const PLACE = { kind: "screen" } as const;

/**
 * The view as a full screen. Its params are the view's URL parameters, so a screen link
 * (`openScreen({ screenId: "graph", params: { scope: "idea", id } })`) is a deep link into the graph.
 */
export function GraphScreen({ theme, navigation, params }: PluginScreenProps) {
  return <GraphView theme={theme} navigation={navigation} params={params} startIn={null} place={PLACE} />;
}
