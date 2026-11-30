// The words of rename and state by hand (aim-fal.75), apart from the DOM so the tests can load them.

/** The filing rule's limit on a title. A hint: a longer title is saved all the same. */
export const TITLE_LIMIT = 40;

/** The characters of a title as the filing rule counts them (surrounding whitespace off, code points). */
export function titleLength(title: string): number {
  return [...title.trim()].length;
}

/** The line under the title field: how long it is against the filing rule. */
export function titleHint(title: string): { text: string; over: boolean } {
  const n = titleLength(title);
  if (n <= TITLE_LIMIT) return { text: `${n} / ${TITLE_LIMIT}`, over: false };
  return { text: `${n} / ${TITLE_LIMIT}: titles read best at ${TITLE_LIMIT} characters or fewer`, over: true };
}

const STATUS_LABEL: Record<string, string> = { in_progress: "in progress" };

export function statusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status.replace(/_/g, " ");
}
