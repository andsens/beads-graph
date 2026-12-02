// Where nodes go (aim-fal.21): the stored layout only. Agents place nodes through the core's MCP server, the user drags
// them; the view computes no layout of its own. A node the view has no position for yet (the core gives every new
// node a spot beside its parent within moments, contract section 2) is drawn beside its parent until then.
import { unit } from "./hash";

export interface Point {
  x: number;
  y: number;
}

/** Distance from the anchor of a node drawn by the fallback rule, in layout units. */
const FALLBACK_DISTANCE = 45;

/** Where a node without a stored position is drawn for now: beside `anchor` (its parent, or the node it governs) at
 *  an angle from a hash of its ID, or near the origin without one. */
export function fallbackSpot(id: string, anchor: Point | undefined): Point {
  const a = unit(id, 5) * 2 * Math.PI;
  const at = anchor ?? { x: 0, y: 0 };
  const d = anchor ? FALLBACK_DISTANCE : 60 + unit(id, 6) * 200;
  return { x: at.x + Math.cos(a) * d, y: at.y + Math.sin(a) * d };
}
