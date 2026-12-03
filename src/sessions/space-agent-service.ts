import { spaceOpsRequestSchema } from "../protocol/space-protocol.js";
import type { SpaceAgentRequest, SpaceAgentResult } from "../protocol/space-agent-protocol.js";
import type { RuntimeStore } from "../storage/runtime-store.js";
import { MAX_COMMAND_BYTES } from "../../extensions/copilot/image-input.mjs";
import { spaceAgentReply } from "./space-agent-relay.js";

export async function executeSpaceTool(store: RuntimeStore, request: SpaceAgentRequest): Promise<SpaceAgentResult> {
  const { handoffId, sessionId, generation } = request;
  const binding = { handoffId, sessionId, generation };
  try {
    if (request.write !== undefined) {
      let raw: unknown;
      try { raw = JSON.parse(request.write); } catch { raw = null; }
      const batch = spaceOpsRequestSchema.safeParse(raw);
      if (!batch.success) return spaceAgentReply(request, false, "Invalid Space operation batch. Check node fields, requestId and baseRevision.");
      const doc = await store.spaceAgentOperations(binding, batch.data);
      return spaceAgentReply(request, true, JSON.stringify({ spaceId: doc.id, revision: doc.revision, requestId: batch.data.requestId }));
    }
    const doc = await store.spaceAgentRead(binding);
    const reply = spaceAgentReply(request, true, JSON.stringify(doc));
    if (Buffer.byteLength(JSON.stringify(reply)) > MAX_COMMAND_BYTES) {
      return spaceAgentReply(request, false, "Selection exceeds the transport limit. Ask the owner for a smaller handoff.");
    }
    return reply;
  } catch (error) {
    const status = error instanceof Error && "status" in error ? error.status : undefined;
    const message = status === 409 ? "Space conflict, stale binding or expired grant. Read current state before retrying." :
      status === 403 || status === 404 ? "Space handoff is unavailable or the operation is outside the selection." :
      status === 400 ? "Invalid Space operation or graph; no changes were applied." :
      status === 429 ? "Space storage is busy or its size limit was reached; read current state before retrying." :
      "Space request could not be confirmed. Read current state before retrying the same write requestId.";
    return spaceAgentReply(request, false, message);
  }
}
