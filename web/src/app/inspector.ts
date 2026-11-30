import { sourceLabels, sessionStatus, sessionUserLabel } from "../domain/model.ts";
import type { UIElements } from "../shared/dom.ts";
import type { RuntimeState } from "./runtime-state.ts";
import type { WorkspaceLayout } from "./workspace.ts";
import { setView, openDialog, dialogOpen, onDialogClose } from "./state.ts";

export interface InspectorControllerContext {
  state: RuntimeState;
  ui: UIElements;
  layout: WorkspaceLayout;
  safe: (value: unknown) => string;
  machineLabel: (id: string) => string;
  setSidebar: (open: boolean) => void;
  notice: (id: string, message?: string) => void;
  notify: (message: string) => void;
  copy: (value: string, success: string, feedback?: (message: string) => void) => Promise<void>;
}

/** Manages the session inspector dialog state, copy feedback, and focus restoration. */
export function createInspectorController(context: InspectorControllerContext) {
  const { state, ui, layout, safe, machineLabel, setSidebar, notice, notify, copy } = context;
  let copyVersion = 0;
  let copyBinding = "";
  let inspectedId: string | null = null;
  let opener: HTMLElement | null = null;

  function inspectedSession() {
    return state.sessions.find(session => session.id === inspectedId);
  }

  function copyIdentity(session = inspectedSession()) {
    return JSON.stringify([inspectedId, session?.generation, session?.cwd]);
  }

  function resetCopy() {
    copyVersion++;
    notice("session-copy-feedback");
    notice("workspace-copy-feedback");
    notice("launch-copy-feedback");
  }

  function render() {
    const session = inspectedSession();
    const binding = copyIdentity(session);
    if (binding !== copyBinding) { copyBinding = binding; resetCopy(); }
    setView("inspector", {
      id: inspectedId ?? undefined,
      title: safe(session?.title || inspectedId || "Unavailable"),
      source: session ? sourceLabels[session.adapter] : "Unavailable",
      user: sessionUserLabel(session?.user),
      status: session ? sessionStatus(session).label : "Unavailable",
      machine: safe(session ? machineLabel(session.machineId) : "Unavailable"),
      machineId: session?.machineId,
      nativeSessionId: session?.adapter === "extension" ? session.nativeSessionId : undefined,
      path: safe(session?.cwd || "No workspace path"),
      hasPath: Boolean(session?.cwd?.trim()),
      pid: session?.pid ? `PID ${session.pid}` : "PID unavailable",
      capability: session
        ? Object.entries(session.capabilities).filter(([key, enabled]) => ["read", "prompt", "interrupt"].includes(key) && enabled).map(([key]) => key).join(" · ")
        : "Unavailable",
      generation: session?.generation ?? "Unavailable",
      extensionVersion: session?.extensionVersion ?? "Not reported",
    });
  }

  function open(id?: string) {
    id ??= state.selection?.id;
    if (!id || !state.sessions.some(session => session.id === id)) { notify("This session is no longer available."); return; }
    opener = ui["session-actions-toggle"];
    inspectedId = id;
    resetCopy();
    render();
    setSidebar(false);
    layout.close();
    openDialog("inspector-dialog");
    ui["session-inspector"].scrollTop = 0;
    ui["inspector-close"].focus();
  }

  function copyField(field: "workspace" | "session" | "launch", attach?: string) {
    const session = inspectedSession();
    const value = field === "session" ? inspectedId : field === "launch" ? attach : session?.cwd;
    const feedback = `${field}-copy-feedback`;
    if (!value) {
      notice(feedback, field === "session" ? "No session is selected." : "Workspace path is unavailable.");
      return;
    }
    resetCopy();
    const version = copyVersion;
    const binding = copyIdentity(session);
    void copy(value, field === "session" ? "Session ID copied" : field === "launch" ? "Attach command copied" : "Workspace path copied", message => {
      if (!dialogOpen("inspector-dialog") || version !== copyVersion || binding !== copyIdentity()) return;
      notice(feedback, message);
    });
  }

  function clear() {
    inspectedId = null;
  }

  onDialogClose("inspector-dialog", () => {
    resetCopy();
    if (!state.authenticated) return;
    const target = opener?.isConnected && !opener.closest("[inert]") && opener.getClientRects().length ? opener : ui["sessions-tab"];
    target.focus({ preventScroll: true });
  });

  return { open, render, copyField, clear };
}
