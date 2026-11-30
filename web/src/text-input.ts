// One text input for every free-text box of the view (aim-fal.74): the session message box, the decision answer, the
// answer typed to a session question, Change icon, the dev note box and the Rearrange steering field.
//
// One key rule: Ctrl+Enter (Cmd+Enter on a Mac) submits a multi-line box, Enter submits a single-line field, Esc
// cancels where the caller has a cancel. The placeholder names the key the same way everywhere. A multi-line box grows
// with its text up to a cap and scrolls past it, without a resize handle or a visible scrollbar, and wraps long words
// (the overflow lessons of aim-fal.71). The submit button, when the box has one beside it, never gets pushed out. A
// draft lives in a map of the caller, keyed by `draftKey`, so a re-render keeps it; `keepFocus` (dom.ts) finds the box
// again by the same key and puts the focus and caret back.
//
// No imports: the key rule is tested under node (test/text-input.test.ts), which doesn't resolve extensionless paths.

/** What a key press in the box does. */
export type KeyAction = "submit" | "cancel" | null;

export interface KeyPress {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  /** An IME composition in progress: its Enter confirms the composition, never submits. */
  isComposing?: boolean;
}

/** The key rule. A multi-line box submits on Ctrl+Enter or Cmd+Enter, and plain or Shift+Enter makes a new line; a
 *  single-line field submits on Enter. Esc cancels only where there is a cancel. */
export function keyAction(e: KeyPress, multiline: boolean, cancellable: boolean): KeyAction {
  if (e.isComposing) return null;
  if (e.key === "Escape") return cancellable && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey ? "cancel" : null;
  if (e.key !== "Enter" || e.altKey) return null;
  if (multiline) return (e.ctrlKey || e.metaKey) && !e.shiftKey ? "submit" : null;
  return !e.ctrlKey && !e.metaKey && !e.shiftKey ? "submit" : null;
}

/** Whether the key hint names Cmd (a Mac) instead of Ctrl. */
function mac(): boolean {
  const nav = typeof navigator === "undefined" ? undefined : (navigator as Navigator & { userAgentData?: { platform?: string } });
  const platform = nav?.userAgentData?.platform || nav?.platform || "";
  return /mac|iphone|ipad/i.test(platform);
}

/** The key that submits, as the placeholders write it. */
export function submitKey(multiline: boolean, isMac = mac()): string {
  return multiline ? (isMac ? "⌘+Enter" : "Ctrl+Enter") : "Enter";
}

/** A placeholder with its key hint, written the same way in every box: "Text (Ctrl+Enter)", and with a cancel
 *  "Text (Ctrl+Enter, Esc cancels)". */
export function placeholderWithKey(text: string, multiline: boolean, cancellable: boolean, isMac = mac()): string {
  return `${text} (${submitKey(multiline, isMac)}${cancellable ? ", Esc cancels" : ""})`;
}

export interface TextInputOptions {
  /** A box of several lines that grows with its text, or a field of one line. */
  multiline: boolean;
  /** The placeholder without the key hint, which is added. */
  placeholder: string;
  /** The accessible name, when the placeholder is not enough. */
  label?: string;
  /** Lines shown when empty (multi-line; default 2) and the most it grows to before it scrolls (default 8). */
  rows?: number;
  maxRows?: number;
  /** The draft map of the caller and the key of this box in it: the box starts with the draft, every edit goes into
   *  it, and `clear` takes it out. */
  drafts?: Map<string, string>;
  draftKey?: string;
  /** What `keepFocus` finds the box by (`data-draft`), unique among the boxes on the card or the panel; defaults to
   *  `draftKey`. For a draft map keyed by issue ID shared by two kinds of box on one node. */
  focusKey?: string;
  /** The submit button beside the box: its label and tooltip. Without one, the caller places its own buttons. */
  button?: { label: string; title?: string };
  /** Busy (a submit on its way) or otherwise not taking input: box and button disabled. `busyLabel` replaces the
   *  label of the button meanwhile. */
  disabled?: boolean;
  busyLabel?: string;
  /** The submit, with the text as typed; it runs only when the box is enabled and, unless `allowEmpty`, the text has
   *  more than whitespace.
   *  The caller clears the box (`clear`) once it is done with the text. */
  submit: (text: string) => void;
  allowEmpty?: boolean;
  /** Esc: only where there is a cancel. */
  cancel?: () => void;
  /** Every edit, after the draft is stored. */
  input?: (text: string) => void;
}

export interface TextInput {
  /** The box with its button beside it (`.text-input`), or the box alone when it has no button. */
  root: HTMLElement;
  field: HTMLTextAreaElement | HTMLInputElement;
  button: HTMLButtonElement | null;
  /** Runs the submit as the key and the button do. */
  submit(): void;
  /** Empties the box and drops its draft. */
  clear(): void;
  /** Grows or shrinks a multi-line box to its text; call after the box is put in the document when its text was set
   *  while it was out of it. */
  fit(): void;
}

/** Whether the browser sizes a textarea to its content by CSS (`field-sizing: content`); otherwise `fit` does. */
function cssSizing(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");
}

export function textInput(o: TextInputOptions): TextInput {
  const multiline = o.multiline;
  const rows = Math.max(1, o.rows ?? 2);
  const maxRows = Math.max(rows, o.maxRows ?? 8);
  let field: HTMLTextAreaElement | HTMLInputElement;
  if (multiline) {
    const ta = document.createElement("textarea");
    ta.rows = rows;
    // The cap and the floor in lines, for the CSS (style.css, .text-field).
    ta.style.setProperty("--rows", String(rows));
    ta.style.setProperty("--max-rows", String(maxRows));
    field = ta;
  } else {
    const input = document.createElement("input");
    input.type = "text";
    field = input;
  }
  field.className = `text-field${multiline ? " multi" : " single"}`;
  field.placeholder = placeholderWithKey(o.placeholder, multiline, !!o.cancel);
  if (o.label) field.setAttribute("aria-label", o.label);
  const focusKey = o.focusKey ?? o.draftKey;
  if (focusKey !== undefined) field.dataset.draft = focusKey;
  field.value = (o.draftKey !== undefined ? o.drafts?.get(o.draftKey) : undefined) ?? "";
  field.disabled = !!o.disabled;

  let button: HTMLButtonElement | null = null;
  if (o.button) {
    button = document.createElement("button");
    button.type = "button";
    button.textContent = o.disabled && o.busyLabel ? o.busyLabel : o.button.label;
    if (o.button.title) button.title = o.button.title;
    button.disabled = !!o.disabled;
  }

  const fit = () => {
    if (!multiline || cssSizing() || !field.isConnected) return;
    const ta = field as HTMLTextAreaElement;
    const cs = getComputedStyle(ta);
    const line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3 || 17;
    const extra = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
    ta.style.height = "auto";
    const want = Math.min(Math.max(ta.scrollHeight + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth), rows * line + extra), maxRows * line + extra);
    ta.style.height = `${want}px`;
  };

  const submit = () => {
    if (field.disabled || (!o.allowEmpty && !field.value.trim())) return;
    o.submit(field.value);
  };
  const clear = () => {
    field.value = "";
    if (o.draftKey !== undefined) o.drafts?.delete(o.draftKey);
    fit();
  };

  field.addEventListener("input", () => {
    if (o.draftKey !== undefined) o.drafts?.set(o.draftKey, field.value);
    fit();
    o.input?.(field.value);
  });
  field.addEventListener("keydown", (e) => {
    // The graph's own keys (/, arrows, Esc closing the panel) stay out of the box.
    e.stopPropagation();
    const action = keyAction(e as KeyboardEvent, multiline, !!o.cancel);
    if (action === "submit") {
      e.preventDefault();
      submit();
    } else if (action === "cancel") {
      e.preventDefault();
      o.cancel?.();
    }
  });
  button?.addEventListener("click", submit);
  // A box built out of the document (every re-render) sizes itself once it is in.
  if (multiline && !cssSizing()) requestAnimationFrame(fit);

  const root = button ? document.createElement("div") : field;
  if (button) {
    root.className = "text-input";
    root.append(field, button);
  }
  return { root, field, button, submit, clear, fit };
}
