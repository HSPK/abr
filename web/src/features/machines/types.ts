import type { ApplicationActions } from "../../app/contracts.ts";
import { RequestFailure, failureMessage } from "../../shared/request.ts";
export type MachineActions = Pick<ApplicationActions, "machineRequest" | "browserRequest" | "selectSession" | "browseMachine" | "setMachineStatus" | "copy" | "notify" | "aliases">;
export interface MachineTab { id: string; machineId: string; kind: "files" | "terminal" | "browser"; path?: string; homePath?: string; existing?: boolean }
export const machineTabLabel = (kind: MachineTab["kind"]) => kind === "files" ? "Files" : kind === "browser" ? "Browser" : "Terminal";
export interface MachineSettings { directory: string; fontSize: number; showHidden: boolean }
export function machineError(error: unknown) {
  return error instanceof RequestFailure && error.code === "machine_workspace" && error.sourceMessage
    ? error.sourceMessage : failureMessage(error);
}
