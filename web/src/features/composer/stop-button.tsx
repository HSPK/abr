import { createEffect } from "solid-js";
import type { ApplicationActions } from "../../app/contracts.ts";
import type { SessionTarget } from "../../app/runtime-state.ts";
import { closeDialog, dialogOpen, openDialog, view } from "../../app/state.ts";
import { Button, DialogActions, Icon, Modal } from "../../components/index.ts";

const dialog = "interrupt-dialog";

export function StopButton(props: Pick<ApplicationActions, "interrupt">) {
  let pending: SessionTarget | undefined;
  const visible = () => view.controls.interrupt && view.controls.running;
  const current = () => visible() && view.controls.ready && pending?.id === view.selectedId &&
    pending.generation === view.target.generation;
  const cancel = () => closeDialog(dialog);
  createEffect(() => {
    if (dialogOpen(dialog) && !current()) cancel();
  });
  function stop() {
    if (!visible() || !view.controls.ready || !view.target.generation) return;
    const target = { id: view.selectedId, generation: view.target.generation };
    if (!view.compact) return void props.interrupt(target);
    pending = target;
    openDialog(dialog);
  }
  function confirm() {
    if (!dialogOpen(dialog) || !pending || !current()) return;
    closeDialog(dialog);
    void props.interrupt(pending);
  }
  return <>
    <Button id="interrupt" class="button icon-button stop-button" aria-label="Interrupt session"
      aria-haspopup={view.compact ? "dialog" : undefined} hidden={!visible()} disabled={!view.controls.ready} onClick={stop}>
      <Icon name="stop" />
    </Button>
    <Modal id={dialog} class="confirmation-dialog" title="Stop current task?" hideCloseButton initialFocus="interrupt-cancel">
      <DialogActions secondaryId="interrupt-cancel" onSecondary={cancel} primaryLabel="Stop" onPrimary={confirm} />
    </Modal>
  </>;
}
