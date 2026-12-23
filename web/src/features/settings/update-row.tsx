import { createEffect, createSignal, on, onCleanup, Show } from "solid-js";
import { newer, type UpdateAction, type UpdateStatus } from "../../../../src/protocol/updates.ts";
import { view } from "../../app/state.ts";
import { Button, PreferenceRow } from "../../components/index.ts";
import { RequestFailure } from "../../shared/request.ts";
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
  const [install, setInstall] = createSignal<{ target: string; ids: Set<string> }>();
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
      if (status.error) setInstall(undefined);
      if (action && status.error && view.page !== "settings") props.notify(status.error);
      if (action?.action === "install" && newer(action.version, status.current)) expected = action.version;
      setWarning(!retry && !status.error && expected && newer(expected, status.current)
        ? `Server did not switch to v${expected}. Check the service log.` : "");
    } catch (error) {
      if (id !== sequence) return;
      // The server may already be installing. Poll status, never replay the POST.
      const uncertain = action?.action === "install" && error instanceof RequestFailure &&
        (error.kind === "network" || error.status >= 500);
      if (uncertain && newer(action.version, props.webVersion)) expected = action.version;
      retry = uncertain || deadline > Date.now();
      setWarning(retry ? "Reconnecting to the server…" : "Could not confirm update status. Check again.");
      if (action && !retry && view.page !== "settings") props.notify(warning());
      if (!retry) setUpdates(undefined);
    } finally {
      if (id === sequence) {
        if (retry && !deadline) deadline = Date.now() + 10 * 60 * 1000;
        const polling = retry && deadline > Date.now();
        setPending(polling);
        if (polling) timer = setTimeout(() => void refresh(), 2000);
        else {
          deadline = 0;
          expected = undefined;
          if (retry) {
            setInstall(undefined);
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
      setInstall(undefined);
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
    if (reload()) return "The server has changed. Reload to use the new Web version.";
    if (status.latest && updateAvailable()) return newer(status.latest, status.current)
      ? `${scope}. Updates Web, server and supported daemons.`
      : `${scope}. Updates outdated daemons only.`;
    return `${scope}${status.latest && status.daemons.every(peer => peer.version) ? " · Up to date" : ""}`;
  }
  function results() {
    const status = updates(), attempt = busy() || warning() ? undefined : install();
    if (!status) return "";
    const updated: string[] = [], skipped: string[] = [];
    for (const peer of status.daemons) {
      if (!peer.version) skipped.push(peer.hostname);
      else if (attempt?.ids.has(peer.id) && status.phase === "idle") {
        // The server may already have restarted and forgotten which peers required manual setup.
        if (newer(attempt.target, peer.version)) skipped.push(peer.hostname);
        else updated.push(peer.hostname);
      }
    }
    return [updated.length && `Updated: ${updated.join(", ")}`, skipped.length && `Skipped (manual update required): ${skipped.join(", ")}`]
      .filter(Boolean).join(" · ");
  }
  function click() {
    if (reload()) return location.reload();
    const status = updates(), target = status?.latest;
    if (status && target && updateAvailable()) {
      const outdated = status.daemons.filter(peer => peer.version && newer(target, peer.version));
      setInstall({ target, ids: new Set(outdated.map(peer => peer.id)) });
      void refresh({ action: "install", version: target });
    } else void refresh({ action: "check" });
  }
  return <PreferenceRow label="Software update" class="settings-update" busy={busy()} description={<>
    <p class="field-help" role="status">{description(updates())}</p>
    <Show when={results()}>{message => <p class="field-help">{message()}</p>}</Show>
  </>}>
    <Button class="button secondary" disabled={busy()} onClick={click}>
      {reload() ? "Reload Web" : updateAvailable() ? `Update to v${updates()?.latest}` : "Check for updates"}
    </Button>
  </PreferenceRow>;
}
