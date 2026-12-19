import { For, Show, createMemo } from "solid-js";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import type { FocusDoc, FocusTask } from "../../../../src/protocol/focus-protocol.ts";
import { view } from "../../app/state.ts";
import { Icon } from "../../components/icon.tsx";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import { compareFocusSessions, FocusSessionDot, useSessionIndex } from "./sessions.tsx";

export function TaskBar(props: {
  doc: FocusDoc;
  task: FocusTask;
  writing: boolean;
  onOverview(): void;
  onOpenSession(sessionId: string): void;
  onNewSession(): void;
  onLinkSession(): void;
  onRequestDelete(): void;
}) {
  const sessionIndex = useSessionIndex();

  const liveSessionIds = createMemo(() => {
    const live = sessionIndex();
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const link of props.doc.links) {
      if (link.taskId !== props.task.id || seen.has(link.sessionId)) continue;
      if (!live.has(link.sessionId)) continue;
      seen.add(link.sessionId);
      ids.push(link.sessionId);
    }
    ids.sort((a, b) => compareFocusSessions(live.get(a), live.get(b), a, b));
    return ids;
  });

  const pendingCount = createMemo(() =>
    props.doc.proposals.filter(p => p.state === "pending" && p.taskId === props.task.id).length
  );

  function sessionTitle(sessionId: string) {
    const s = sessionIndex().get(sessionId);
    return s?.title || sessionId.split(":").at(-1)?.slice(0, 8) || sessionId;
  }

  function sessionTip(sessionId: string) {
    const s = sessionIndex().get(sessionId);
    if (!s) return sessionId;
    return [s.title, s.cwd || s.machineName].filter(Boolean).join(" · ");
  }

  return <header id="focus-task-bar" class="panel-header focus-task-bar focus-detail-heading" aria-label={props.task.title}>
    <div class="focus-task-tabs" role="tablist" aria-label="Task views">
      <button type="button" id="focus-tab-overview" class="focus-task-tab" role="tab"
        aria-selected={view.focusTab === "overview"}
        onClick={props.onOverview}>
        <span class="focus-task-tab-label">Overview</span>
        <Show when={pendingCount() > 0}>
          <span class="focus-dot" data-tone="decision" title={`${pendingCount()} pending`} />
        </Show>
      </button>

      <For each={liveSessionIds()}>{sessionId =>
        <button type="button" class="focus-task-tab" role="tab"
          data-session-id={sessionId}
          aria-selected={view.focusTab === "session" && view.selectedId === sessionId}
          title={sessionTip(sessionId)}
          onClick={() => props.onOpenSession(sessionId)}>
          <FocusSessionDot sessionId={sessionId} />
          <span class="focus-task-tab-label">{sessionTitle(sessionId)}</span>
        </button>
      }</For>

      <DropdownMenu modal={false} placement="bottom-start" gutter={4} fitViewport overflowPadding={8}>
        <DropdownMenu.Trigger class="button icon-button focus-task-tab-add" aria-label="Add session to task" title="Add session" disabled={props.writing}>
          <Icon name="plus" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content class="context-menu" aria-label="Add session options" ref={stabilizeMenuPointer}>
            <DropdownMenu.Item class="context-item" onSelect={props.onNewSession}>
              <span>New session…</span>
            </DropdownMenu.Item>
            <DropdownMenu.Item class="context-item" onSelect={props.onLinkSession}>
              <span>Link existing session…</span>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
    </div>

    <div class="focus-detail-actions">
      <button type="button" class="button icon-button focus-strip-icon focus-delete-btn"
        aria-label="Delete task" title="Delete task" disabled={props.writing}
        onClick={props.onRequestDelete}>
        <Icon name="trash" />
      </button>
    </div>
  </header>;
}
