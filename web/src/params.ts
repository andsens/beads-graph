// The view URL of docs/contracts.md, section 3.
import type { ThemeMode } from "./types";

export interface ViewParams {
  scope: "everything" | "repo";
  repo?: string;
  focus?: string;
  theme?: ThemeMode;
  me: string;
}

export function readParams(search: string): ViewParams {
  const q = new URLSearchParams(search);
  const scope = q.get("scope") === "repo" ? "repo" : "everything";
  const theme = q.get("theme");
  return {
    scope,
    repo: q.get("repo") || undefined,
    focus: q.get("focus") || undefined,
    theme: theme === "light" || theme === "dark" ? theme : undefined,
    me: q.get("me") || "anders",
  };
}
