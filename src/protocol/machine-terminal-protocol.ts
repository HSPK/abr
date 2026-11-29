import { z } from "zod";

const id = z.string().uuid();
const counter = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const terminalDimensions = { cols: z.number().int().min(2).max(400), rows: z.number().int().min(1).max(200) };
const attach = z.object({ type: z.literal("attach"), terminalId: id, ...terminalDimensions }).strict();
const input = z.object({ type: z.literal("input"), sequence: counter.min(1), data: z.string().min(1).max(8192), binary: z.boolean().optional() }).strict();
const ack = z.object({ type: z.literal("ack"), cursor: counter }).strict();
const resize = z.object({ type: z.literal("resize"), ...terminalDimensions }).strict();
const detach = z.object({ type: z.literal("detach") }).strict();
export const terminalControlSchema = z.discriminatedUnion("type", [attach, input, ack, resize, detach]);
export const terminalBrowserSchema = z.discriminatedUnion("type", [
  attach.extend({ machineId: z.string().min(1).max(128) }), input, ack, resize,
]);
export const terminalEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reset"), ...terminalDimensions }).strict(),
  z.object({ type: z.literal("data"), data: z.string().max(8192), cursor: counter }).strict(),
  z.object({ type: z.literal("ready"), inputSequence: counter }).strict(),
  z.object({ type: z.literal("input-ack"), sequence: counter }).strict(),
  z.object({ type: z.literal("exit"), exitCode: z.number().int().nullable() }).strict(),
  z.object({ type: z.literal("error"), message: z.string().max(1024) }).strict(),
]);
export const terminalControlWireSchema = z.object({
  type: z.literal("machine-terminal-control"), machineId: z.string().min(1).max(128), channelId: id, command: terminalControlSchema,
}).strict();
export const terminalOutputWireSchema = z.object({
  type: z.literal("machine-terminal-output"), machineId: z.string().min(1).max(128), channelId: id, event: terminalEventSchema,
}).strict();
export type TerminalControl = z.infer<typeof terminalControlSchema>;
export type TerminalEvent = z.infer<typeof terminalEventSchema>;
export type TerminalOutput = z.infer<typeof terminalOutputWireSchema>;
export type TerminalSink = (event: TerminalEvent) => boolean;
