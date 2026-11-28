// FNV-1a over the issue ID: the same offsets on every machine and every reload.
export function hash32(s: string, salt = 0): number {
  let h = 0x811c9dc5 ^ salt;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // Final avalanche so neighbouring IDs (aim-fal.1, aim-fal.2) spread out.
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  return h >>> 0;
}

/** A deterministic number in [0, 1) for this ID and salt. */
export function unit(s: string, salt = 0): number {
  return hash32(s, salt) / 4294967296;
}
