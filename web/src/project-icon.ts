// The project icon small, beside a node in the DOM (aim-fal.48): in the search dropdown and on the
// parent line of the side panel. The images are the ones the scene decoded once
// from the core's SVG (main.ts applyIcons): an <img> on their object URL, so typing re-parses nothing.
import { el } from "./dom";
import type { Model } from "./model";

export interface IconSource {
  icons: Map<string, HTMLImageElement>;
}

/** The icon of the project `id` belongs to (its root's), or of `id` itself where it is a root. Without one (a loose
 *  root, an icon not drawn yet) an empty cell of the same size, so rows stay aligned. */
export function projectIcon(src: IconSource, model: Model, id: string): HTMLElement {
  const root = model.nodes.get(id)?.root ?? id;
  const img = src.icons.get(root);
  if (!img) return el("span", { class: "picon none", "aria-hidden": "true" });
  const title = model.nodes.get(root)?.node.title;
  return el("img", { class: "picon", src: img.src, alt: "", title: title ? `${root}: ${title}` : root, draggable: "false" });
}
