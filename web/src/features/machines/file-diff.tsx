import { Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { EmptyState, LoadingPlaceholder } from "../../components/index.ts";
import { machineError, type MachineActions } from "./types.ts";
import type { createSourceView } from "./source-view.ts";
import type { WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { FilePaneNote } from "./file-pane-note.tsx";
import { watchFileResource } from "./file-refresh.ts";
import { loadSourceView } from "./source-runtime.ts";

type Diff = Extract<WorkspaceReply, { operation: "git-diff" }>;
export function FileDiff(props: { path: string; root: string; machineId: string; actions: MachineActions; active: boolean; setFind(action?: () => void): void }) {
  let host!: HTMLDivElement, editor: ReturnType<typeof createSourceView> | undefined;
  const [diff, setDiff] = createSignal<Diff>();
  const [error, setError] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const filePath = createMemo(() => props.path);
  createEffect(on([() => props.machineId, () => props.root, filePath, () => props.active] as const, ([machineId, root, path, active], previous) => {
    let disposed = false;
    let controller: AbortController | undefined;
    if (!previous || machineId !== previous[0] || root !== previous[1] || path !== previous[2]) {
      setDiff(undefined); setError("");
    }
    if (!active) return;
    async function refresh() {
      controller = new AbortController();
      setLoading(true);
      try {
        const reply = await props.actions.machineRequest(machineId, { operation: "git-diff", cwd: root, path }, controller.signal);
        if (disposed || controller.signal.aborted) return;
        if (reply.operation !== "git-diff") throw new Error("Unexpected Git diff response.");
        setError("");
        const previous = diff();
        if (previous?.content === reply.content && previous.truncated === reply.truncated) return false;
        setDiff(reply);
        return true;
      } catch (failure) { if (!disposed && !controller.signal.aborted) setError(machineError(failure)); }
      finally { if (!disposed) setLoading(false); }
    }
    const stop = watchFileResource(refresh, true);
    onCleanup(() => { disposed = true; stop(); controller?.abort(); setLoading(false); });
  }));
  createEffect(() => {
    const current = diff();
    if (!current?.content || !props.active) return;
    let cancelled = false;
    void loadSourceView().then(runtime => {
      if (cancelled) return;
      editor ??= runtime.createSourceView(host, "diff");
      editor.update({ path: current.path, content: current.content, size: current.content.length,
        binary: false, truncated: current.truncated, startLine: 1 });
      props.setFind(editor.find);
    }).catch(failure => { if (!cancelled) setError(machineError(failure)); });
    onCleanup(() => { cancelled = true; props.setFind(); });
  });
  onCleanup(() => editor?.destroy());
  return <section class="file-diff-view" aria-label="Git diff" aria-busy={loading()}>
    <Show when={error()}><FilePaneNote role="alert">{error()}</FilePaneNote></Show>
    <Show when={diff()?.truncated}><FilePaneNote role="status">Diff exceeds the preview limit; only the beginning is shown.</FilePaneNote></Show>
    <Show when={loading() && !diff()}><LoadingPlaceholder class="file-document-progress" label="Loading Git diff" /></Show>
    <Show when={diff() && !diff()?.content && !error()}><EmptyState message="No Git changes" /></Show>
    <div ref={host} class="file-source-view" hidden={!diff()?.content} />
  </section>;
}
