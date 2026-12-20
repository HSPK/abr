import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { Show, createEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import { marked } from "marked";
import type { ApplicationActions } from "../../app/contracts.ts";
import { Button, Icon } from "../../components/index.ts";
import { sanitizeMarkdownFragment, secureMarkdownLinks } from "../../shared/markdown-fragment.ts";
import type { DocumentDraft } from "./document-draft.ts";
import { canEditFormatted, FormattedBody, type BodyProps } from "./document-editor.tsx";
import { ProjectMark } from "./properties.tsx";
import "./document.css";

function MarkdownBody(props: BodyProps) {
  const draft = props.draft;
  const [writing, setWriting] = createSignal(!draft.saved() || !draft.value().markdown);
  let host!: HTMLDivElement;
  let body!: HTMLTextAreaElement;
  createEffect(() => {
    if (writing()) return;
    const fragment = sanitizeMarkdownFragment(marked.parse(draft.value().markdown, { async: false, gfm: true, breaks: true }));
    secureMarkdownLinks(fragment);
    host.replaceChildren(fragment);
  });
  function focus(at = draft.value().markdown.length) {
    setWriting(true);
    body.focus({ preventScroll: true });
    body.setSelectionRange(at, at);
  }
  props.focus(() => focus());
  function edit(event: MouseEvent) {
    if (event.target instanceof Element && event.target.closest("a") || !window.getSelection()?.isCollapsed) return;
    const caret = document.caretPositionFromPoint?.(event.clientX, event.clientY);
    const range = !caret && document.caretRangeFromPoint?.(event.clientX, event.clientY);
    const node = caret?.offsetNode ?? (range && range.startContainer);
    if (!(node instanceof Text) || !host.contains(node)) { focus(); return; }
    // Match the clicked text in source order, skipping Markdown punctuation.
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    let offset = 0;
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const raw = text.textContent ?? "";
      const start = draft.value().markdown.indexOf(raw, offset);
      if (start < 0) continue;
      if (text === node) { focus(start + (caret?.offset ?? (range ? range.startOffset : 0))); return; }
      offset = start + raw.length;
    }
    focus();
  }
  return <>
    <textarea ref={body} aria-label="Document Markdown" class="document-text" placeholder="Start writing…"
      hidden={!writing()} readOnly={props.locked} maxLength={65536} value={draft.value().markdown}
      onInput={event => draft.edit({ markdown: event.currentTarget.value }, event.isComposing)}
      onCompositionEnd={event => draft.edit({ markdown: event.currentTarget.value }, false)}
      onBlur={() => setWriting(!draft.value().markdown)} />
    <div ref={host} class="project-markdown" hidden={writing()} tabIndex={0} role="textbox" aria-label="Document body"
      aria-multiline="true" onClick={edit} onKeyDown={event => {
        if (event.target !== host || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === "Enter") { event.preventDefault(); focus(); }
        else if (event.key.length === 1) focus();
      }} />
  </>;
}

export function DocumentPage(props: {
  projectName: string; draft: DocumentDraft; close(): void; copy: ApplicationActions["copy"];
}) {
  const draft = props.draft;
  const [confirm, setConfirm] = createSignal<"delete" | "discard">();
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [leaving, setLeaving] = createSignal(false);
  const [sourceMode, setSourceMode] = createSignal(!canEditFormatted(draft.value().markdown));
  const [copyNotice, setCopyNotice] = createSignal("");
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let title!: HTMLTextAreaElement;
  let page!: HTMLElement;
  let focusBody!: () => void;
  onMount(() => (draft.saved() ? page : title).focus({ preventScroll: true }));
  onCleanup(() => clearTimeout(copyTimer));
  createEffect(on(draft.value, () => setCopyNotice("")));
  createEffect(on(draft.returnRequested, () => void back(), { defer: true }));

  function copyMarkdown() {
    const value = draft.value();
    void props.copy(`# ${value.title}\n\n${value.markdown}`, "Copied", message => {
      if (!page.isConnected || draft.value() !== value) return;
      clearTimeout(copyTimer);
      setCopyNotice(message);
      copyTimer = setTimeout(() => setCopyNotice(""), message === "Copied" ? 1800 : 5000);
    });
  }

  async function back() {
    if (leaving()) return;
    if (confirm()) { cancelConfirm(); return; }
    if (draft.error() || draft.dirty() && !draft.value().title.trim()) {
      setConfirm("discard");
      return;
    }
    setLeaving(true);
    if (await draft.flush()) props.close();
    else setLeaving(false);
  }
  function cancelConfirm() {
    draft.clearDeleteError();
    setConfirm(undefined);
    if (!draft.value().title.trim()) title.focus();
    else page.focus({ preventScroll: true });
  }
  async function accept() {
    if (confirm() === "discard") { props.close(); return; }
    setLeaving(true);
    if (await draft.flush(true)) props.close();
    else {
      setLeaving(false);
      if (!draft.deleteError()) cancelConfirm();
    }
  }
  function keyboard(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || leaving() || !(event.target instanceof Node) || !page.contains(event.target)) return;
    if (event.key === "Escape") { event.preventDefault(); void back(); }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (!confirm()) void draft.flush();
    }
  }
  return <section id="project-document" class="project-document" aria-labelledby="document-crumb"
    ref={page} tabIndex={-1} onKeyDown={keyboard}>
    <header class="panel-header project-header document-header">
      <Button class="project-inline document-back" aria-label="Close document" title={`Back to ${props.projectName}`}
        disabled={leaving()} onClick={() => void back()}>
        <Icon name="back" /><ProjectMark /><span>{props.projectName}</span>
      </Button>
      <Icon name="forward" />
      <span id="document-crumb"><Icon name="file" /><span>{draft.value().title.trim() || "Untitled"}</span></span>
      <span class="document-status" role="status">
        {copyNotice() === "Copied" ? "Copied" : draft.busy() ? "Saving…" : draft.error() ? "Not saved"
          : draft.dirty() ? "Unsaved" : draft.saved() ? "Saved" : ""}
      </span>
      <DropdownMenu modal={false} placement="bottom-end" gutter={4} open={menuOpen()} onOpenChange={setMenuOpen}>
        <DropdownMenu.Trigger class="button icon-button" aria-label="Document actions" disabled={leaving() || !!confirm()}>
          <Icon name="ellipsis" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content class="context-menu" data-kb-top-layer="">
            <Show when={!sourceMode() || canEditFormatted(draft.value().markdown)}>
              <DropdownMenu.Item class="context-item" onSelect={() => {
                setSourceMode(value => !value);
                requestAnimationFrame(() => focusBody());
              }}><Icon name="edit" />{sourceMode() ? "Edit formatted text" : "Edit Markdown source"}</DropdownMenu.Item>
            </Show>
            <DropdownMenu.Item class="context-item" onSelect={copyMarkdown}><Icon name="copy" />Copy as Markdown</DropdownMenu.Item>
            <Show when={draft.saved()}>
              <DropdownMenu.Item as="button" type="button" class="context-item document-delete" closeOnSelect={false}
                disabled={draft.busy() || draft.conflict()} onClick={() => { setMenuOpen(false); setConfirm("delete"); }}>
                <Icon name="trash" />Delete document
              </DropdownMenu.Item>
            </Show>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
    </header>
    <Show when={copyNotice() && copyNotice() !== "Copied"}>
      <div class="document-confirm" role="alert">{copyNotice()}</div>
    </Show>
    <Show when={confirm()}>{action =>
      <div class="document-confirm" role="alert">
        <span>{action() === "delete" ? draft.deleteError() || "Delete this document?" : "Discard unsaved changes?"}</span>
        <Button ref={button => queueMicrotask(() => button.focus({ preventScroll: true }))}
          class="button text-button" disabled={leaving()} onClick={cancelConfirm}>Cancel</Button>
        <Button class="button danger" disabled={leaving() || draft.busy()} onClick={() => void accept()}>
          {action() === "delete" ? draft.deleteError() ? "Retry delete" : "Delete" : "Discard"}
        </Button>
      </div>
    }</Show>
    <Show when={draft.error() && !confirm()}>
      <div class="document-confirm project-problem" role="alert">
        <span>{draft.error()}</span>
        <Show when={!draft.conflict()}>
          <Button class="button text-button" onClick={() => void draft.flush()}>Retry</Button>
        </Show>
      </div>
    </Show>
    <div class="document-scroll registry-scroll" inert={Boolean(confirm())}>
      <div class="document-content">
        <textarea ref={title} rows={1} id="document-title" aria-label="Document title" placeholder="Untitled"
          value={draft.value().title} maxLength={128} readOnly={leaving()}
          onInput={event => draft.edit({ title: event.currentTarget.value.replace(/[\r\n]+/g, " ") }, event.isComposing)}
          onCompositionEnd={event => draft.edit({ title: event.currentTarget.value }, false)}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); focusBody(); }
          }} />
        <Show when={!sourceMode()} fallback={<MarkdownBody draft={draft} locked={leaving()} focus={fn => { focusBody = fn; }} />}>
          <FormattedBody draft={draft} locked={leaving()} focus={fn => { focusBody = fn; }} showSource={() => setSourceMode(true)} />
        </Show>
      </div>
    </div>
  </section>;
}
