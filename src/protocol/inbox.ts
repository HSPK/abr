import { z } from "zod";
import { agentNotification } from "./notifications.js";

const sequence = z.number().int().positive().safe();
const cursor = z.coerce.number().int().positive().safe().optional();
export const inboxEntry = agentNotification.extend({
  title: z.string().min(1).max(512), sessionTitle: z.string().max(512), createdAt: z.iso.datetime(),
});
export const inboxItem = inboxEntry.extend({ sequence, unread: z.boolean(), archived: z.boolean() });
export const inboxQuery = z.object({
  folder: z.enum(["inbox", "archive", "badge"]), before: cursor, after: cursor, selected: cursor,
}).strict().refine(value => !(value.before && value.after));
export const inboxPage = z.object({
  items: z.array(inboxItem).max(40), selected: inboxItem.optional(),
  newer: z.boolean(), older: z.boolean(), hasUnread: z.boolean(),
});
export const inboxChange = z.object({
  sequence, action: z.enum(["read", "unread", "archive", "restore"]),
}).strict();
export type InboxEntry = z.infer<typeof inboxEntry>;
export type InboxItem = z.infer<typeof inboxItem>;
export type InboxQuery = z.infer<typeof inboxQuery>;
export type InboxPage = z.infer<typeof inboxPage>;
export type InboxChange = z.infer<typeof inboxChange>;
