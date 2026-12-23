import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { Show, createEffect, createMemo, createSignal, on, onMount } from "solid-js";
import type { ProjectIcon } from "../../../../src/protocol/project-colors.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { Button, Icon } from "../../components/index.ts";
import { CopyMenuItem } from "../../components/copy-button.tsx";
import { textHint } from "../../shared/text-hint.ts";
import type { DocumentDraft } from "./document-draft.ts";
import { FormattedBody, parseFormatted, renderProjectMarkdown } from "./document-editor.tsx";
import { ProjectMark } from "./identity.tsx";
import "./document.css";

function MarkdownBody(props: {
  draft: DocumentDraft; markdown(): string; startWriting: boolean; locked: boolean; focus(callback: () => void): void;
}) {
  const draft = props.draft;
  const markdown = props.markdown;
  const [writing, setWriting] = createSignal(props.startWriting || !draft.saved() || !markdown());
  let host!: HTMLDivElement;
  let body!: HTMLTextAreaElement;
  let rendered: string | undefined;
  createEffect(() => {
    if (writing() || rendered === markdown()) return;
    renderProjectMarkdown(host, markdown());
    rendered = markdown();
  });
  function focus(at = markdown().length) {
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
    const source = markdown();
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    let offset = 0;
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const raw = text.textContent ?? "";
      const start = source.indexOf(raw, offset);
      if (start < 0) continue;
      if (text === node) { focus(start + (caret?.offset ?? (range ? range.startOffset : 0))); return; }
      offset = start + raw.length;
    }
    focus();
  }
  return <>
    <textarea ref={body} aria-label="Document Markdown" class="document-text" placeholder="Start writing…"
      hidden={!writing()} readOnly={props.locked} maxLength={65536} value={markdown()}
      onInput={event => draft.edit({ markdown: event.currentTarget.value }, event.isComposing)}
      onCompositionEnd={event => draft.edit({ markdown: event.currentTarget.value }, false)}
      onBlur={() => setWriting(!markdown())} />
    <div ref={host} class="project-markdown" hidden={writing()} tabIndex={0} role="textbox" aria-label="Document body"
      aria-multiline="true" onClick={edit} onKeyDown={event => {
        if (event.target !== host || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === "Enter") { event.preventDefault(); focus(); }
        else if (event.key.length === 1) focus();
      }} />
  </>;
}

export function DocumentPage(props: {
  projectName: string; projectIcon: ProjectIcon; draft: DocumentDraft; close(): void; copy: ApplicationActions["copy"];
}) {
  const draft = props.draft;
  const [confirm, setConfirm] = createSignal<"delete" | "discard">();
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [leaving, setLeaving] = createSignal(false);
  const markdown = createMemo(() => draft.value().markdown);
  const titleText = createMemo(() => draft.value().title);
  // Reopening the menu shouldn't repeat the round trip, even for unsupported Markdown.
  let checked: { source: string; doc: ReturnType<typeof parseFormatted> } | undefined;
  function checkFormatted(source: string) {
    if (checked?.source !== source) checked = { source, doc: parseFormatted(source) };
    return checked.doc;
  }
  // null opens the source editor directly; undefined falls back to the preview.
  const [formatted, setFormatted] = createSignal<ReturnType<typeof parseFormatted> | null>(checkFormatted(markdown()));
  const available = createMemo(() => menuOpen() && !formatted() ? checkFormatted(markdown()) : undefined);
  let title!: HTMLTextAreaElement;
  let page!: HTMLElement;
  let focusBody!: () => void;
  onMount(() => (draft.saved() ? page : title).focus({ preventScroll: true }));
  createEffect(on(draft.returnRequested, () => void back(), { defer: true }));

  function copyMarkdown() {
    const value = draft.value();
    return props.copy(`# ${value.title}\n\n${value.markdown}`);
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
    ref={page} tabIndex={-1} onKeyDown={keyboard} aria-busy={draft.busy()} data-dirty={draft.dirty()}>
    <header class="panel-header project-header document-header">
      <Button class="project-inline document-back" aria-label="Close document"
        disabled={leaving()} onClick={() => void back()}>
        <Icon name="back" /><ProjectMark icon={props.projectIcon} /><span ref={textHint}>{props.projectName}</span>
      </Button>
      <Icon name="forward" />
      <span id="document-crumb"><Icon name="file" /><span>{titleText().trim() || "Untitled"}</span></span>
      <DropdownMenu modal={false} placement="bottom-end" gutter={4} open={menuOpen()} onOpenChange={setMenuOpen}>
        <DropdownMenu.Trigger class="button icon-button" aria-label="Document actions" disabled={leaving() || !!confirm()}>
          <Icon name="ellipsis" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content class="context-menu" data-kb-top-layer="">
            <Show when={formatted() || available()}>
              <DropdownMenu.Item class="context-item" onSelect={() => {
                const next = available();
                setMenuOpen(false);
                setFormatted(next ?? null);
                requestAnimationFrame(() => focusBody());
              }}><Icon name="edit" />{formatted() ? "Edit Markdown source" : "Edit formatted text"}</DropdownMenu.Item>
            </Show>
            <CopyMenuItem label="Copy as Markdown" copy={copyMarkdown} />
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
          value={titleText()} maxLength={128} readOnly={leaving()}
          onInput={event => draft.edit({ title: event.currentTarget.value.replace(/[\r\n]+/g, " ") }, event.isComposing)}
          onCompositionEnd={event => draft.edit({ title: event.currentTarget.value }, false)}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); focusBody(); }
          }} />
        <Show when={formatted()} fallback={<MarkdownBody draft={draft} markdown={markdown} startWriting={formatted() === null}
          locked={leaving()} focus={fn => { focusBody = fn; }} />}>{initial =>
          <FormattedBody label="Document body" placeholder="Start writing…" value={markdown()}
            document={{ initial: initial(), parse: checkFormatted, showSource: () => setFormatted(undefined) }}
            change={(markdown, composing) => draft.edit({ markdown }, composing)}
            locked={leaving()} focus={fn => { focusBody = fn; }} />
        }</Show>
      </div>
    </div>
  </section>;
}
