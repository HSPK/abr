import { spaceDocSchema, spaceListSchema, type SpaceOp } from "../../../../src/protocol/space-protocol.ts";
import { commandId } from "../../shared/command-id.ts";
import { failureMessage, RequestFailure, type Request, type RequestOptions } from "../../shared/request.ts";

let client: Request;
let expire: (message: string) => void;
export function bindSpaceApi(request: Request, disconnect: (message: string) => void) {
  client = request;
  expire = disconnect;
}

export async function spaceRequest(path: string, options?: RequestOptions): Promise<unknown> {
  try { return await client(path, options); }
  catch (error) {
    if (error instanceof RequestFailure) {
      if (error.kind === "auth") expire(failureMessage(error));
      error.message = error.sourceMessage || (error.status === 409 ? "This Space or its target changed. Refresh before applying your edit."
        : error.status === 404 ? "This Space or selection is no longer available."
        : error.kind === "cancelled" ? "The Space request was cancelled." : failureMessage(error));
    }
    throw error;
  }
}
const pathFor = (id: string) => `/api/spaces/${encodeURIComponent(id)}`;
function documentReply(value: unknown, id?: string) {
  const parsed = spaceDocSchema.safeParse(value);
  if (!parsed.success || (id !== undefined && parsed.data.id !== id)) throw new Error("Invalid Space document returned by the server.");
  return parsed.data;
}
export async function listSpaces() {
  const parsed = spaceListSchema.safeParse(await spaceRequest("/api/spaces"));
  if (!parsed.success) throw new Error("Invalid Space list returned by the server.");
  return parsed.data.spaces;
}
export async function createSpace(title: string, requestId = commandId()) {
  return documentReply(await spaceRequest("/api/spaces", { method: "POST", body: { title, requestId } }));
}
export async function readSpace(id: string) {
  return documentReply(await spaceRequest(pathFor(id)), id);
}
export async function applySpaceOps(id: string, baseRevision: number, operations: SpaceOp[], requestId = commandId()) {
  return documentReply(await spaceRequest(`${pathFor(id)}/operations`, { method: "POST", body: { requestId, baseRevision, operations } }), id);
}
