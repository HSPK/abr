import { Show, createEffect, createSignal, on, type JSX } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { fileName } from "./file-model.ts";
import type { FileUploader } from "./file-upload.ts";

export function createUploadPicker(upload: (path: string, files: FileList) => void, root: () => string): {
  pick: (path: string) => void;
  input: JSX.Element;
} {
  let uploadInput!: HTMLInputElement;
  let uploadDir = "";
  function pick(path: string) {
    uploadDir = path;
    uploadInput.value = "";
    uploadInput.click();
  }
  const input = <input ref={uploadInput} type="file" multiple class="visually-hidden" tabIndex={-1} aria-label="Upload files"
    onChange={event => {
      const files = event.currentTarget.files;
      if (files?.length) upload(uploadDir || root(), files);
      event.currentTarget.value = "";
    }} />;
  return { pick, input };
}

export function FileUploadOverlay(props: { uploader: FileUploader }) {
  return <Show when={props.uploader.dragging()}>
    <div class="file-drop-overlay" aria-hidden="true">
      <div class="file-drop-badge">
        <Icon name="upload" />
        <span>Drop to upload into {fileName(props.uploader.dropTarget() ?? "") || props.uploader.dropTarget()}</span>
      </div>
    </div>
  </Show>;
}

export function FileUploadBar(props: { uploader: FileUploader }) {
  const [folderName, setFolderName] = createSignal("");
  createEffect(on(props.uploader.newFolderDir, dir => { if (dir) setFolderName(""); }));
  const percent = () => {
    const state = props.uploader.progress();
    if (!state) return 0;
    return state.totalBytes > 0 ? Math.min(100, Math.round(state.bytes / state.totalBytes * 100)) : 100;
  };
  return <>
    <Show when={props.uploader.newFolderDir()}>{directory =>
      <form class="file-upload-bar file-new-folder-form" onSubmit={event => {
        event.preventDefault();
        void props.uploader.createFolder(folderName());
      }}>
        <div class="file-upload-row">
          <Icon name="folder" />
          <span class="file-upload-title">New folder in <strong>{fileName(directory()) || directory()}</strong></span>
        </div>
        <div class="file-new-folder-row">
          <input ref={element => queueMicrotask(() => element.focus())} type="text" class="file-new-folder-input"
            aria-label="New folder name" placeholder="Folder name" autocomplete="off" spellcheck={false}
            value={folderName()} disabled={props.uploader.creatingFolder()}
            onInput={event => setFolderName(event.currentTarget.value)}
            onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); props.uploader.closeNewFolder(); } }} />
          <Button type="submit" class="button primary" disabled={props.uploader.creatingFolder()}>Create</Button>
          <Button type="button" class="button secondary" disabled={props.uploader.creatingFolder()}
            onClick={() => props.uploader.closeNewFolder()}>Cancel</Button>
        </div>
        <Show when={props.uploader.newFolderError()}>{message =>
          <p class="file-new-folder-error" role="alert">{message()}</p>
        }</Show>
      </form>
    }</Show>
    <Show when={props.uploader.conflict()}>{item =>
      <div class="file-upload-bar file-upload-conflict" role="alert">
        <p class="file-upload-title"><strong>{item().name}</strong> already exists.</p>
        <div class="file-upload-actions">
          <Button type="button" class="button primary" onClick={() => item().choose("replace")}>Replace</Button>
          <Show when={item().remaining > 1}>
            <Button type="button" class="button secondary" onClick={() => item().choose("replace-all")}>Replace all</Button>
          </Show>
          <Button type="button" class="button secondary" onClick={() => item().choose("skip")}>Skip</Button>
          <Button type="button" class="button secondary" onClick={() => item().choose("cancel")}>Cancel</Button>
        </div>
      </div>
    }</Show>
    <Show when={!props.uploader.conflict() && props.uploader.progress()}>{state =>
      <div class="file-upload-bar" role="status" aria-live="polite">
        <div class="file-upload-row">
          <span class="file-upload-title">Uploading {state().index}/{state().total} · {state().current}</span>
          <span class="file-upload-percent">{percent()}%</span>
          <Button type="button" class="button icon-button file-upload-cancel" aria-label="Cancel upload" onClick={() => props.uploader.cancel()}>
            <Icon name="close" />
          </Button>
        </div>
        <div class="file-upload-track" aria-hidden="true"><div class="file-upload-fill" style={{ width: `${percent()}%` }} /></div>
      </div>
    }</Show>
    <Show when={props.uploader.error()}>{message =>
      <div class="file-upload-bar file-upload-error" role="alert">
        <span class="file-upload-title">{message()}</span>
        <Button type="button" class="button icon-button file-upload-cancel" aria-label="Dismiss upload error" onClick={() => props.uploader.clearError()}>
          <Icon name="close" />
        </Button>
      </div>
    }</Show>
  </>;
}
