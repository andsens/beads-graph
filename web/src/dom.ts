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

/** Re-renders `root` with `render` and keeps the focus in the steering field it was in (sessions update while you
 *  type), caret included. */
export function keepFocus(root: HTMLElement, render: () => void): void {
  const active = document.activeElement as HTMLElement | null;
  const inside = !!active && root.contains(active);
  const session = inside ? active?.dataset.session : undefined;
  const caret = inside && active instanceof HTMLTextAreaElement ? active.selectionStart : null;
  render();
  if (!session) return;
  const ta = root.querySelector<HTMLTextAreaElement>(`textarea[data-session="${CSS.escape(session)}"]`);
  if (!ta) return;
  ta.focus();
  if (caret !== null) ta.setSelectionRange(caret, caret);
}
