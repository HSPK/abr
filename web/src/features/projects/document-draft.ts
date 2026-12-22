import { createEffect, createSignal, onCleanup } from "solid-js";
import { projectSchema, type Project, type ProjectDocument } from "../../../../src/protocol/projects.ts";
import { view } from "../../app/state.ts";
import { commandId } from "../../shared/command-id.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import type { ProjectRequest } from "./client.ts";

export type DocumentDraft = ReturnType<typeof documentDraft>;

function documentDraft(initial: Project, doc: ProjectDocument | undefined, request: ProjectRequest, pending?: Promise<Project>) {
  const [project, setProject] = createSignal(initial);
  const id = doc?.id ?? commandId();
  const [value, setValue] = createSignal(doc ?? { id, title: "", markdown: "" });
  const [busy, setBusy] = createSignal(Boolean(pending));
  const [error, setError] = createSignal("");
  const [deleteError, setDeleteError] = createSignal("");
  const [conflict, setConflict] = createSignal(false);
  const saved = () => project().documents.find(item => item.id === id);
  function dirty() {
    const previous = saved();
    const current = value();
    return current.title.trim() !== (previous?.title ?? "") || current.markdown !== (previous?.markdown ?? "");
  }
  const [returnRequested, requestReturn] = createSignal(false, { equals: false });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false, deleted = false;
  let writing = pending?.then(result => { setProject(result); return true; }, reason => {
    setError(`Project update failed. ${failureMessage(reason)}`);
    return false;
  }).finally(() => {
    writing = undefined;
    setBusy(false);
  });

  async function write(remove: boolean) {
    const base = project();
    const next = value();
    const documents = base.documents.filter(item => item.id !== next.id);
    const index = base.documents.findIndex(item => item.id === next.id);
    if (!remove) documents.splice(index < 0 ? documents.length : index, 0, next);
    const parsed = projectSchema.safeParse({ ...base, documents });
    if (!parsed.success) {
      setError("Check the title and document size (64K characters, 256 KB per project).");
      return false;
    }
    setBusy(true);
    try {
      const result = await request(base, parsed.data);
      if (disposed) return false;
      deleted = remove;
      setProject(result);
      return true;
    } catch (reason) {
      if (reason instanceof RequestFailure && reason.status === 409) {
        setConflict(true);
        setError("This project changed elsewhere. Copy your edits before discarding this draft.");
      } else if (remove) setDeleteError(failureMessage(reason));
      else setError(failureMessage(reason));
      return false;
    } finally { setBusy(false); }
  }

  async function flush(remove = false): Promise<boolean> {
    clearTimeout(timer);
    // A second edit can arrive during a write. Always build it against the acknowledged revision.
    while (writing) {
      if (!await writing) return false;
    }
    if (disposed || conflict()) return false;
    if (deleted) return true;
    if (!remove && !dirty()) return true;
    if (!remove && !value().title.trim()) {
      setError("Give this document a title before leaving.");
      return false;
    }
    if (remove) setDeleteError("");
    else setError("");
    writing = write(remove).finally(() => { writing = undefined; });
    return writing;
  }

  function edit(change: Partial<Pick<ProjectDocument, "title" | "markdown">>, composing: boolean) {
    setValue({ ...value(), ...change });
    clearTimeout(timer);
    if (conflict()) return;
    setError("");
    if (!composing && value().title.trim()) timer = setTimeout(() => void flush(), 650);
  }

  function receive(newer: Project) {
    if (busy() || newer.revision <= project().revision || conflict()) return;
    const previous = saved();
    const current = newer.documents.find(item => item.id === id);
    if (previous && (!current || dirty() && (previous.title !== current.title || previous.markdown !== current.markdown))) {
      setConflict(true);
      setError("This document changed elsewhere. Copy your edits before reopening it.");
      clearTimeout(timer);
      return;
    }
    if (current && !dirty()) setValue(current);
    setProject(newer);
  }
  return {
    value, project, saved, error, conflict, busy, dirty, edit, flush, receive, returnRequested,
    deleteError, clearDeleteError: () => setDeleteError(""),
    requestReturn: () => requestReturn(true),
    dispose() { disposed = true; clearTimeout(timer); },
  };
}

export function createDocumentWorkspace() {
  const drafts = new Map<string, DocumentDraft>();
  function clear() {
    for (const entry of drafts.values()) entry.dispose();
    drafts.clear();
  }
  const unsaved = () => [...drafts.values()].some(item => item.busy() || item.dirty());
  function beforeUnload(event: BeforeUnloadEvent) {
    if (!unsaved()) return;
    event.preventDefault();
    event.returnValue = "";
  }
  createEffect(() => { if (!view.signedIn) clear(); });
  window.addEventListener("beforeunload", beforeUnload);
  onCleanup(() => { clear(); window.removeEventListener("beforeunload", beforeUnload); });
  return {
    confirmSignOut: () => !unsaved() || window.confirm("Some project documents are not saved. Sign out and discard unsaved edits?"),
    get: (key: string) => drafts.get(key),
    open(key: string, project: Project, doc: ProjectDocument | undefined, request: ProjectRequest, pending?: Promise<Project>) {
      if (drafts.size >= 8) return undefined;
      const draft = documentDraft(project, doc, request, pending);
      drafts.set(key, draft);
      return draft;
    },
    close(key: string) {
      drafts.get(key)?.dispose();
      drafts.delete(key);
    },
    async leave(key: string, notify: (message: string) => void) {
      const draft = drafts.get(key);
      if (!draft) return;
      const ok = !draft.error() && await draft.flush();
      if (drafts.get(key) !== draft || view.page === "project" && view.projectId === key) return;
      if (ok || !draft.dirty() && !draft.busy()) this.close(key);
      else notify("Document not saved. Return to its project to recover your edits.");
    },
  };
}
