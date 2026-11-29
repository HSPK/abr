import { z } from "zod";

export const connectionDeliverySchema = z.object({
  id: z.string().uuid(),
  connector: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  status: z.enum(["sent", "rejected", "delivery_unknown"]),
  connectionRevision: z.string().uuid(),
  target: z.string().min(1).max(512),
  createdAt: z.string().datetime(),
  error: z.string().max(512).optional(),
}).strict();
export type ConnectionDelivery = z.infer<typeof connectionDeliverySchema>;
