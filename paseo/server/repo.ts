/**
 * `owner/name` from a git remote URL (`git@host:owner/name.git`, `https://host/owner/name`,
 * `ssh://git@host/owner/name.git`), as the `repo` of contract sections 2 and 3; null when the URL
 * has no two path segments.
 */
export function repoFromRemote(remote: string): string | null {
  const url = remote.trim();
  if (!url) return null;
  let path: string;
  const scp = /^[^/@:]+@[^/:]+:(.+)$/.exec(url);
  if (scp) path = scp[1]!;
  else {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/i.exec(url);
    if (!withScheme) return null;
    path = withScheme[1]!;
  }
  const segments = path.replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter(Boolean);
  if (segments.length < 2) return null;
  return segments.slice(-2).join("/");
}
