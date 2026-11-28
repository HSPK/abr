export const MAX_HISTORY_IMAGE_BYTES: number;
export const MAX_HISTORY_IMAGE_BASE64: number;
export const MAX_HISTORY_IMAGE_TOTAL_BYTES: number;
export const historyImageTypes: readonly string[];
export interface MessageImage { index: number; mimeType: string; name: string }
export function messageImages(data: unknown): MessageImage[];
export function imageToken(name: string): string;
export function splitImageText(text: string, names: readonly string[]): ({ type: "text"; text: string } | { type: "image"; name: string })[];
