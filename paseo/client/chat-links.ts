import type { PluginScreenParams } from "@getpaseo/plugin/client";
import { VIEW_PARAMS } from "../shared/view";
import { viewParams } from "./view-url";

// This plugin typechecks without the DOM library. Declare only what this module uses.
interface AnchorLike {
  getAttribute(name: string): string | null;
}
interface ClickEventLike {
  readonly button: number;
  readonly target: unknown;
  preventDefault(): void;
  stopImmediatePropagation(): void;
}
declare const window: {
  addEventListener(type: "click", listener: (event: ClickEventLike) => void, capture: boolean): void;
  removeEventListener(type: "click", listener: (event: ClickEventLike) => void, capture: boolean): void;
};

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

function parse(href: string): URL | null {
  try {
    return new URL(href);
  } catch {
    return null;
  }
}

/**
 * The view parameters of a link to a served view (`http://127.0.0.1:<port>/?focus=<id>`, any of
 * scope, repo, id, focus): an http link to a loopback address at `/` with at least one view
 * parameter. Null for any other link. Which view it points at is not checked here.
 */
export function graphLinkParams(href: string): PluginScreenParams | null {
  const url = parse(href);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return null;
  if (!LOOPBACK.has(url.hostname) || url.pathname !== "/") return null;
  const params: PluginScreenParams = {};
  for (const key of VIEW_PARAMS) {
    const value = url.searchParams.get(key);
    if (value !== null) params[key] = value;
  }
  const picked = viewParams(params);
  return Object.keys(picked).length ? picked : null;
}

/** True when the link points at the view served at `base` (same origin). */
export function sameView(href: string, base: string): boolean {
  const a = parse(href);
  const b = parse(base);
  return Boolean(a && b && a.origin === b.origin);
}

function anchorOf(target: unknown): AnchorLike | null {
  const closest = (target as { closest?: (selector: string) => unknown } | null)?.closest;
  if (typeof closest !== "function") return null;
  const found = closest.call(target, "a[href]") as AnchorLike | null;
  return found && typeof found.getAttribute === "function" ? found : null;
}

export interface ChatLinkHandlers {
  /** The base URL of the view this plugin shows. */
  viewBase(): Promise<string>;
  /** Flies a graph already open to the node; false when none is open. */
  flyOpenGraph(nodeId: string): boolean;
  openScreen(params: PluginScreenParams): void;
  openExternal(href: string): void;
}

/**
 * Opens links to the view in the plugin instead of the browser: a click on a link that
 * `graphLinkParams` accepts, anywhere in the app (an agent's message in the chat), that points at
 * this plugin's view flies a graph already open to the link's `focus` (the panel beside the chat),
 * and opens the screen with the link's parameters when no graph is open or the link has no
 * `focus`. A link to another view goes to the browser. Paseo 0.18.0 has no contribution for chat links, so this listens for clicks on the
 * window before the app does: web and desktop only (callers check `canEmbed`). Returns the cleanup.
 */
export function interceptChatLinks(handlers: ChatLinkHandlers): () => void {
  const listener = (event: ClickEventLike) => {
    if (event.button !== 0) return;
    const href = anchorOf(event.target)?.getAttribute("href");
    const params = href ? graphLinkParams(href) : null;
    if (!href || !params) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    handlers.viewBase().then(
      (base) => {
        if (!sameView(href, base)) handlers.openExternal(href);
        else if (!params.focus || !handlers.flyOpenGraph(params.focus)) handlers.openScreen(params);
      },
      () => handlers.openExternal(href),
    );
  };
  window.addEventListener("click", listener, true);
  return () => window.removeEventListener("click", listener, true);
}
