import { localFileTarget, type MachineFileTarget } from "../features/machines/file-navigation.ts";
import type { RuntimeState } from "./runtime-state.ts";
import { previewAddress } from "../../../src/protocol/browser-preview.ts";

export function createLocalFileLinks(state: RuntimeState, notify: (message: string) => void,
  selectSession: (id: string) => void, openFile: (target: MachineFileTarget) => void, openBrowser?: (machineId: string, href: string) => void) {
  return (id: string, href: string) => {
    const session = state.sessions.find(item => item.id === id);
    const browser = openBrowser && /^http:\/\//i.test(href) && previewAddress(href);
    const target = session && !browser && localFileTarget(session.machineId, session.cwd, href);
    if (!state.authenticated || !session || (!target && !browser)) return null;
    const { generation, cwd, machineId } = session;
    return () => {
      const current = state.sessions.find(item => item.id === id);
      if (!state.authenticated || !current || current.generation !== generation || current.cwd !== cwd || current.machineId !== machineId) {
        notify(browser ? "Session changed. Reopen the preview link." : "Session changed. Reopen the file link.");
        return;
      }
      if (!state.inventory.machineById.has(machineId)) {
        notify(browser ? "Machine unavailable. Reopen the preview link when it reconnects." : "Machine unavailable. Reopen the file link when it reconnects.");
        return;
      }
      selectSession(id);
      if (browser) openBrowser(machineId, browser.href);
      else if (target) openFile(target);
    };
  };
}
