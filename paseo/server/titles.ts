/** An agent title for work on an issue: its title with the ID at the end, or the bare ID without a title. */
export function withId(id: string, title: string | undefined): string {
  const t = title?.trim();
  return t ? `${t} (${id})` : id;
}

export type TitleOf = (id: string) => string | undefined;

/**
 * The titles of the issues the core serves (`GET api/graph`), for naming agents. A core that
 * can't be read gives no titles, so the agents get the bare IDs.
 */
export async function issueTitles(base: string, fetcher: typeof fetch = fetch): Promise<TitleOf> {
  try {
    const res = await fetcher(new URL("api/graph", base));
    if (!res.ok) return () => undefined;
    const graph = (await res.json()) as { nodes?: { id: string; title?: string }[] };
    const titles = new Map((graph.nodes ?? []).map((n) => [n.id, n.title] as const));
    return (id) => titles.get(id) ?? undefined;
  } catch {
    return () => undefined;
  }
}
