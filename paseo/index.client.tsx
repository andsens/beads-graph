import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({ id: "bridge", title: "Bridge", icon: "Waypoints", Component: SettingsScreen });
  return () => {};
}
