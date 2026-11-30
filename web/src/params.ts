// The view URL of docs/contracts.md, section 3. The URL is the deep link of the view: writeParams keeps scope,
// repo, id and focus in the address as you navigate, leaving the other parameters as they were.
import type { ThemeMode } from "./types";

export type Scope = "everything" | "repo" | "idea";

export interface ViewParams {
  scope: Scope;
  repo?: string;
  id?: string;
  focus?: string;
  theme?: ThemeMode;
  me: string;
  /** Trials of depth that carries meaning (aim-fal.57, aim-fal.58): `elevation=0`, `crossings=0` turn them off. */
  elevation: boolean;
  crossings: boolean;
  /** Related edges drawn at rest too, not only at the selected or hovered node (Anders, 2026-11-30: "Try it with all
   *  on."); `related=selected` brings back the aim-fal.22 behaviour. */
  relatedAll: boolean;
  /** Related edges dip under the plane in an arch (aim-fal.76), a trial: `arch=0` draws them flat on the surface. */
  arch: boolean;
  /** Blocks edges arch up over the plane (aim-fal.85), a trial: `lift=0` draws them flat on the surface. */
  lift: boolean;
}

export function readParams(search: string): ViewParams {
  const q = new URLSearchParams(search);
  const s = q.get("scope");
  const scope: Scope = s === "repo" || s === "idea" ? s : "everything";
  const theme = q.get("theme");
  return {
    scope,
    repo: q.get("repo") || undefined,
    id: q.get("id") || undefined,
    focus: q.get("focus") || undefined,
    theme: theme === "light" || theme === "dark" ? theme : undefined,
    me: q.get("me") || "anders",
    elevation: q.get("elevation") !== "0",
    crossings: q.get("crossings") !== "0",
    relatedAll: q.get("related") !== "selected",
    arch: q.get("arch") !== "0",
    lift: q.get("lift") !== "0",
  };
}

export function writeParams(p: ViewParams): void {
  const url = new URL(location.href);
  const q = url.searchParams;
  const set = (k: string, v: string | undefined) => (v ? q.set(k, v) : q.delete(k));
  set("scope", p.scope === "everything" ? undefined : p.scope);
  set("repo", p.scope === "repo" ? p.repo : undefined);
  set("id", p.scope === "idea" ? p.id : undefined);
  set("focus", p.focus);
  const next = url.toString();
  if (next !== location.href) history.replaceState(history.state, "", next);
}
