/** Which nodes are labelled zoomed out, and in what order they claim room (aim-fal.25). */

/** Rank of a node among the active ones, lowest claims room first; undefined when it is not active now.
 *  Anders on aim-fal.25, 2026-11-30: waiting beats running beats an open decision; a deferred decision gets no label. */
export function activeRank(openDecision: boolean, status: string, sessionStates: readonly string[]): number | undefined {
  if (sessionStates.includes("waiting")) return 0;
  if (sessionStates.includes("running")) return 1;
  if (openDecision && status !== "closed" && status !== "deferred") return 2;
  return undefined;
}
