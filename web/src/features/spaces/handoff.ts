import { z } from "zod";
import type { SpaceDoc } from "../../../../src/protocol/space-protocol.ts";
import type { CommandResult } from "../../../../src/protocol.ts";
import { MAX_PENDING_INPUT_BYTES } from "../../../../extensions/copilot/image-input.mjs";
import { MAX_PENDING_COMMANDS, modelChangePending, pendingCommand, pendingInputBytes, type PendingCommand, type RuntimeState, type SessionTarget } from "../../app/runtime-state.ts";
import { postCommand, rejectedCommand } from "../../app/command-response.ts";
import { commandId } from "../../shared/command-id.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";
import { spaceRequest } from "./api.ts";

type Handoff = (space: SpaceDoc, nodeIds: string[], session: SessionTarget, current?: () => boolean) => Promise<void>;
let sendHandoff: Handoff;
const grantReply = z.strictObject({ handoffId: z.uuid() });

export function bindSpaceHandoffs(state: RuntimeState, request: Request,
  update: (record: PendingCommand, status: PendingCommand["status"], result?: Partial<CommandResult>) => void,
  refresh: () => void) {
  sendHandoff = async (space, nodeIds, target, current) => {
    const epoch = state.epoch;
    const check = () => {
      const session = state.sessions.find(item => item.id === target.id && item.generation === target.generation);
      if (state.epoch !== epoch || !state.authenticated || !state.viewVisible || state.page !== "spaces" || current?.() === false ||
          !state.online || state.socketStatus.state !== "connected" || state.authBusy || !session?.connected || session.restarting ||
          !state.inventory.machineById.get(session.machineId)?.connected || !session.capabilities.prompt ||
          !session.capabilities.spaceTools || modelChangePending(state, target) || state.pendingCommands.size >= MAX_PENDING_COMMANDS) {
        throw new Error("Handoff is unavailable. Select a connected session with Space tools; nothing was sent.");
      }
    };
    check();
    const requestId = commandId();
    const grants = `/api/spaces/${encodeURIComponent(space.id)}/grants`;
    const grant = grantReply.safeParse(await spaceRequest(grants, {
      method: "POST", body: { sessionId: target.id, generation: target.generation, nodeIds, requestId, baseRevision: space.revision },
    }));
    if (!grant.success || grant.data.handoffId !== requestId) throw new Error("Could not confirm the selected context. No prompt was sent.");
    const record = pendingCommand({ kind: "prompt", id: commandId(), sessionId: target.id, generation: target.generation,
      text: `Read the selected Space context with abr_space_read using handoffId ${grant.data.handoffId}. Work on the selected items and put your findings back using abr_space_apply. If a decision is needed, leave it for the owner.`,
    }, { origin: "space", preserveDraft: true });
    try {
      check();
      if (pendingInputBytes(state.pendingCommands, record) > MAX_PENDING_INPUT_BYTES) throw new Error("Too much input is awaiting delivery. No handoff prompt was sent.");
    } catch (reason) {
      if (state.epoch === epoch) {
        try { await spaceRequest(`${grants}/${requestId}`, { method: "DELETE" }); }
        catch { throw new Error("No handoff prompt was sent. Revocation could not be confirmed; the unused grant will expire."); }
      }
      throw reason;
    }
    state.pendingCommands.set(record.command.id, record);
    try {
      const result = await postCommand(request, record.command);
      if (state.epoch !== epoch) return;
      update(record, result.status, result);
      if (result.status === "rejected") throw new Error(`Handoff not delivered: ${result.error ?? "rejected"}.`);
      if (result.status === "delivery_unknown") throw new Error("Handoff delivery is not confirmed. Check the session; nothing was resent.");
    } catch (error) {
      if (state.epoch !== epoch) return;
      if (record.status === "sending") {
        const rejected = rejectedCommand(error) || error instanceof RequestFailure && error.kind === "auth";
        update(record, rejected ? "rejected" : "delivery_unknown");
        throw new Error(rejected ? `Handoff not delivered. ${failureMessage(error)}`
          : "Handoff delivery is not confirmed. Checking the receipt; nothing was resent.");
      }
      throw error;
    } finally { if (state.epoch === epoch) refresh(); }
  };
}
export const handoffContext: Handoff = (...args) => sendHandoff(...args);
