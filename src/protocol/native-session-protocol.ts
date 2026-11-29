import { z } from "zod";

export const nativeSessionProtocolSchema = z.object({
  protocolVersion: z.union([z.literal(3), z.literal(4)]),
});
