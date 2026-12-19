import { Show, createEffect, createMemo, createSignal, on } from "solid-js";
import type { FocusSessionLink, FocusTask } from "../../../../src/protocol/focus-protocol.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { Icon } from "../../components/icon.tsx";
import { SelectControl } from "../../components/select-control.tsx";
import { commandId } from "../../shared/command-id.ts";
import type { FocusData } from "./document.ts";
import { compareFocusSessions, useSessionIndex } from "./sessions.tsx";

const NOTE_TARGET = "__note__";
const LAUNCH_TARGET = "__launch__";

export function TaskComposer(props: {
  task: FocusTask;
  links: FocusSessionLink[];
  data: FocusData;
  actions: ApplicationActions;
  onSentToSession(sessionId: string): void;
  onLaunchNew(): void;
}) {
  const sessionIndex = useSessionIndex();
  const [text, setText] = createSignal("");
  const [target, setTarget] = createSignal<string>(NOTE_TARGET);
  const [notifyAgent, setNotifyAgent] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let textareaRef: HTMLTextAreaElement | undefined;

  const connectedLinks = createMemo(() => {
    const live = sessionIndex();
    return props.links
      .map(l => live.get(l.sessionId))
      .filter((s): s is NonNullable<typeof s> => Boolean(s && s.connected && s.machineConnected))
      .sort((a, b) => compareFocusSessions(a, b, a.id, b.id));
  });

  const currentTaskId = createMemo(() => props.task.id);
  createEffect(on(currentTaskId, () => {
    setError("");
    setTarget(connectedLinks()[0]?.id ?? NOTE_TARGET);
  }));

  createEffect(() => {
    const current = target();
    if (current === NOTE_TARGET || current === LAUNCH_TARGET) return;
    const stillConnected = connectedLinks().some(s => s.id === current);
    if (!stillConnected) setTarget(connectedLinks()[0]?.id ?? NOTE_TARGET);
  });

  const targetOptions = createMemo(() => [
    ...connectedLinks().map(s => ({ value: s.id, label: s.title })),
    { value: NOTE_TARGET, label: "Task note" },
    { value: LAUNCH_TARGET, label: "+ New session…" },
  ]);

  const activeSession = createMemo(() =>
    connectedLinks().find(s => s.id === target())
  );

  const placeholder = () => {
    const s = activeSession();
    if (s) return `Message ${s.title}…`;
    return "Add a task note or @agent instruction…";
  };

  function selectTarget(value: string | undefined) {
    if (!value) return;
    if (value === LAUNCH_TARGET) {
      props.onLaunchNew();
      return;
    }
    setTarget(value);
    setError("");
  }

  async function submit() {
    const body = text().trim();
    if (!body || busy()) return;
    setBusy(true);
    setError("");
    try {
      const session = activeSession();
      if (session) {
        const result = await props.actions.dispatchFocusPrompt(
          { sessionId: session.id, generation: session.generation },
          body,
          "immediate",
        );
        if (result.status === "rejected") {
          setError(result.error || "Session rejected the message. No retry was sent.");
          return;
        }
        setText("");
        if (textareaRef) textareaRef.style.height = "";
        props.onSentToSession(session.id);
        return;
      }
      const mentions = notifyAgent() || /@agent\b/i.test(body);
      const ok = await props.data.commit([{
        type: "add_comment",
        comment: { id: commandId(), taskId: props.task.id, body, mentionsCoordinator: mentions },
      }]);
      if (ok) {
        setText("");
        setNotifyAgent(false);
        if (textareaRef) textareaRef.style.height = "";
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send.");
    } finally {
      setBusy(false);
    }
  }

  function autoResize(el: HTMLTextAreaElement) {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }

  return <form class="focus-task-composer" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <Show when={error()}><p class="focus-alert focus-composer-error" role="alert">{error()}</p></Show>
    <div class="focus-task-composer-box">
      <textarea
        ref={textareaRef}
        aria-label="Task message"
        rows={1}
        maxLength={65536}
        placeholder={placeholder()}
        value={text()}
        disabled={busy() || props.data.writing()}
        onInput={e => { setText(e.currentTarget.value); autoResize(e.currentTarget); }}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      <div class="focus-task-composer-bar">
        <div class="focus-task-composer-controls">
          <div class="focus-composer-target">
            <SelectControl id="focus-composer-target" label="Send target" sameWidth={false}
              value={target()} options={targetOptions()} onChange={selectTarget} />
          </div>
          <Show when={target() === NOTE_TARGET}>
            <label class="focus-composer-ask" data-active={notifyAgent()} title="Notify Focus Coordinator">
              <input class="focus-toggle-input" type="checkbox" checked={notifyAgent()}
                onChange={e => setNotifyAgent(e.currentTarget.checked)} />
              <Icon name="agents" />
              <span>@agent</span>
            </label>
          </Show>
        </div>
        <div class="composer-actions">
          <button type="submit" class="button icon-button send-button focus-task-send"
            aria-label="Send" title="Send"
            disabled={!text().trim() || busy() || props.data.writing()}>
            <Icon name="arrow-up" />
          </button>
        </div>
      </div>
    </div>
  </form>;
}
