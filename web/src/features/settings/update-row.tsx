import { createEffect, createSignal, on, onCleanup, Show } from "solid-js";
import { newer, type UpdateAction, type UpdateStatus } from "../../../../src/protocol/updates.ts";
import { view } from "../../app/state.ts";
import { Button } from "../../components/index.ts";
import { setUpdates, updateAvailable, updates, type UpdateRequest } from "./updates.ts";

const progress = {
  checking: "",
  preparing: "Preparing and verifying the release…",
  daemons: "Waiting for daemons to reconnect…",
  server: "Restarting the server…",
  failed: "", idle: "",
};

export function UpdateRow(props: { request: UpdateRequest; webVersion: string; notify(message: string): void }) {
  const [pending, setPending] = createSignal(false);
  const [warning, setWarning] = createSignal("");
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = 0;
  let expected: string | undefined;
  const running = (phase: UpdateStatus["phase"]) => phase === "checking" || Boolean(progress[phase]);
  const busy = () => pending() || running(updates()?.phase ?? "idle");
  const reload = () => updates()?.current && updates()?.current !== props.webVersion;

  async function refresh(action?: UpdateAction) {
    const id = ++sequence;
    clearTimeout(timer);
    setPending(true);
    let retry = false;
    try {
      const status = await props.request(action);
      if (id !== sequence) return;
      setUpdates(status);
      retry = running(status.phase);
      if (action && status.error) props.notify(status.error);
      if (action?.action === "install" && newer(action.version, status.current)) expected = action.version;
      setWarning(!retry && !status.error && expected && newer(expected, status.current)
        ? `Server did not switch to v${expected}. Check the service log.` : "");
      if (retry && !deadline) deadline = Date.now() + 10 * 60 * 1000;
    } catch {
      if (id !== sequence) return;
      retry = deadline > Date.now();
      setWarning(retry ? "Reconnecting to the server…" : "Could not confirm update status. Check again.");
      if (action && !retry) props.notify(warning());
      if (!retry) setUpdates(undefined);
    } finally {
      if (id === sequence) {
        setPending(false);
        if (retry && deadline > Date.now()) timer = setTimeout(() => void refresh(), 2000);
        else {
          deadline = 0;
          expected = undefined;
          if (retry) {
            setUpdates(undefined);
            setWarning("Update not confirmed. Check again.");
          }
        }
      }
    }
  }
  createEffect(on(() => view.signedIn, signedIn => {
    if (!signedIn) return;
    void refresh();
    const check = () => { if (!document.hidden && !busy()) void refresh(); };
    const interval = setInterval(check, 60 * 60 * 1000);
    onCleanup(() => {
      sequence++;
      clearInterval(interval);
      clearTimeout(timer);
      deadline = 0;
      expected = undefined;
      setUpdates(undefined);
      setWarning("");
    });
  }));
  createEffect(on(() => view.page === "settings", open => {
    if (open && view.signedIn && !busy()) void refresh();
  }, { defer: true }));

  function description(status?: UpdateStatus) {
    if (warning()) return warning();
    if (!status) return "";
    if (progress[status.phase]) return progress[status.phase];
    if (status.error) return status.error;
    const count = status.daemons.length;
    const scope = `Server v${status.current} · ${count} connected daemon${count === 1 ? "" : "s"}`;
    if (status.latest && updateAvailable()) return newer(status.latest, status.current)
      ? `${scope}. Updates Web, server and all connected daemons.`
      : `${scope}. Updates outdated daemons only.`;
    if (reload()) return "The server has changed. Reload to use the new Web version.";
    return `${scope}${status.latest && status.daemons.every(peer => peer.version) ? " · Up to date" : ""}`;
  }
  function click() {
    const target = updates()?.latest;
    if (updateAvailable() && target) void refresh({ action: "install", version: target });
    else if (reload()) location.reload();
    else void refresh({ action: "check" });
  }
  return <div class="settings-row settings-update" aria-busy={busy()}>
    <div class="settings-row-copy">
      <strong>Software update</strong>
      <p class="settings-desc" role="status">{description(updates())}</p>
      <Show when={updates()?.daemons.some(peer => !peer.version)}>
        <p class="settings-desc">Manual setup required: {updates()?.daemons.filter(peer => !peer.version).map(peer => peer.hostname).join(", ")}</p>
      </Show>
    </div>
    <Button class="button secondary settings-action" disabled={busy()} onClick={click}>
      {updateAvailable() ? `Update to v${updates()?.latest}` : reload() ? "Reload Web" : "Check for updates"}
    </Button>
  </div>;
}
