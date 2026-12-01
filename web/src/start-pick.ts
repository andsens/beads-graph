// The model and effort a start on a node uses (aim-fal.87), without the DOM so it can be tested.
import type { ModelCatalog, Suggest } from "./types";

/** What a start on a node sends (aim-fal.87): the model and effort picked in the side panel, else the node's
 *  suggestion. An effort the catalog doesn't list for the model is dropped, the picked one first, so the host's
 *  default for the model applies. Empty without a suggestion or a pick: the host starts on its defaults. */
export function startPick(suggest: Suggest | undefined, picked: Suggest | undefined, catalog: ModelCatalog | null): Suggest {
  const model = picked?.model ?? suggest?.model;
  const choice = catalog?.models.find((m) => m.id === (model ?? catalog.defaultModel));
  const valid = (e: string | undefined) => (e && (!choice?.efforts.length || choice.efforts.some((x) => x.id === e)) ? e : undefined);
  const effort = valid(picked?.effort) ?? valid(suggest?.effort);
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}
