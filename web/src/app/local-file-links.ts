import { localFileTarget, type MachineFileTarget } from "../features/machines/file-navigation.ts";
import type { RuntimeState } from "./runtime-state.ts";

export function createLocalFileLinks(state: RuntimeState, notify: (message: string) => void,
  selectSession: (id: string) => void, openFile: (target: MachineFileTarget) => void) {
  return (id: string, href: string) => {
    const session = state.sessions.find(item => item.id === id);
    const target = session && localFileTarget(session.machineId, session.cwd, href);
    if (!state.authenticated || !session || !target) return null;
    const { generation, cwd, machineId } = session;
    return () => {
      const current = state.sessions.find(item => item.id === id);
      if (!state.authenticated || !current || current.generation !== generation || current.cwd !== cwd || current.machineId !== machineId) {
        notify("Session changed. Reopen the file link.");
        return;
      }
      if (!state.inventory.machineById.has(machineId)) {
        notify("Machine unavailable. Reopen the file link when it reconnects.");
        return;
      }
      selectSession(id);
      openFile(target);
    };
  };
}
