// How much a pip of the zoom bar swells under the pointer (aim-fal.89), apart from zoombar.ts so tests can load it.

/** How far to either side of the pointer the pips swell, in px: about five pips at the usual 4px pitch. Mutable for the
 *  dev control in zoombar.ts while aim-fal.89 is open. */
export const SWELL = { reach: 20 };

/** How much a pip swells, 0 to 1, at `d` px from the pointer: a cosine bump, 1 under it and 0 at SWELL.reach. */
export function swell(d: number): number {
  const t = Math.abs(d) / SWELL.reach;
  return t >= 1 ? 0 : (1 + Math.cos(Math.PI * t)) / 2;
}
