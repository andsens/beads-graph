// Rename and state by hand (aim-fal.75, Anders: "There should be the ability to manually rename a node, and change
// its state (e.g. close it)"): in the side panel, the title edits in place and the status changes to what br's
// workflow allows, closing with a reason, reopening a closed issue. Every write goes through the core into br, as the
// user (contract section 2). The title field and the close reason are the shared text input (aim-fal.74).
import { closeIssue, fetchStatusOptions, postArchive, renameIssue, reopenIssue, setIssueStatus, type StatusOptions } from "./api";
import { el } from "./dom";
import { statusLabel, titleHint } from "./edit-text";
import type { Model } from "./model";
import { textInput } from "./text-input";

/** Puts the focus in the box with that focus key (`data-draft`) once the panel shows it; compared, as keepFocus does:
 *  the keys hold a NUL. */
function focusBox(key: string, select = false): void {
  queueMicrotask(() => {
    const box = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("[data-draft]")].find((f) => f.dataset.draft === key);
    box?.focus();
    if (select) box?.select();
  });
}

type Notice = { ok: boolean; text: string };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class IssueEditor {
  /** The title field's text, per issue, while it is open */
  private titleDrafts = new Map<string, string>();
  /** A title saved and not in the graph yet, so the old one doesn't flash back */
  private pendingTitles = new Map<string, string>();
  /** The close reason's text, per issue, while the close box is open */
  private closeDrafts = new Map<string, string>();
  /** A subtree that holds open issues, waiting for the archive to be confirmed (aim-fal.83.1) */
  private archiveAsks = new Map<string, { ids: string[]; open: string[] }>();
  /** Writes on their way: `title:<id>`, `state:<id>` */
  private busy = new Set<string>();
  private notices = new Map<string, Notice>();
  private options: { id: string; model: Model; value?: StatusOptions } | undefined;

  private changed: () => void;

  constructor(changed: () => void) {
    this.changed = changed;
  }

  /** Reads what the issue's state may become, again for every new graph (a write changes the graph). */
  load(model: Model, id: string, force = false): void {
    if (!force && this.options?.id === id && this.options.model === model) return;
    const entry: { id: string; model: Model; value?: StatusOptions } = {
      id,
      model,
      value: this.options?.id === id ? this.options.value : undefined,
    };
    this.options = entry;
    void fetchStatusOptions(id).then((value) => {
      if (this.options !== entry || !value) return;
      entry.value = value;
      this.changed();
    });
  }

  /** The title as a heading that opens a field on a click (or on its pencil), the field with its count, Save and
   *  Cancel while open. */
  titleBlock(id: string, title: string): HTMLElement {
    const pending = this.pendingTitles.get(id);
    if (pending !== undefined && pending === title) this.pendingTitles.delete(id);
    const shown = this.pendingTitles.get(id) ?? title;
    const draft = this.titleDrafts.get(id);
    const notice = this.noticeOf(`title:${id}`);
    if (draft === undefined) {
      const edit = el("button", { class: "icon edit", title: "Rename", "aria-label": "Rename" }, "✎︎");
      const h = el("h2", { class: "editable", title: "Click to rename" }, el("span", {}, shown), edit);
      h.addEventListener("click", (e) => {
        if (window.getSelection()?.toString() && e.target !== edit) return; // selecting text to copy it
        this.titleDrafts.set(id, shown);
        this.notices.delete(`title:${id}`);
        this.changed();
        focusBox(`title\u0000${id}`, true);
      });
      return notice ? el("div", {}, h, notice) : h;
    }

    const saving = this.busy.has(`title:${id}`);
    const hint = titleHint(draft);
    const count = el("p", { class: `muted small title-count${hint.over ? " over" : ""}` }, hint.text);
    const stop = () => {
      this.titleDrafts.delete(id);
      this.changed();
    };
    const box = textInput({
      multiline: false,
      placeholder: "Title",
      label: "Title",
      drafts: this.titleDrafts,
      draftKey: id,
      focusKey: `title\u0000${id}`,
      button: { label: "Save", title: "Save the title in br" },
      disabled: saving,
      busyLabel: "Saving…",
      cancel: stop,
      input: (text) => {
        const h = titleHint(text);
        count.textContent = h.text;
        count.classList.toggle("over", h.over);
      },
      submit: (text) => {
        const next = text.trim();
        if (next === shown) return stop();
        this.busy.add(`title:${id}`);
        this.notices.delete(`title:${id}`);
        this.changed();
        renameIssue(id, next)
          .then(() => {
            this.titleDrafts.delete(id);
            this.pendingTitles.set(id, next);
          })
          .catch((e: unknown) => this.notices.set(`title:${id}`, { ok: false, text: `The title couldn't be saved: ${message(e)}` }))
          .finally(() => {
            this.busy.delete(`title:${id}`);
            this.changed();
          });
      },
    });
    box.field.setAttribute("maxlength", "500");
    const cancel = el("button", { class: "secondary", title: "Keep the title (Esc)" }, "Cancel");
    if (saving) cancel.setAttribute("disabled", "");
    cancel.addEventListener("click", stop);
    box.root.append(cancel);
    return el("div", { class: "rename" }, box.root, count, notice);
  }

  /** The status as a choice of what the workflow allows from here, Close… with its reason box, or Reopen on a closed
   *  issue; why it can't start when blockers keep it. */
  stateBlock(id: string, status: string, link: (id: string) => HTMLElement, archived = false): HTMLElement {
    // Options read for another status than the graph shows are on their way out: a write just changed it.
    const held = this.options?.id === id ? this.options.value : undefined;
    const opts = held?.status === status ? held : undefined;
    const busy = this.busy.has(`state:${id}`);
    const closed = status === "closed";
    const row = el("div", { class: "state-row" });

    if (closed) {
      row.append(el("span", { class: "muted small" }, "Closed."));
      if (!opts || opts.reopen) {
        const reopen = el("button", { class: "secondary", title: "Open the issue again in br" }, busy ? "Reopening…" : "Reopen");
        if (busy) reopen.setAttribute("disabled", "");
        reopen.addEventListener("click", () => this.write(id, () => reopenIssue(id), "The issue couldn't be reopened"));
        row.append(reopen);
      }
    } else {
      const select = el("select", { "aria-label": "Status", title: "Change the status in br" });
      // The status now first, then what br's workflow lets it become; an issue the core can't say anything about
      // keeps its status and nothing else.
      const choices = [status, ...(opts?.targets ?? [])];
      for (const s of choices) {
        const o = el("option", { value: s }, statusLabel(s));
        if (s === status) o.selected = true;
        select.append(o);
      }
      if (busy || choices.length < 2) select.setAttribute("disabled", "");
      select.addEventListener("change", () => {
        const to = select.value;
        if (to !== status) this.write(id, () => setIssueStatus(id, to), `The status couldn't change to ${statusLabel(to)}`);
      });
      row.append(el("label", { class: "muted small" }, "Status ", select));
      if (opts?.close && !this.closeDrafts.has(id)) {
        const close = el("button", { class: "secondary", title: "Close the issue in br, with a reason" }, "Close…");
        if (busy) close.setAttribute("disabled", "");
        close.addEventListener("click", () => {
          this.closeDrafts.set(id, "");
          this.notices.delete(`state:${id}`);
          this.changed();
          focusBox(`close\u0000${id}`);
        });
        row.append(close);
      }
    }

    // aim-fal.83.1: archive the node with its subtree; with open issues in it, a confirmation first. An archived node
    // (the archive's clean view) comes back through Unarchive at the top instead.
    if (!archived && !this.archiveAsks.has(id)) {
      const archive = el("button", { class: "secondary", title: "Take it and everything under it off the graph, into the archive" }, "Archive");
      if (busy) archive.setAttribute("disabled", "");
      archive.addEventListener("click", () => this.archive(id));
      row.append(archive);
    }

    const blockers = closed ? [] : (opts?.blockers ?? []);
    const why = blockers.length
      ? el("p", { class: "muted small" }, "Can't start while ", ...blockers.flatMap((b, i) => [i ? ", " : "", link(b)]), blockers.length > 1 ? " are open." : " is open.")
      : null;
    return el("section", { class: "state" }, row, why, this.closeBox(id, busy, closed), this.archiveBox(id, busy, link), this.noticeOf(`state:${id}`));
  }

  /** Archive: a dry run first; without open issues in the subtree it archives at once, with some it asks. */
  private archive(id: string): void {
    this.write(id, async () => {
      const tree = await postArchive(id, true, true);
      if (tree.open.length) this.archiveAsks.set(id, tree);
      else await postArchive(id, true);
    }, "It couldn't be archived");
  }

  private archiveBox(id: string, busy: boolean, link: (id: string) => HTMLElement): HTMLElement | null {
    const ask = this.archiveAsks.get(id);
    if (!ask) return null;
    const n = ask.open.length;
    const shown = ask.open.slice(0, 5);
    const text = el(
      "p",
      { class: "small" },
      `${n} of the ${ask.ids.length} issues it takes along ${n === 1 ? "is" : "are"} still open: `,
      ...shown.flatMap((o, i) => [i ? ", " : "", link(o)]),
      n > shown.length ? ` and ${n - shown.length} more` : "",
      ". Archive anyway?",
    );
    const yes = el("button", { title: "Archive it with its subtree, open issues included" }, busy ? "Archiving…" : "Archive anyway");
    const no = el("button", { class: "secondary", title: "Keep it on the graph" }, "Cancel");
    if (busy) yes.setAttribute("disabled", "");
    yes.addEventListener("click", () => this.write(id, () => postArchive(id, true).then(() => undefined), "It couldn't be archived", () => this.archiveAsks.delete(id)));
    no.addEventListener("click", () => {
      this.archiveAsks.delete(id);
      this.changed();
    });
    return el("div", { class: "archive-ask" }, text, el("div", { class: "state-row" }, yes, no));
  }

  private closeBox(id: string, busy: boolean, closed: boolean): HTMLElement | null {
    if (!this.closeDrafts.has(id) || closed) return null;
    const stop = () => {
      this.closeDrafts.delete(id);
      this.changed();
    };
    const box = textInput({
      multiline: true,
      placeholder: "Why it closes: br keeps it as the close reason",
      label: "Close reason",
      drafts: this.closeDrafts,
      draftKey: id,
      focusKey: `close\u0000${id}`,
      button: { label: "Close", title: "Close the issue in br" },
      disabled: busy,
      busyLabel: "Closing…",
      cancel: stop,
      submit: (text) => this.write(id, () => closeIssue(id, text.trim()), "The issue couldn't be closed", () => this.closeDrafts.delete(id)),
    });
    const cancel = el("button", { class: "secondary", title: "Keep it open (Esc)" }, "Cancel");
    if (busy) cancel.setAttribute("disabled", "");
    cancel.addEventListener("click", stop);
    box.root.append(cancel);
    return el("div", { class: "close-box" }, box.root);
  }

  /** One state write: the controls wait, a refusal shows in br's words, and the options are read again after. */
  private write(id: string, run: () => Promise<void>, failed: string, done?: () => void): void {
    const key = `state:${id}`;
    if (this.busy.has(key)) return;
    this.busy.add(key);
    this.notices.delete(key);
    this.changed();
    run()
      .then(() => done?.())
      .catch((e: unknown) => this.notices.set(key, { ok: false, text: `${failed}: ${message(e)}` }))
      .finally(() => {
        this.busy.delete(key);
        if (this.options?.id === id) this.load(this.options.model, id, true);
        this.changed();
      });
  }

  private noticeOf(key: string): HTMLElement | null {
    const n = this.notices.get(key);
    return n ? el("p", { class: `notice small${n.ok ? "" : " failed"}` }, n.text) : null;
  }
}
