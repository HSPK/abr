import { createSignal, onCleanup, onMount } from "solid-js";
import { Dialog } from "@kobalte/core/dialog";
import { closeDialog, onDialogClose, openDialog } from "../../app/state.ts";
import { DialogActions, Modal } from "../../components/index.ts";

const key = "abr.confirm-session-close.v1";
const dialog = "session-close-dialog";
const [ask, setAsk] = createSignal(true);
const [closePreferenceError, setClosePreferenceError] = createSignal("");
const [pending, setPending] = createSignal<{ title: string; confirm(): void }>();
export { ask as confirmSessionClose, closePreferenceError };

export function setConfirmSessionClose(value: boolean) {
  setAsk(value);
  setClosePreferenceError("");
  try {
    if (value) localStorage.removeItem(key);
    else localStorage.setItem(key, "false");
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    setClosePreferenceError("Could not save the close confirmation preference. It applies to this tab only.");
  }
}

export function requestSessionClose(title: string, confirm: () => void) {
  if (!ask()) { confirm(); return; }
  setPending({ title, confirm });
  openDialog(dialog);
}

export function SessionCloseDialog() {
  const [skip, setSkip] = createSignal(false);
  onCleanup(onDialogClose(dialog, () => { setPending(undefined); setSkip(false); }));
  onMount(() => {
    try { setAsk(localStorage.getItem(key) !== "false"); }
    catch (error) {
      if (!(error instanceof DOMException)) throw error;
      console.warn("[erga] Browser storage unavailable; session closes require confirmation.");
    }
    const sync = (event: StorageEvent) => {
      if (event.storageArea === localStorage && (event.key === key || event.key === null)) {
        setAsk(event.newValue !== "false");
        setClosePreferenceError("");
      }
    };
    window.addEventListener("storage", sync);
    onCleanup(() => window.removeEventListener("storage", sync));
  });
  function confirm() {
    const target = pending(), remember = skip();
    closeDialog(dialog);
    if (!target) return;
    if (remember) setConfirmSessionClose(false);
    target.confirm();
  }
  return <Modal id={dialog} class="session-close-dialog" title="Close session" hideCloseButton initialFocus="session-close-cancel">
    <Dialog.Description as="div" class="session-close-summary">
      <p>{pending()?.title}</p>
      <p>Closes all sessions in this CLI process.</p>
    </Dialog.Description>
    <footer class="session-close-footer">
      <label class="close-confirm-choice"><input type="checkbox" checked={skip()} onChange={event => setSkip(event.currentTarget.checked)} />Don't ask again</label>
      <DialogActions class="session-close-actions" secondaryId="session-close-cancel" onSecondary={() => closeDialog(dialog)}
        primaryLabel="Close" primaryAriaLabel="Close session" onPrimary={confirm} />
    </footer>
  </Modal>;
}
