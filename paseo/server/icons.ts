import { SseParser } from "./placer";

/**
 * Project icons (aim-fal.46, aim-cxzq): the core keeps one SVG per idea (an issue at the top of a
 * tree) and lists the projects without one (`GET /api/icons`, `missing`). The bridge starts one
 * small-model agent per batch of them, with a fixed prompt; the agent makes each icon through the
 * MCP tool graph_icon_set, whose description says how an icon should look.
 */

/** How many projects one icon agent gets. */
export const ICON_BATCH = 5;

/** The first prompt of an icon agent. */
export function iconPrompt(ids: string[]): string {
  return [
    `Make the project icons of these ideas in the beads graph: ${ids.join(", ")}.`,
    "Use the beads-graph MCP server. For each idea, read what it and its children are about with layout_read and `subtree` set to its ID (the titles are enough; don't read anything else), then draw one icon for it as an SVG and choose its base colour and an accent colour that go together (the icon may use both), and set all three with graph_icon_set (`svg`, `color` and `accent`), following that tool's description. Pick colours per project that suit its subject, so neighbouring projects differ.",
    "Change nothing else: no layout, no issues. The core holds a lock for you on these ideas while you work and refuses an icon for any other. You're done when every one of these ideas has its icon.",
  ].join("\n\n");
}

export function iconTitle(ids: string[]): string {
  return `Icons (${ids.length === 1 ? ids[0] : `${ids.length} projects`})`;
}

/**
 * The first prompt of an agent that redraws one project icon on the user's request (aim-fal.60):
 * the job prompt for that idea, then the request, verbatim.
 */
export function redrawPrompt(id: string, request: string): string {
  return `${iconPrompt([id])}\n\nRedraw this idea's icon, replacing the current one, following this request: ${request.trim()}`;
}

export function redrawTitle(id: string): string {
  return `Icon redraw (${id})`;
}

/**
 * Follows a core's projects without an icon: what `GET /api/icons` lists as `missing` when it
 * connects, again 20 s after the last of a burst of `event: graph`, and every 10 minutes. Calls
 * `onMissing` with the list each time it isn't empty. Reconnects after a lost stream. Returns the
 * stop function.
 */
export function followIcons(
  base: string,
  onMissing: (ids: string[]) => void,
  log: (message: string) => void = () => {},
  fetchImpl: typeof fetch = fetch,
  quietMs = 20_000,
  repeatMs = 10 * 60_000,
): () => void {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = async () => {
    try {
      const res = await fetchImpl(new URL("api/icons", base), { signal: stop.signal });
      if (!res.ok) throw new Error(`GET api/icons: ${res.status}`);
      const body = (await res.json()) as { missing?: unknown };
      const ids = Array.isArray(body.missing) ? body.missing.filter((x): x is string => typeof x === "string") : [];
      if (ids.length) onMissing(ids);
    } catch (error) {
      if (!stop.signal.aborted) log(`listing projects without an icon: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const later = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void check().then(() => later(repeatMs)), ms);
  };
  (async () => {
    let wait = 2_000;
    while (!stop.signal.aborted) {
      try {
        await check();
        later(repeatMs);
        const events = await fetchImpl(new URL("api/events", base), { signal: stop.signal });
        if (!events.ok || !events.body) throw new Error(`GET api/events: ${events.status}`);
        wait = 2_000;
        const parser = new SseParser((event) => {
          if (event === "graph") later(quietMs);
        });
        const decoder = new TextDecoder();
        for await (const chunk of events.body as unknown as AsyncIterable<Uint8Array>) {
          parser.push(decoder.decode(chunk, { stream: true }));
        }
      } catch (error) {
        if (stop.signal.aborted) return;
        log(`following icons: ${error instanceof Error ? error.message : String(error)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      wait = Math.min(wait * 2, 60_000);
    }
  })();
  return () => {
    clearTimeout(timer);
    stop.abort();
  };
}
