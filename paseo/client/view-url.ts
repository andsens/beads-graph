import type { PluginScreenParams } from "@getpaseo/plugin/client";
import { VIEW_PARAMS } from "../shared/view";
import type { ThemeMode } from "./protocol";

/** The view parameters (contract section 3) among a screen's params, the rest dropped. */
export function viewParams(params: PluginScreenParams): PluginScreenParams {
  const picked: PluginScreenParams = {};
  for (const key of VIEW_PARAMS) {
    const value = params[key]?.trim();
    if (value) picked[key] = value;
  }
  return picked;
}

/**
 * The URL a frame embeds: the served view's base URL with the view parameters and Paseo's theme.
 * View parameters in the base URL (a configured one) are defaults: the surface's own replace them
 * all when it brings any.
 */
export function viewUrl(base: string, params: PluginScreenParams, theme: ThemeMode): string {
  const [withoutHash] = base.split("#", 1) as [string];
  const [path, query = ""] = withoutHash.split("?", 2) as [string, string?];
  const search = new URLSearchParams(query);
  const picked = viewParams(params);
  if (Object.keys(picked).length) for (const key of VIEW_PARAMS) search.delete(key);
  for (const [key, value] of Object.entries(picked)) search.set(key, value);
  search.set("theme", theme);
  return `${path}?${search.toString()}`;
}

/** A screen title for the view's params. */
export function viewTitle(params: PluginScreenParams): string {
  const { scope, repo, id, focus } = viewParams(params);
  const what = scope === "repo" && repo ? repo : scope === "idea" && id ? id : "Beads graph";
  return focus && focus !== id ? `${what} · ${focus}` : what;
}
