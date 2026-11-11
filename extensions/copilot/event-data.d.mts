export const agentFields: string[];
export function taskCompletionMessage(event: unknown): unknown;
export function metadata(data: Record<string, unknown>, fields: readonly string[], secrets?: readonly string[]): Record<string, unknown>;
export function eventData(event: unknown, secrets?: readonly string[], metadataOnly?: boolean, hasUnretainedText?: boolean): Record<string, unknown> | undefined;
export function textSnapshot(value: string, secrets?: readonly string[], limit?: number): { text: string; truncated: boolean; redacted: boolean };
