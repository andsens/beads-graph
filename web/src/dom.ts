// A small element builder for the panel and the card. Text goes in as text only.
export type Child = Node | string | null | undefined | false;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v;
    else e.setAttribute(k, v);
  }
  for (const c of children) if (c) e.append(c);
  return e;
}

/** Re-renders `root` with `render` and keeps the focus in the text box it was in (sessions update while you type),
 *  caret and selection included. A box is found again by its draft key (`data-draft`, text-input.ts). */
export function keepFocus(root: HTMLElement, render: () => void): void {
  const active = document.activeElement as HTMLElement | null;
  const inside = !!active && root.contains(active);
  const key = inside ? active?.dataset.draft : undefined;
  const box = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement ? active : null;
  const start = inside && box ? box.selectionStart : null;
  const end = inside && box ? box.selectionEnd : null;
  render();
  if (key === undefined) return;
  // Compared, not matched by a selector: the keys hold NUL separators, which CSS can't express.
  const field = [...root.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>("[data-draft]")].find((f) => f.dataset.draft === key);
  if (!field || field.disabled) return;
  field.focus();
  if (start !== null && end !== null) field.setSelectionRange(start, end);
}
