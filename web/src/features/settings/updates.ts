import { createSignal } from "solid-js";
import { newer, releaseChanged, updateStatus, type UpdateAction, type UpdateStatus } from "../../../../src/protocol/updates.ts";
import { failureMessage, RequestFailure, type Request } from "../../shared/request.ts";

export type UpdateRequest = (action?: UpdateAction) => Promise<UpdateStatus>;
export function createUpdateRequest(request: Request, disconnect: (message: string) => void): UpdateRequest {
  return async action => {
    try {
      const data = await request("/api/updates", action ? { method: "POST", body: action,
        ...(action.action === "check" && { timeoutMs: 25000 }) } : {});
      const parsed = updateStatus.safeParse(data);
      if (!parsed.success) throw new RequestFailure("protocol");
      return parsed.data;
    } catch (error) {
      if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
      throw error;
    }
  };
}

export const [updates, setUpdates] = createSignal<UpdateStatus>();
export function updateAvailable() {
  const status = updates();
  const target = status?.latest;
  return Boolean(status && target && !status.error?.includes(releaseChanged) && (newer(target, status.current) ||
    status.daemons.some(peer => peer.version && newer(target, peer.version))));
}
