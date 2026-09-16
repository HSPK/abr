export function messageContent(data: unknown): { text: string; attachmentCount: number };
export function messageText(data: unknown): string;
export function isUserMessage(event: { type: string; data?: Record<string, unknown> }): boolean;
