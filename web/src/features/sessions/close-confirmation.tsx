import { createSignal, onCleanup, onMount } from "solid-js";
import { Dialog } from "@kobalte/core/dialog";
import { closeDialog, onDialogClose, openDialog } from "../../app/state.ts";
import { Button, Modal } from "../../components/index.ts";

const key = "abr.confirm-session-close.v1";
const dialog = "session-close-dialog";
const [ask, setAsk] = createSignal(true);
const [pending, setPending] = createSignal<{ title: string; confirm(): void }>();
export { ask as confirmSessionClose };

export function setConfirmSessionClose(value: boolean, _notify?: (message: string) => void) {
  setAsk(value);
  try {
    if (value) localStorage.removeItem(key);
    else localStorage.setItem(key, "false");
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    console.warn("[abr] Browser storage unavailable; close confirmation applies to this tab only.");
  }
}

export function requestSessionClose(title: string, confirm: () => void) {
  if (!ask()) { confirm(); return; }
  setPending({ title, confirm });
  openDialog(dialog);
}

export function SessionCloseDialog(props: { notify(message: string): void }) {
  const [skip, setSkip] = createSignal(false);
  onCleanup(onDialogClose(dialog, () => { setPending(undefined); setSkip(false); }));
  onMount(() => {
    try { setAsk(localStorage.getItem(key) !== "false"); }
    catch (error) {
      if (!(error instanceof DOMException)) throw error;
      console.warn("[abr] Browser storage unavailable; session closes require confirmation.");
    }
    const sync = (event: StorageEvent) => {
      if (event.storageArea === localStorage && (event.key === key || event.key === null)) setAsk(event.newValue !== "false");
    };
    window.addEventListener("storage", sync);
    onCleanup(() => window.removeEventListener("storage", sync));
  });
  function confirm() {
    const target = pending(), remember = skip();
    closeDialog(dialog);
    if (!target) return;
    if (remember) setConfirmSessionClose(false, props.notify);
    target.confirm();
  }
  return <Modal id={dialog} class="session-close-dialog" title="Close session" hideCloseButton initialFocus="session-close-cancel">
    <Dialog.Description as="div" class="session-close-summary">
      <p>{pending()?.title}</p>
      <p>Closes all sessions in this CLI process.</p>
    </Dialog.Description>
    <footer class="session-close-footer">
      <label class="close-confirm-choice"><input type="checkbox" checked={skip()} onChange={event => setSkip(event.currentTarget.checked)} />Don't ask again</label>
      <div class="session-close-actions">
        <Button id="session-close-cancel" class="button secondary" onClick={() => closeDialog(dialog)}>Cancel</Button>
        <Button class="button primary" aria-label="Close session" onClick={confirm}>Close</Button>
      </div>
    </footer>
  </Modal>;
}
